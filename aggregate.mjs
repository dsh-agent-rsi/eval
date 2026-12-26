import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { computeUsageCostUsd, extractJudgeResources, validatePricingTable } from './cost.mjs'
import { aggregateVerdict, validateOptionalProject } from './evaluators.mjs'
import { evaluateNoiseGate, evaluatePairedTaskNoiseGate, exactOneSidedMcNemar, NOISE_MODES, NOISE_WEIGHTINGS, summarizeBinary, summarizeNumeric } from './stats.mjs'

export const TASK_PASS_RULES = Object.freeze(['all', 'majority', 'any'])
export const NOISE_ESTIMATORS = Object.freeze(['mad', 'sd', 'se'])
export const NOISE_DIRECTIONS = Object.freeze(['higher', 'lower'])
export const RELIABILITY_UNITS = Object.freeze(['run', 'task_rule', 'task_mean'])

const TOP_KEYS = new Set([
  'version', 'baseline', 'task_pass_rule', 'mcnemar', 'regression_gate',
  'noise_gates', 'reliability_gates', 'allow_mixed_projects',
  'merge_task_batches', 'pricing', 'untracked_sources'
])
const MCNEMAR_KEYS = new Set(['alpha', 'required'])
const REGRESSION_GATE_KEYS = new Set(['max_rate', 'max_strict_rate', 'max_count', 'max_non_pass_from_pass', 'require_complete_pairs', 'required'])
const NOISE_KEYS = new Set(['id', 'metric', 'direction', 'multiplier', 'estimator', 'min_delta', 'min_repeats', 'mode', 'weighting', 'min_tasks', 'required'])
const RELIABILITY_KEYS = new Set(['id', 'unit', 'min_tasks', 'min_pass_rate', 'min_strict_pass_rate', 'min_wilson_low', 'max_errors', 'max_inconclusive_rate', 'require_no_flaky', 'min_repeats', 'required'])
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const RESOURCE_KEYS = ['steps', 'modelCalls', 'toolCalls', 'toolErrors', 'durationMs']
const TREE_RESOURCE_KEYS = ['steps', 'modelCalls', 'toolCalls', 'toolErrors']
const SUBAGENT_RESOURCE_KEYS = ['count', 'activations', 'maxDepth', 'failed']
const USAGE_KEYS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function checkAllowedKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Unknown ${label} key: ${key}`)
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new Error(`Invalid ${label}: expected non-empty string`)
  return value
}

function assertId(value, seen, label) {
  const id = assertNonEmptyString(value, `${label}.id`)
  if (!ID_RE.test(id)) throw new Error(`Invalid ${label}.id "${id}": must match ${ID_RE}`)
  if (seen.has(id)) throw new Error(`Duplicate gate id: ${id}`)
  seen.add(id)
  return id
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key])
    }
    return out
  }
  return value
}

export function validateAggregateConfig(raw) {
  if (!isPlainObject(raw)) throw new Error('Aggregate config must be a YAML/JSON object')
  checkAllowedKeys(raw, TOP_KEYS, 'aggregate config')
  if (raw.version !== 1) throw new Error('Aggregate config version must be 1')

  const baseline = raw.baseline === undefined ? null : assertNonEmptyString(raw.baseline, 'config.baseline')
  const taskPassRule = raw.task_pass_rule ?? 'all'
  if (!TASK_PASS_RULES.includes(taskPassRule))
    throw new Error(`Invalid config.task_pass_rule: expected one of ${TASK_PASS_RULES.join(', ')}`)

  const seenIds = new Set()
  let mcnemar = null
  if (raw.mcnemar !== undefined) {
    if (!isPlainObject(raw.mcnemar)) throw new Error('Invalid config.mcnemar: expected object')
    checkAllowedKeys(raw.mcnemar, MCNEMAR_KEYS, 'config.mcnemar')
    const alpha = raw.mcnemar.alpha ?? 0.05
    if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1)
      throw new Error('Invalid config.mcnemar.alpha: expected finite number between 0 and 1')
    const required = raw.mcnemar.required ?? false
    if (typeof required !== 'boolean')
      throw new Error('Invalid config.mcnemar.required: expected boolean')
    seenIds.add('mcnemar')
    mcnemar = { alpha, required }
  }

  let regressionGate = null
  if (raw.regression_gate !== undefined) {
    if (!isPlainObject(raw.regression_gate)) throw new Error('Invalid config.regression_gate: expected object')
    checkAllowedKeys(raw.regression_gate, REGRESSION_GATE_KEYS, 'config.regression_gate')
    if (seenIds.has('regression_gate')) throw new Error('Duplicate gate id: regression_gate')
    seenIds.add('regression_gate')
    const out = {}
    let ruleCount = 0
    for (const field of ['max_rate', 'max_strict_rate']) {
      if (raw.regression_gate[field] !== undefined) {
        if (typeof raw.regression_gate[field] !== 'number' || !Number.isFinite(raw.regression_gate[field]) || raw.regression_gate[field] < 0 || raw.regression_gate[field] > 1)
          throw new Error(`Invalid config.regression_gate.${field}: expected finite number between 0 and 1`)
        out[field] = raw.regression_gate[field]
        ruleCount++
      }
    }
    for (const field of ['max_count', 'max_non_pass_from_pass']) {
      if (raw.regression_gate[field] !== undefined) {
        if (!Number.isSafeInteger(raw.regression_gate[field]) || raw.regression_gate[field] < 0)
          throw new Error(`Invalid config.regression_gate.${field}: expected non-negative integer`)
        out[field] = raw.regression_gate[field]
        ruleCount++
      }
    }
    if (raw.regression_gate.require_complete_pairs !== undefined) {
      if (typeof raw.regression_gate.require_complete_pairs !== 'boolean')
        throw new Error('Invalid config.regression_gate.require_complete_pairs: expected boolean')
      out.require_complete_pairs = raw.regression_gate.require_complete_pairs
      ruleCount++
    }
    if (ruleCount === 0)
      throw new Error('Invalid config.regression_gate: specify at least one rule')
    const required = raw.regression_gate.required ?? false
    if (typeof required !== 'boolean')
      throw new Error('Invalid config.regression_gate.required: expected boolean')
    regressionGate = { ...out, required }
  }

  let noiseGates = []
  if (raw.noise_gates !== undefined) {
    if (!Array.isArray(raw.noise_gates)) throw new Error('Invalid config.noise_gates: expected array')
    noiseGates = raw.noise_gates.map((entry, idx) => {
      const ctx = `noise_gates[${idx}]`
      if (!isPlainObject(entry)) throw new Error(`Invalid ${ctx}: expected object`)
      checkAllowedKeys(entry, NOISE_KEYS, ctx)
      const id = assertId(entry.id, seenIds, ctx)
      const metric = assertNonEmptyString(entry.metric, `${ctx}.metric`)
      if (!NOISE_DIRECTIONS.includes(entry.direction))
        throw new Error(`Invalid ${ctx}.direction: expected one of ${NOISE_DIRECTIONS.join(', ')}`)
      const multiplier = entry.multiplier ?? 2
      if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier <= 0)
        throw new Error(`Invalid ${ctx}.multiplier: expected positive finite number`)
      const estimator = entry.estimator ?? 'mad'
      if (!NOISE_ESTIMATORS.includes(estimator))
        throw new Error(`Invalid ${ctx}.estimator: expected one of ${NOISE_ESTIMATORS.join(', ')}`)
      const minDelta = entry.min_delta ?? 0
      if (typeof minDelta !== 'number' || !Number.isFinite(minDelta) || minDelta < 0)
        throw new Error(`Invalid ${ctx}.min_delta: expected non-negative finite number`)
      const minRepeats = entry.min_repeats ?? 3
      if (!Number.isSafeInteger(minRepeats) || minRepeats < 2)
        throw new Error(`Invalid ${ctx}.min_repeats: expected integer >= 2`)
      const required = entry.required ?? false
      if (typeof required !== 'boolean')
        throw new Error(`Invalid ${ctx}.required: expected boolean`)
      const out = { id, metric, direction: entry.direction, multiplier, estimator, min_delta: minDelta, min_repeats: minRepeats, required }
      const effectiveMode = entry.mode ?? 'pooled_legacy'
      if (effectiveMode !== 'paired_task_delta') {
        if (entry.weighting !== undefined) {
          throw new Error(`Invalid ${ctx}.weighting: requires mode "paired_task_delta"`)
        }
        if (entry.min_tasks !== undefined) {
          throw new Error(`Invalid ${ctx}.min_tasks: requires mode "paired_task_delta"`)
        }
      }
      if (entry.mode !== undefined) {
        if (!NOISE_MODES.includes(entry.mode))
          throw new Error(`Invalid ${ctx}.mode: expected one of ${NOISE_MODES.join(', ')}`)
        out.mode = entry.mode
      }
      if (entry.weighting !== undefined) {
        if (!NOISE_WEIGHTINGS.includes(entry.weighting))
          throw new Error(`Invalid ${ctx}.weighting: expected one of ${NOISE_WEIGHTINGS.join(', ')}`)
        out.weighting = entry.weighting
      }
      if (entry.min_tasks !== undefined) {
        if (!Number.isSafeInteger(entry.min_tasks) || entry.min_tasks < 2)
          throw new Error(`Invalid ${ctx}.min_tasks: expected integer >= 2`)
        out.min_tasks = entry.min_tasks
      }
      return out
    })
  }

  let reliabilityGates = []
  if (raw.reliability_gates !== undefined) {
    if (!Array.isArray(raw.reliability_gates)) throw new Error('Invalid config.reliability_gates: expected array')
    reliabilityGates = raw.reliability_gates.map((entry, idx) => {
      const ctx = `reliability_gates[${idx}]`
      if (!isPlainObject(entry)) throw new Error(`Invalid ${ctx}: expected object`)
      checkAllowedKeys(entry, RELIABILITY_KEYS, ctx)
      const id = assertId(entry.id, seenIds, ctx)
      const out = { id }
      if (entry.unit !== undefined) {
        if (!RELIABILITY_UNITS.includes(entry.unit)) {
          throw new Error(`Invalid ${ctx}.unit: expected one of ${RELIABILITY_UNITS.join(', ')}`)
        }
        out.unit = entry.unit
      }
      if (entry.min_tasks !== undefined) {
        if (!Number.isSafeInteger(entry.min_tasks) || entry.min_tasks < 1) {
          throw new Error(`Invalid ${ctx}.min_tasks: expected integer >= 1`)
        }
        out.min_tasks = entry.min_tasks
      }
      let ruleCount = 0
      for (const field of ['min_pass_rate', 'min_strict_pass_rate', 'min_wilson_low', 'max_inconclusive_rate']) {
        if (entry[field] !== undefined) {
          if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field]) || entry[field] < 0 || entry[field] > 1)
            throw new Error(`Invalid ${ctx}.${field}: expected number between 0 and 1`)
          out[field] = entry[field]
          ruleCount++
        }
      }
      if (out.unit === 'task_mean' && out.min_wilson_low !== undefined) {
        throw new Error(`Invalid ${ctx}.min_wilson_low: min_wilson_low is not supported when unit is "task_mean"`)
      }
      if (entry.max_errors !== undefined) {
        if (!Number.isSafeInteger(entry.max_errors) || entry.max_errors < 0)
          throw new Error(`Invalid ${ctx}.max_errors: expected non-negative integer`)
        out.max_errors = entry.max_errors
        ruleCount++
      }
      if (entry.require_no_flaky !== undefined) {
        if (typeof entry.require_no_flaky !== 'boolean')
          throw new Error(`Invalid ${ctx}.require_no_flaky: expected boolean`)
        out.require_no_flaky = entry.require_no_flaky
        ruleCount++
      }
      if (ruleCount === 0)
        throw new Error(`Invalid ${ctx}: specify at least one of min_pass_rate, min_strict_pass_rate, min_wilson_low, max_errors, max_inconclusive_rate, or require_no_flaky`)
      const minRepeats = entry.min_repeats ?? 1
      if (!Number.isSafeInteger(minRepeats) || minRepeats < 1)
        throw new Error(`Invalid ${ctx}.min_repeats: expected integer >= 1`)
      const required = entry.required ?? false
      if (typeof required !== 'boolean')
        throw new Error(`Invalid ${ctx}.required: expected boolean`)
      return { ...out, min_repeats: minRepeats, required }
    })
  }

  let allowMixedProjects
  if (raw.allow_mixed_projects !== undefined) {
    if (typeof raw.allow_mixed_projects !== 'boolean') {
      throw new Error('Invalid config.allow_mixed_projects: expected boolean')
    }
    allowMixedProjects = raw.allow_mixed_projects
  }

  let mergeTaskBatches
  if (raw.merge_task_batches !== undefined) {
    if (typeof raw.merge_task_batches !== 'boolean') {
      throw new Error('Invalid config.merge_task_batches: expected boolean')
    }
    mergeTaskBatches = raw.merge_task_batches
  }

  let pricing
  if (raw.pricing !== undefined) {
    pricing = validatePricingTable(raw.pricing, 'config.pricing')
  }

  let untrackedSources
  if (raw.untracked_sources !== undefined) {
    if (!Array.isArray(raw.untracked_sources) || !raw.untracked_sources.every(s => typeof s === 'string' && s.trim() && !s.includes('\0'))) {
      throw new Error('Invalid config.untracked_sources: expected array of non-empty strings')
    }
    untrackedSources = [...new Set(raw.untracked_sources.map(s => s.trim()))]
  }

  return {
    version: 1,
    ...(baseline !== null && { baseline }),
    task_pass_rule: taskPassRule,
    ...(mcnemar && { mcnemar }),
    ...(regressionGate && { regression_gate: regressionGate }),
    ...(noiseGates.length > 0 && { noise_gates: noiseGates }),
    ...(reliabilityGates.length > 0 && { reliability_gates: reliabilityGates }),
    ...(allowMixedProjects !== undefined && { allow_mixed_projects: allowMixedProjects }),
    ...(mergeTaskBatches !== undefined && { merge_task_batches: mergeTaskBatches }),
    ...(pricing !== undefined && { pricing }),
    ...(untrackedSources !== undefined && { untracked_sources: untrackedSources })
  }
}

export function loadAggregateConfig(configInput, { baseDir = process.cwd() } = {}) {
  let raw
  let configPath = null
  if (typeof configInput === 'string') {
    configPath = resolve(baseDir, configInput)
    const content = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')
    try { raw = parseYaml(content) }
    catch (err) { throw new Error(`Failed to parse aggregate config ${configPath}: ${err.message}`) }
  } else if (isPlainObject(configInput)) {
    raw = configInput
  } else {
    throw new Error('Aggregate config must be a file path or object')
  }
  const config = validateAggregateConfig(raw)
  const configHash = createHash('sha256').update(JSON.stringify(canonicalize(config))).digest('hex')
  return { config, configPath, configHash }
}

function resolveTaskOutcome(binary, rule) {
  if (binary.total === 0) return 'inconclusive'
  if (rule === 'all') {
    if (binary.fail > 0) return 'fail'
    if (binary.passAll) return 'pass'
    return 'inconclusive'
  }
  if (rule === 'any') {
    if (binary.pass > 0) return 'pass'
    if (binary.fail > 0 && binary.inconclusive === 0 && binary.error === 0 && binary.skipped === 0) return 'fail'
    return 'inconclusive'
  }
  // majority: evaluator/infrastructure errors are never treated as task failures
  if (binary.pass > binary.total / 2) return 'pass'
  if (binary.fail > binary.total / 2) return 'fail'
  if (binary.decisive === binary.total && binary.fail >= binary.total / 2) return 'fail'
  return 'inconclusive'
}

function collectScoreSeries(runs) {
  const verdictScores = runs.map(r => r._effectiveScore)
  const scores = { 'verdict.score': summarizeNumeric(verdictScores) }
  const evalIds = new Set()
  const pairwiseIds = new Set()
  for (const r of runs) {
    for (const ev of r.evaluators ?? []) {
      if (ev?.id) evalIds.add(ev.id)
    }
    for (const pw of r._pairwise ?? []) {
      if (pw?.id) pairwiseIds.add(pw.id)
    }
  }
  for (const id of [...evalIds].sort()) {
    scores[`evaluator:${id}.score`] = summarizeNumeric(
      runs.map(r => r.evaluators?.find(e => e.id === id)?.verdict?.score)
    )
  }
  for (const id of [...pairwiseIds].sort()) {
    scores[`pairwise:${id}.score`] = summarizeNumeric(
      runs.map(r => r._pairwise?.find(p => p.id === id)?.verdict?.score)
    )
  }
  return scores
}

function collectResourceSeries(runs) {
  const resources = {}
  for (const key of RESOURCE_KEYS) {
    resources[key] = summarizeNumeric(runs.map(r => r.resources?.[key]))
  }
  for (const key of USAGE_KEYS) {
    resources[`usage.${key}`] = summarizeNumeric(runs.map(r => r.resources?.usage?.[key]))
  }
  if (runs.some(r => r.resources?.tree)) {
    for (const key of TREE_RESOURCE_KEYS) {
      resources[`tree.${key}`] = summarizeNumeric(runs.map(r => r.resources?.tree?.[key]))
    }
    for (const key of USAGE_KEYS) {
      resources[`tree.usage.${key}`] = summarizeNumeric(runs.map(r => r.resources?.tree?.usage?.[key]))
    }
  }
  if (runs.some(r => r.resources?.subagents)) {
    for (const key of SUBAGENT_RESOURCE_KEYS) {
      resources[`subagents.${key}`] = summarizeNumeric(runs.map(r => r.resources?.subagents?.[key]))
    }
  }
  return resources
}

function resolveMetricValueFromRun(r, metric) {
  if (metric === 'passRate') {
    return r._effectiveStatus === 'pass' ? 1 : r._effectiveStatus === 'fail' ? 0 : null
  }
  if (metric === 'verdict.score') {
    return r._effectiveScore
  }
  if (metric.startsWith('evaluator:') && metric.endsWith('.score')) {
    const id = metric.slice('evaluator:'.length, -'.score'.length)
    return r.evaluators?.find(e => e.id === id)?.verdict?.score
  }
  if (metric.startsWith('pairwise:') && metric.endsWith('.score')) {
    const id = metric.slice('pairwise:'.length, -'.score'.length)
    return r._pairwise?.find(p => p.id === id)?.verdict?.score
  }
  if (metric.startsWith('resources.tree.usage.')) {
    const key = metric.slice('resources.tree.usage.'.length)
    if (USAGE_KEYS.includes(key)) return r.resources?.tree?.usage?.[key]
  } else if (metric.startsWith('resources.tree.')) {
    const key = metric.slice('resources.tree.'.length)
    if (TREE_RESOURCE_KEYS.includes(key)) return r.resources?.tree?.[key]
  } else if (metric.startsWith('resources.subagents.')) {
    const key = metric.slice('resources.subagents.'.length)
    if (SUBAGENT_RESOURCE_KEYS.includes(key)) return r.resources?.subagents?.[key]
  } else if (metric.startsWith('resources.usage.')) {
    const key = metric.slice('resources.usage.'.length)
    if (USAGE_KEYS.includes(key)) return r.resources?.usage?.[key]
  } else if (metric.startsWith('resources.')) {
    const key = metric.slice('resources.'.length)
    if (RESOURCE_KEYS.includes(key)) return r.resources?.[key]
  }
  return undefined
}

function resolveMetricSeriesFromRuns(runs, metric) {
  return summarizeNumeric(runs.map(r => resolveMetricValueFromRun(r, metric)))
}

function indexUniqueRepeats(runs) {
  const map = new Map()
  for (const r of runs) {
    if (!Number.isSafeInteger(r.repeat)) return null
    if (map.has(r.repeat)) return null
    map.set(r.repeat, r)
  }
  return map.size > 0 ? map : null
}

function buildPairedTaskEntries(baseRunsByTask, treatRunsByTask, metric) {
  const allTaskIds = new Set([...baseRunsByTask.keys(), ...treatRunsByTask.keys()])
  const entries = []
  for (const taskId of allTaskIds) {
    const bRuns = baseRunsByTask.get(taskId)
    const tRuns = treatRunsByTask.get(taskId)
    if (!bRuns?.length || !tRuns?.length) {
      entries.push({ taskId, unpaired: true })
      continue
    }
    const bRep = indexUniqueRepeats(bRuns)
    const tRep = indexUniqueRepeats(tRuns)
    if (bRep && tRep) {
      const repKeys = [...new Set([...bRep.keys(), ...tRep.keys()])].sort((a, b) => a - b)
      const hasOverlap = repKeys.some(k => bRep.has(k) && tRep.has(k))
      if (hasOverlap) {
        entries.push({
          taskId,
          pairingLevel: 'repeat_paired',
          pairs: repKeys.map(k => ({
            repeat: k,
            base: bRep.has(k) ? resolveMetricValueFromRun(bRep.get(k), metric) : undefined,
            treat: tRep.has(k) ? resolveMetricValueFromRun(tRep.get(k), metric) : undefined
          }))
        })
        continue
      }
      entries.push({ taskId, unpaired: true })
      continue
    }
    entries.push({
      taskId,
      pairingLevel: 'task_mean_diff',
      baseValues: bRuns.map(r => resolveMetricValueFromRun(r, metric)),
      treatValues: tRuns.map(r => resolveMetricValueFromRun(r, metric))
    })
  }
  return entries
}

function reliabilityUnitNote(unit, taskPassRule) {
  if (unit === 'task_rule') {
    return `Evaluated across distinct taskIds using task_pass_rule="${taskPassRule ?? 'all'}"; each task receives equal binary weight.`
  }
  if (unit === 'task_mean') {
    return 'Equal-weighted mean of per-task pass rates across distinct taskIds; immune to unequal repeat counts.'
  }
  return 'Pooled across all task x repeat runs; reflects within-set repeat volume as well as task count.'
}

function evaluateReliabilityGate(groupSummary, gate, { configuredTaskCount = null, taskPassRule = 'all' } = {}) {
  const unit = gate.unit ?? 'run'
  const unitNote = reliabilityUnitNote(unit, taskPassRule)
  const b = groupSummary.binary
  const tb = groupSummary.taskBinary ?? {}
  const tm = groupSummary.taskMean ?? null
  const perTask = Array.isArray(groupSummary.perTask) ? groupSummary.perTask : []
  const flakyTasks = groupSummary.flakyTasks ?? 0
  const evaluatedTasks = groupSummary.taskCount ?? perTask.length
  const minRepeatsPerTask = tm?.minRepeatsPerTask ?? (perTask.length > 0 ? Math.min(...perTask.map(t => t.binary?.total ?? 0)) : 0)
  const maxRepeatsPerTask = tm?.maxRepeatsPerTask ?? (perTask.length > 0 ? Math.max(...perTask.map(t => t.binary?.total ?? 0)) : 0)
  const minDecisiveRepeatsPerTask = tm?.minDecisiveRepeatsPerTask ?? (perTask.length > 0 ? Math.min(...perTask.map(t => t.binary?.decisive ?? 0)) : 0)
  const decisiveTasks = unit === 'task_rule'
    ? (tb.decisive ?? 0)
    : (tm?.decisiveTaskCount ?? perTask.filter(t => (t.binary?.decisive ?? 0) > 0).length)

  const taskInconclusiveRates = perTask
    .map(t => (t.binary?.total > 0 ? ((t.binary.inconclusive ?? 0) + (t.binary.skipped ?? 0)) / t.binary.total : null))
    .filter(v => v !== null)
  const taskMeanIncRate = taskInconclusiveRates.length > 0
    ? taskInconclusiveRates.reduce((acc, v) => acc + v, 0) / taskInconclusiveRates.length
    : null

  const runIncCount = (b.inconclusive ?? 0) + (b.skipped ?? 0)
  const taskRuleIncCount = (tb.inconclusive ?? 0) + (tb.skipped ?? 0)

  const uTotal = unit === 'run' ? b.total : (unit === 'task_rule' ? (tb.total ?? 0) : evaluatedTasks)
  const uPass = unit === 'run' ? b.pass : (unit === 'task_rule' ? (tb.pass ?? 0) : null)
  const uFail = unit === 'run' ? b.fail : (unit === 'task_rule' ? (tb.fail ?? 0) : null)
  const uInc = unit === 'run' ? (b.inconclusive ?? 0) : (unit === 'task_rule' ? (tb.inconclusive ?? 0) : null)
  const uSkip = unit === 'run' ? (b.skipped ?? 0) : (unit === 'task_rule' ? (tb.skipped ?? 0) : null)
  const uDecisive = unit === 'run' ? b.decisive : (unit === 'task_rule' ? (tb.decisive ?? 0) : decisiveTasks)
  const uPassRate = unit === 'run' ? b.passRate : (unit === 'task_rule' ? (tb.passRate ?? null) : (tm?.equalWeightedPassRate ?? null))
  const uStrictPassRate = unit === 'run' ? b.strictPassRate : (unit === 'task_rule' ? (tb.strictPassRate ?? null) : (tm?.equalWeightedStrictPassRate ?? null))
  const uWilson95 = unit === 'run' ? b.wilson95 : (unit === 'task_rule' ? (tb.wilson95 ?? null) : null)
  const uIncRate = unit === 'run'
    ? (b.total > 0 ? runIncCount / b.total : null)
    : (unit === 'task_rule' ? ((tb.total ?? 0) > 0 ? taskRuleIncCount / tb.total : null) : taskMeanIncRate)
  const uFlaky = unit === 'run' ? b.flaky : flakyTasks > 0

  const evidence = {
    unit,
    unitNote,
    ...(configuredTaskCount !== null && { configuredTasks: configuredTaskCount }),
    evaluatedTasks,
    decisiveTasks,
    minRepeatsPerTask,
    maxRepeatsPerTask,
    total: uTotal,
    pass: uPass,
    fail: uFail,
    error: b.error ?? 0,
    inconclusive: uInc,
    skipped: uSkip,
    inconclusiveRate: uIncRate,
    decisive: uDecisive,
    passRate: uPassRate,
    strictPassRate: uStrictPassRate,
    wilson95: uWilson95,
    flaky: uFlaky,
    flakyTasks,
    ...(unit === 'task_mean' && tm && {
      passRateDispersion: tm.passRateDispersion,
      strictPassRateDispersion: tm.strictPassRateDispersion
    })
  }

  if (gate.max_errors !== undefined && (b.error ?? 0) > gate.max_errors) {
    return {
      id: gate.id,
      type: 'reliability_gate',
      required: gate.required,
      verdict: {
        status: 'error',
        score: null,
        explain: `Reliability errored: ${b.error} evaluation error(s) > max_errors ${gate.max_errors}.`
      },
      evidence
    }
  }

  const needsDecisive =
    gate.min_pass_rate !== undefined ||
    gate.min_wilson_low !== undefined ||
    gate.require_no_flaky !== undefined

  if (gate.min_tasks !== undefined && evaluatedTasks < gate.min_tasks) {
    return {
      id: gate.id,
      type: 'reliability_gate',
      required: gate.required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Insufficient evaluated tasks for "${gate.id}" (${evaluatedTasks} < min_tasks ${gate.min_tasks}).`
      },
      evidence
    }
  }

  if (unit === 'run' && b.total < gate.min_repeats) {
    return {
      id: gate.id,
      type: 'reliability_gate',
      required: gate.required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Insufficient total repeats for "${gate.id}" (${b.total} < min_repeats ${gate.min_repeats}).`
      },
      evidence
    }
  }
  if (unit !== 'run' && minRepeatsPerTask < gate.min_repeats) {
    return {
      id: gate.id,
      type: 'reliability_gate',
      required: gate.required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Insufficient repeats per task for "${gate.id}" (minRepeatsPerTask=${minRepeatsPerTask} < min_repeats ${gate.min_repeats}).`
      },
      evidence
    }
  }

  const reasons = []
  if (gate.min_strict_pass_rate !== undefined && (uStrictPassRate === null || uStrictPassRate < gate.min_strict_pass_rate)) {
    reasons.push(`strictPassRate ${uStrictPassRate === null ? 'N/A' : uStrictPassRate.toFixed(3)} < ${gate.min_strict_pass_rate}`)
  }
  if (gate.max_inconclusive_rate !== undefined && (uIncRate === null || uIncRate > gate.max_inconclusive_rate)) {
    reasons.push(`inconclusiveRate ${uIncRate === null ? 'N/A' : uIncRate.toFixed(3)} > ${gate.max_inconclusive_rate}`)
  }

  const insufficientDecisiveTasks = needsDecisive && gate.min_tasks !== undefined && decisiveTasks < gate.min_tasks
  const insufficientDecisiveRepeats = needsDecisive && (
    unit === 'run'
      ? b.decisive < gate.min_repeats
      : minDecisiveRepeatsPerTask < gate.min_repeats
  )
  if (insufficientDecisiveTasks || insufficientDecisiveRepeats) {
    if (reasons.length > 0) {
      return {
        id: gate.id,
        type: 'reliability_gate',
        required: gate.required,
        verdict: {
          status: 'fail',
          score: uStrictPassRate ?? uPassRate,
          explain: `Reliability failed: ${reasons.join('; ')}.`
        },
        evidence
      }
    }
    const detail = insufficientDecisiveTasks
      ? `Insufficient decisive tasks for "${gate.id}" (${decisiveTasks} < min_tasks ${gate.min_tasks}).`
      : (unit === 'run'
          ? `Insufficient decisive repeats for "${gate.id}" (${b.decisive} < min_repeats ${gate.min_repeats}).`
          : `Insufficient decisive repeats per task for "${gate.id}" (minDecisiveRepeatsPerTask=${minDecisiveRepeatsPerTask} < min_repeats ${gate.min_repeats}).`)
    return {
      id: gate.id,
      type: 'reliability_gate',
      required: gate.required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: detail
      },
      evidence
    }
  }

  if (gate.min_pass_rate !== undefined && (uPassRate === null || uPassRate < gate.min_pass_rate)) {
    reasons.push(`passRate ${uPassRate === null ? 'N/A' : uPassRate.toFixed(3)} < ${gate.min_pass_rate}`)
  }
  if (gate.min_wilson_low !== undefined && (uWilson95?.low ?? 0) < gate.min_wilson_low) {
    reasons.push(`wilson95.low ${(uWilson95?.low ?? 0).toFixed(3)} < ${gate.min_wilson_low}`)
  }
  if (gate.require_no_flaky === true && uFlaky) {
    reasons.push(`flaky (${flakyTasks}/${evaluatedTasks} task(s) had inconsistent repeats)`)
  }
  const passed = reasons.length === 0
  const passSummary = unit === 'task_mean'
    ? `equalWeightedPassRate=${uPassRate === null ? 'N/A' : uPassRate.toFixed(3)}, strictPassRate=${uStrictPassRate === null ? 'N/A' : uStrictPassRate.toFixed(3)}`
    : `${uPass}/${uTotal} passed, strictPassRate=${uStrictPassRate === null ? 'N/A' : uStrictPassRate.toFixed(3)}, wilson95.low=${(uWilson95?.low ?? 0).toFixed(3)}`
  return {
    id: gate.id,
    type: 'reliability_gate',
    required: gate.required,
    verdict: {
      status: passed ? 'pass' : 'fail',
      score: uPassRate ?? uStrictPassRate,
      explain: passed
        ? `Reliability satisfied [${unit}] (${passSummary}).`
        : `Reliability failed [${unit}]: ${reasons.join('; ')}.`
    },
    evidence
  }
}

function evaluateRegressionGate(regression, baseSummary, treatSummary, gate) {
  if (regression.pairedTasks === 0) {
    return {
      id: 'regression_gate',
      type: 'regression_gate',
      required: gate.required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: 'No paired tasks available to evaluate regression gate (pairedTasks=0).'
      },
      evidence: regression
    }
  }
  if (gate.require_complete_pairs === true && (treatSummary.binary.error > 0 || baseSummary.binary.error > 0)) {
    return {
      id: 'regression_gate',
      type: 'regression_gate',
      required: gate.required,
      verdict: {
        status: 'error',
        score: null,
        explain: `Incomplete pairs due to evaluation error(s) (baseline errors=${baseSummary.binary.error}, treatment errors=${treatSummary.binary.error}).`
      },
      evidence: regression
    }
  }
  const failReasons = []
  if (gate.max_count !== undefined && regression.regressedCount > gate.max_count) {
    failReasons.push(`regressedCount ${regression.regressedCount} > max_count ${gate.max_count}`)
  }
  if (gate.max_non_pass_from_pass !== undefined && regression.nonPassFromPassCount > gate.max_non_pass_from_pass) {
    failReasons.push(`nonPassFromPassCount ${regression.nonPassFromPassCount} > max_non_pass_from_pass ${gate.max_non_pass_from_pass}`)
  }
  if (gate.max_rate !== undefined && regression.regressionRate !== null && regression.regressionRate > gate.max_rate) {
    failReasons.push(`regressionRate ${regression.regressionRate.toFixed(3)} > max_rate ${gate.max_rate}`)
  }
  if (gate.max_strict_rate !== undefined && regression.strictRegressionRate !== null && regression.strictRegressionRate > gate.max_strict_rate) {
    failReasons.push(`strictRegressionRate ${regression.strictRegressionRate.toFixed(3)} > max_strict_rate ${gate.max_strict_rate}`)
  }
  if (gate.require_complete_pairs === true && (regression.unpairedBaselineTasks > 0 || regression.unpairedTreatmentTasks > 0)) {
    failReasons.push(`unpaired tasks present (baseline=${regression.unpairedBaselineTasks}, treatment=${regression.unpairedTreatmentTasks})`)
  }
  if (failReasons.length > 0) {
    return {
      id: 'regression_gate',
      type: 'regression_gate',
      required: gate.required,
      verdict: {
        status: 'fail',
        score: regression.strictRegressionRate ?? regression.regressionRate,
        explain: `Regression gate failed: ${failReasons.join('; ')}.`
      },
      evidence: regression
    }
  }

  const incReasons = []
  if (gate.require_complete_pairs === true && regression.excludedTasks > 0) {
    incReasons.push(`${regression.excludedTasks} excluded inconclusive task pair(s)`)
  }
  if (gate.max_rate !== undefined && regression.regressionRate === null) {
    incReasons.push('regressionRate is N/A (baselinePassCount=0)')
  }
  if (gate.max_strict_rate !== undefined && regression.strictRegressionRate === null) {
    incReasons.push('strictRegressionRate is N/A (strictBaselinePassCount=0)')
  }
  if (incReasons.length > 0) {
    return {
      id: 'regression_gate',
      type: 'regression_gate',
      required: gate.required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Regression gate inconclusive: ${incReasons.join('; ')}.`
      },
      evidence: regression
    }
  }

  return {
    id: 'regression_gate',
    type: 'regression_gate',
    required: gate.required,
    verdict: {
      status: 'pass',
      score: regression.strictRegressionRate ?? regression.regressionRate,
      explain: `Regression gate passed (regressed=${regression.regressedCount}/${regression.baselinePassCount}, strict=${regression.nonPassFromPassCount}/${regression.strictBaselinePassCount}).`
    },
    evidence: regression
  }
}

function extractResultId(run) {
  for (const candidate of [run?.resultId, run?.provenance?.resultId]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return null
}

function resolveAggregateProjects(tasks, allowMixedProjects) {
  const distinctProjects = new Set()
  let untaggedTaskCount = 0
  let hasMixedWithinTask = false

  for (const t of tasks) {
    if (t.hasMixedWithinTask) hasMixedWithinTask = true
    if (t.project !== null && t.project !== undefined) {
      distinctProjects.add(t.project)
    } else {
      untaggedTaskCount += 1
    }
  }

  if (distinctProjects.size === 0) {
    return {}
  }
  if (distinctProjects.size === 1 && untaggedTaskCount === 0 && !hasMixedWithinTask) {
    return { project: [...distinctProjects][0] }
  }
  if (!allowMixedProjects) {
    const labels = [...distinctProjects].sort()
    if (untaggedTaskCount > 0 || hasMixedWithinTask) labels.push('(untagged)')
    throw new Error(`Refusing to aggregate results from mixed projects: [${labels.join(', ')}]. Set allow_mixed_projects: true to override.`)
  }
  return {
    projects: [...distinctProjects].sort(),
    untaggedTaskCount
  }
}

function normalizeInputTasks(input, { mergeTaskBatches = false } = {}) {
  let explicitBaseline = null
  let taskEntries

  if (Array.isArray(input)) {
    taskEntries = input
  } else if (isPlainObject(input)) {
    if (Array.isArray(input.tasks)) {
      if (input.project !== undefined) {
        throw new Error('Unknown field "project" on aggregate wrapper; set "project" on individual task entries')
      }
      if (typeof input.baseline === 'string' && input.baseline.trim()) explicitBaseline = input.baseline
      taskEntries = input.tasks
    } else if (Array.isArray(input.runs)) {
      if (input.project !== undefined) {
        throw new Error('Unknown field "project" on aggregate wrapper; set "project" on individual run entries')
      }
      if (typeof input.baseline === 'string' && input.baseline.trim()) explicitBaseline = input.baseline
      // Group flat evaluate runs by task -> group
      const byTask = new Map()
      const projectsByTask = new Map()
      for (let i = 0; i < input.runs.length; i++) {
        const r = input.runs[i]
        if (!isPlainObject(r)) throw new Error(`Invalid runs[${i}]: expected object`)
        const runProject = validateOptionalProject(r.project, `runs[${i}].project`)
        const taskId = typeof r.task === 'string' && r.task.trim() ? r.task.trim() : 'default'
        if (!byTask.has(taskId)) {
          byTask.set(taskId, [])
          projectsByTask.set(taskId, { nonNull: new Set(), untaggedCount: 0 })
        }
        const pInfo = projectsByTask.get(taskId)
        if (runProject !== null) pInfo.nonNull.add(runProject)
        else pInfo.untaggedCount += 1
        const group = typeof r.group === 'string' && r.group.trim()
          ? r.group.trim()
          : (typeof r.name === 'string' && r.name.trim() ? r.name.trim() : 'default')
        byTask.get(taskId).push({ ...r, group })
      }
      if (byTask.size === 0) throw new Error('Aggregate input must contain at least one task result')
      return {
        explicitBaseline,
        tasks: [...byTask.entries()].map(([taskId, arms]) => {
          const pInfo = projectsByTask.get(taskId)
          if (pInfo.nonNull.size > 1) {
            throw new Error(`Conflicting project labels within task "${taskId}": ${[...pInfo.nonNull].sort().join(', ')}`)
          }
          const project = pInfo.nonNull.size === 1 ? [...pInfo.nonNull][0] : null
          const hasMixedWithinTask = pInfo.nonNull.size === 1 && pInfo.untaggedCount > 0
          return { taskId, baselineHint: null, arms, comparisons: [], project, hasMixedWithinTask }
        })
      }
    } else if (Array.isArray(input.arms)) {
      // Single compare output: input.baseline is an arm name, resolved via baselineHint below
      taskEntries = [input]
    } else {
      throw new Error('Aggregate input must be a compare result, an array of compare results, { tasks: [...] }, or { runs: [...] }')
    }
  } else {
    throw new Error('Aggregate input must be a JSON object or array')
  }

  if (taskEntries.length === 0) throw new Error('Aggregate input must contain at least one task result')

  const seenTaskIds = new Set()
  const rawNormalized = taskEntries.map((entry, idx) => {
    if (!isPlainObject(entry) || !Array.isArray(entry.arms) || entry.arms.length === 0)
      throw new Error(`Invalid task entry at index ${idx}: expected object with non-empty arms array`)
    const project = validateOptionalProject(entry.project, `tasks[${idx}].project`)
    const rawTaskId = typeof entry.taskId === 'string' && entry.taskId.trim()
      ? entry.taskId.trim()
      : (typeof entry.task === 'string' && entry.task.trim() ? entry.task.trim() : null)
    if (taskEntries.length > 1 && !rawTaskId) {
      throw new Error(`Multi-task aggregate requires explicit non-empty "taskId" or "task" on every task entry (missing at index ${idx})`)
    }
    const taskId = rawTaskId ?? 'default'
    if (!mergeTaskBatches && seenTaskIds.has(taskId)) {
      throw new Error(`Duplicate taskId "${taskId}" in aggregate input`)
    }
    seenTaskIds.add(taskId)
    let baselineHint = null
    if (entry.baseline) {
      const bArm = entry.arms.find(a => a.name === entry.baseline)
      baselineHint = bArm?.group ?? entry.baseline
    }
    const comparisons = Array.isArray(entry.comparisons) ? entry.comparisons : []
    return { taskId, baselineHint, arms: entry.arms, comparisons, project, hasMixedWithinTask: false, batchIndex: idx }
  })

  if (!mergeTaskBatches) {
    return { explicitBaseline, tasks: rawNormalized }
  }

  const mergedByTaskId = new Map()
  for (const batch of rawNormalized) {
    let acc = mergedByTaskId.get(batch.taskId)
    if (!acc) {
      acc = {
        taskId: batch.taskId,
        baselineHint: batch.baselineHint,
        arms: [],
        comparisons: [],
        projectsNonNull: new Set(),
        untaggedCount: 0,
        seenArmNames: new Set()
      }
      mergedByTaskId.set(batch.taskId, acc)
    } else if (batch.baselineHint !== null) {
      if (acc.baselineHint === null) {
        acc.baselineHint = batch.baselineHint
      } else if (acc.baselineHint !== batch.baselineHint) {
        throw new Error(`Conflicting baseline groups across merged batches for task "${batch.taskId}": "${acc.baselineHint}" vs "${batch.baselineHint}"`)
      }
    }
    if (batch.project !== null) acc.projectsNonNull.add(batch.project)
    else acc.untaggedCount += 1
    if (acc.projectsNonNull.size > 1) {
      throw new Error(`Conflicting project labels within task "${batch.taskId}": ${[...acc.projectsNonNull].sort().join(', ')}`)
    }

    const batchCompByName = new Map()
    for (const c of batch.comparisons) {
      if (isPlainObject(c) && typeof c.name === 'string' && c.name) {
        batchCompByName.set(c.name, c)
      }
    }

    for (const arm of batch.arms) {
      const origName = typeof arm?.name === 'string' && arm.name ? arm.name : ''
      const explicitGroup = typeof arm?.group === 'string' && arm.group ? arm.group : origName
      let effectiveName = origName
      if (origName && acc.seenArmNames.has(effectiveName)) {
        let suffix = batch.batchIndex
        while (acc.seenArmNames.has(`${origName}#b${suffix}`)) suffix++
        effectiveName = `${origName}#b${suffix}`
      }
      if (effectiveName) acc.seenArmNames.add(effectiveName)
      acc.arms.push({
        ...arm,
        name: effectiveName,
        ...(effectiveName !== origName && { originalName: origName }),
        ...(explicitGroup && { group: explicitGroup })
      })
      const localComp = batchCompByName.get(origName)
      if (localComp) {
        acc.comparisons.push({ ...localComp, name: effectiveName })
      }
    }
  }

  const tasks = [...mergedByTaskId.values()].map(acc => ({
    taskId: acc.taskId,
    baselineHint: acc.baselineHint,
    arms: acc.arms,
    comparisons: acc.comparisons,
    project: acc.projectsNonNull.size === 1 ? [...acc.projectsNonNull][0] : null,
    hasMixedWithinTask: acc.projectsNonNull.size === 1 && acc.untaggedCount > 0
  }))

  return { explicitBaseline, tasks }
}

function collectFailedEvaluatorIds(run) {
  const failed = new Set()
  for (const ev of run?.evaluators ?? []) {
    if (ev?.id && (ev.verdict?.status === 'fail' || ev.verdict?.status === 'error')) {
      failed.add(ev.id)
    }
  }
  for (const pw of run?._pairwise ?? []) {
    if (pw?.id && (pw.verdict?.status === 'fail' || pw.verdict?.status === 'error')) {
      failed.add(pw.id)
    }
  }
  return [...failed].sort()
}

function attachEffectiveVerdict(arm, comp, isBaseline) {
  const singleStatus = arm.verdict?.status ?? 'inconclusive'
  const singleScore = (typeof arm.verdict?.score === 'number' && Number.isFinite(arm.verdict.score))
    ? arm.verdict.score
    : null
  const pairwiseStatus = isBaseline
    ? null
    : (comp?.pairwiseVerdict?.status ?? null)
  const effectiveStatus = isBaseline
    ? singleStatus
    : (comp?.admissionVerdict?.status ?? arm.admissionVerdict?.status ?? singleStatus)
  const effectiveScore = isBaseline
    ? arm.verdict?.score
    : (comp?.admissionVerdict?.score ?? arm.admissionVerdict?.score ?? arm.verdict?.score)
  const pairwise = isBaseline ? [] : (comp?.pairwise ?? arm.pairwise ?? [])
  return {
    ...arm,
    _effectiveStatus: effectiveStatus,
    _effectiveScore: effectiveScore,
    _singleStatus: singleStatus,
    _singleScore: singleScore,
    _pairwiseStatus: pairwiseStatus,
    _pairwise: pairwise
  }
}

export function aggregateResults(input, loadedConfig = null) {
  const startedAll = Date.now()
  const config = loadedConfig?.config ?? validateAggregateConfig({ version: 1 })
  const taskPassRule = config.task_pass_rule
  const { explicitBaseline, tasks } = normalizeInputTasks(input, { mergeTaskBatches: config.merge_task_batches === true })
  const projectFields = resolveAggregateProjects(tasks, config.allow_mixed_projects === true)

  const allGroupsSet = new Set()
  const seenResultIds = new Set()
  const perTaskGroups = tasks.map(t => {
    const map = new Map()
    const compByName = new Map()
    for (const c of t.comparisons ?? []) {
      if (isPlainObject(c) && typeof c.name === 'string' && c.name) compByName.set(c.name, c)
    }
    for (const arm of t.arms) {
      const group = typeof arm.group === 'string' && arm.group ? arm.group : arm.name
      if (typeof group !== 'string' || !group)
        throw new Error(`Arm missing name/group in task "${t.taskId}"`)
      const rid = extractResultId(arm)
      if (rid) {
        if (seenResultIds.has(rid))
          throw new Error(`Duplicate resultId "${rid}" in aggregate input`)
        seenResultIds.add(rid)
      }
      allGroupsSet.add(group)
      if (!map.has(group)) map.set(group, [])
      map.get(group).push(arm)
    }
    return { taskId: t.taskId, baselineHint: t.baselineHint, map, compByName }
  })

  const allGroups = [...allGroupsSet]
  const requestedBaseline = config.baseline ?? explicitBaseline
  let baselineGroup
  if (requestedBaseline) {
    if (!allGroupsSet.has(requestedBaseline))
      throw new Error(`Baseline group "${requestedBaseline}" not found in input`)
    baselineGroup = requestedBaseline
  } else {
    baselineGroup = tasks[0].baselineHint && allGroupsSet.has(tasks[0].baselineHint)
      ? tasks[0].baselineHint
      : allGroups[0]
  }

  const groups = {}
  const groupTaskRuns = new Map()
  for (const group of allGroups) {
    const isBaseline = group === baselineGroup
    const allRuns = []
    const perTask = []
    const runsByTask = new Map()
    for (const t of perTaskGroups) {
      const rawRuns = t.map.get(group)
      if (!rawRuns) continue
      const runs = rawRuns.map(r => attachEffectiveVerdict(r, t.compByName.get(r.name), isBaseline))
      runsByTask.set(t.taskId, runs)
      allRuns.push(...runs)
      const binary = summarizeBinary(runs.map(r => r._effectiveStatus))
      const taskFailedSet = new Set()
      const runIndex = runs.map(r => {
        const failedEvaluators = collectFailedEvaluatorIds(r)
        for (const id of failedEvaluators) taskFailedSet.add(id)
        return {
          resultId: extractResultId(r),
          name: r.originalName ?? r.name,
          ...(r.repeat !== undefined && { repeat: r.repeat }),
          status: r._effectiveStatus,
          score: typeof r._effectiveScore === 'number' && Number.isFinite(r._effectiveScore) ? r._effectiveScore : null,
          singleStatus: r._singleStatus,
          singleScore: r._singleScore,
          ...(r._pairwiseStatus !== null && { pairwiseStatus: r._pairwiseStatus }),
          failedEvaluators
        }
      })
      const singleBinary = summarizeBinary(runs.map(r => r._singleStatus))
      const singleTaskOutcome = resolveTaskOutcome(singleBinary, taskPassRule)
      perTask.push({
        taskId: t.taskId,
        repeatCount: runs.length,
        binary,
        singleBinary,
        taskOutcome: resolveTaskOutcome(binary, taskPassRule),
        singleTaskOutcome,
        failedEvaluators: [...taskFailedSet].sort(),
        runs: runIndex,
        scores: collectScoreSeries(runs),
        resources: collectResourceSeries(runs)
      })
    }
    groupTaskRuns.set(group, runsByTask)
    const flakyTasks = perTask.filter(t => t.binary.flaky).length
    const groupBinary = summarizeBinary(allRuns.map(r => r._effectiveStatus))
    // Group-level flakiness reflects inconsistent repeats within at least one task,
    // never cross-task difficulty differences between deterministic tasks.
    groupBinary.flaky = flakyTasks > 0
    const groupSingleBinary = summarizeBinary(allRuns.map(r => r._singleStatus))
    groupSingleBinary.flaky = perTask.filter(t => t.singleBinary.flaky).length > 0
    const groupTaskBinary = summarizeBinary(perTask.map(t => t.taskOutcome))
    const groupSingleTaskBinary = summarizeBinary(perTask.map(t => t.singleTaskOutcome))
    const passRateDispersion = summarizeNumeric(perTask.map(t => t.binary.passRate))
    const strictPassRateDispersion = summarizeNumeric(perTask.map(t => t.binary.strictPassRate))
    const taskMean = {
      configuredTaskCount: tasks.length,
      evaluatedTaskCount: perTask.length,
      decisiveTaskCount: perTask.filter(t => t.binary.decisive > 0).length,
      missingTaskCount: tasks.length - perTask.length,
      minRepeatsPerTask: perTask.length > 0 ? Math.min(...perTask.map(t => t.binary.total)) : 0,
      maxRepeatsPerTask: perTask.length > 0 ? Math.max(...perTask.map(t => t.binary.total)) : 0,
      minDecisiveRepeatsPerTask: perTask.length > 0 ? Math.min(...perTask.map(t => t.binary.decisive)) : 0,
      equalWeightedPassRate: passRateDispersion.mean,
      passRateDispersion,
      equalWeightedStrictPassRate: strictPassRateDispersion.mean,
      strictPassRateDispersion,
      independenceNote: 'Task-level summaries treat distinct taskIds as the primary unit; distributional independence across tasks depends on benchmark design.'
    }
    groups[group] = {
      name: group,
      taskCount: perTask.length,
      repeatCount: allRuns.length,
      flakyTasks,
      binary: groupBinary,
      singleBinary: groupSingleBinary,
      taskBinary: groupTaskBinary,
      singleTaskBinary: groupSingleTaskBinary,
      taskMean,
      denominators: {
        configuredTasks: tasks.length,
        evaluatedTasks: perTask.length,
        decisiveTasks: groupTaskBinary.decisive,
        excludedInconclusiveTasks: perTask.length - groupTaskBinary.decisive,
        totalRuns: groupBinary.total,
        decisiveRuns: groupBinary.decisive,
        errorRuns: groupBinary.error ?? 0,
        inconclusiveRuns: (groupBinary.inconclusive ?? 0) + (groupBinary.skipped ?? 0)
      },
      scores: collectScoreSeries(allRuns),
      resources: collectResourceSeries(allRuns),
      perTask
    }
  }

  const treatmentGroups = allGroups.filter(g => g !== baselineGroup)
  const baseSummary = groups[baselineGroup]
  const baseByTask = new Map(baseSummary.perTask.map(t => [t.taskId, t]))
  const baseRunsByTask = groupTaskRuns.get(baselineGroup)

  const hasAnyGates = Boolean(config.mcnemar || config.regression_gate || config.noise_gates?.length || config.reliability_gates?.length)
  const comparisons = treatmentGroups.map(name => {
    const treatSummary = groups[name]
    const treatRunsByTask = groupTaskRuns.get(name)
    let bothPass = 0
    let bothFail = 0
    let b = 0
    let c = 0
    let passToInconclusiveCount = 0
    let excludedTasks = 0
    let pairedTasks = 0
    const regressedTaskIds = []
    const nonPassFromPassTaskIds = []
    const fixedTaskIds = []
    const pairedBaseRuns = []
    const pairedTreatRuns = []
    for (const tEntry of treatSummary.perTask) {
      const bEntry = baseByTask.get(tEntry.taskId)
      if (!bEntry) continue
      pairedTasks++
      pairedBaseRuns.push(...(baseRunsByTask.get(tEntry.taskId) ?? []))
      pairedTreatRuns.push(...(treatRunsByTask.get(tEntry.taskId) ?? []))
      const bo = bEntry.taskOutcome
      const to = tEntry.taskOutcome
      if (bo === 'inconclusive' || to === 'inconclusive') {
        excludedTasks++
        if (bo === 'pass' && to === 'inconclusive') {
          passToInconclusiveCount++
          nonPassFromPassTaskIds.push(tEntry.taskId)
        }
      } else if (bo === 'pass' && to === 'pass') {
        bothPass++
      } else if (bo === 'fail' && to === 'fail') {
        bothFail++
      } else if (bo === 'fail' && to === 'pass') {
        b++
        fixedTaskIds.push(tEntry.taskId)
      } else {
        c++
        regressedTaskIds.push(tEntry.taskId)
        nonPassFromPassTaskIds.push(tEntry.taskId)
      }
    }

    const unpairedBaselineTasks = baseSummary.perTask.length - pairedTasks
    const unpairedTreatmentTasks = treatSummary.perTask.length - pairedTasks
    const baselinePassCount = bothPass + c
    const strictBaselinePassCount = bothPass + c + passToInconclusiveCount
    const nonPassFromPassCount = c + passToInconclusiveCount
    const regressionRate = baselinePassCount > 0 ? c / baselinePassCount : null
    const strictRegressionRate = strictBaselinePassCount > 0 ? nonPassFromPassCount / strictBaselinePassCount : null
    const completePairs =
      pairedTasks > 0 &&
      unpairedBaselineTasks === 0 &&
      unpairedTreatmentTasks === 0 &&
      excludedTasks === 0 &&
      baseSummary.binary.error === 0 &&
      treatSummary.binary.error === 0
    const regression = {
      pairedTasks,
      excludedTasks,
      unpairedBaselineTasks,
      unpairedTreatmentTasks,
      completePairs,
      baselinePassCount,
      strictBaselinePassCount,
      regressedCount: c,
      nonPassFromPassCount,
      fixedCount: b,
      regressionRate,
      strictRegressionRate,
      regressedTaskIds,
      nonPassFromPassTaskIds,
      fixedTaskIds
    }

    const alpha = config.mcnemar?.alpha ?? 0.05
    const mcnemarStats = exactOneSidedMcNemar(b, c, { alpha })
    const mcnemar = { pairedTasks, excludedTasks, unpairedBaselineTasks, unpairedTreatmentTasks, bothPass, bothFail, ...mcnemarStats }

    const gates = []
    if (config.mcnemar) {
      const pFmt = mcnemar.pValue < 0.0001 ? mcnemar.pValue.toExponential(2) : mcnemar.pValue.toFixed(4)
      const explain = mcnemar.status === 'pass'
        ? `One-sided McNemar passed (b=${b}, c=${c}, p=${pFmt} <= ${alpha}).`
        : mcnemar.status === 'inconclusive'
          ? `One-sided McNemar underpowered (b=${b}, c=${c}, discordant=${mcnemar.discordant} < ${mcnemar.minDiscordantForAlpha} needed for alpha=${alpha}, p=${pFmt}).`
          : `One-sided McNemar failed (b=${b}, c=${c}, p=${pFmt}, alpha=${alpha}).`
      gates.push({
        id: 'mcnemar',
        type: 'mcnemar',
        required: config.mcnemar.required,
        verdict: { status: mcnemar.status, score: null, explain },
        evidence: mcnemar
      })
    }

    if (config.regression_gate) {
      gates.push(evaluateRegressionGate(regression, baseSummary, treatSummary, config.regression_gate))
    }

    for (const ng of config.noise_gates ?? []) {
      const mode = ng.mode ?? 'pooled_legacy'
      let gateResult
      if (mode === 'paired_task_delta') {
        const pairedTaskEntries = buildPairedTaskEntries(baseRunsByTask, treatRunsByTask, ng.metric)
        gateResult = evaluatePairedTaskNoiseGate(pairedTaskEntries, ng)
        gateResult.evidence = {
          ...gateResult.evidence,
          pairedTasks,
          unpairedBaselineTasks,
          unpairedTreatmentTasks
        }
      } else {
        const baseMetric = resolveMetricSeriesFromRuns(pairedBaseRuns, ng.metric)
        const treatMetric = resolveMetricSeriesFromRuns(pairedTreatRuns, ng.metric)
        gateResult = evaluateNoiseGate(baseMetric, treatMetric, ng)
        gateResult.evidence = {
          ...gateResult.evidence,
          mode: 'pooled_legacy',
          pairedTasks,
          unpairedBaselineTasks,
          unpairedTreatmentTasks
        }
      }
      if (pairedTasks === 0) {
        gateResult.verdict.explain = `No paired tasks shared between "${baselineGroup}" and "${name}" for noise gate "${ng.id}" (pairedTasks=0).`
      }
      gates.push(gateResult)
    }

    for (const rg of config.reliability_gates ?? []) {
      gates.push(evaluateReliabilityGate(treatSummary, rg, { configuredTaskCount: tasks.length, taskPassRule }))
    }

    let verdict
    if (gates.length > 0) {
      verdict = aggregateVerdict(gates)
      const errorsExplicitlyAllowed = (config.reliability_gates ?? []).some(
        rg => rg.required && rg.max_errors !== undefined && treatSummary.binary.error <= rg.max_errors
      )
      if (treatSummary.binary.error > 0 && verdict.status !== 'error' && !errorsExplicitlyAllowed) {
        verdict = {
          status: 'error',
          score: null,
          explain: `${name}: ${treatSummary.binary.error}/${treatSummary.binary.total} evaluation run(s) errored.`
        }
      }
    } else {
      const tb = treatSummary.binary
      const status = tb.error > 0 ? 'error' : tb.passAll ? 'pass' : tb.fail > 0 ? 'fail' : 'inconclusive'
      const rateText = tb.passRate === null ? 'N/A' : `${(tb.passRate * 100).toFixed(1)}%`
      verdict = {
        status,
        score: tb.passRate,
        explain: `${name}: ${tb.pass}/${tb.total} passed (${rateText}), McNemar b=${b}, c=${c}.`
      }
    }

    return { name, verdict, mcnemar, regression, gates }
  })

  let verdict
  if (comparisons.length === 0) {
    // Pure A/A single-group summary; never silently drop configured comparison gates
    const aaGates = (config.reliability_gates ?? []).map(rg => evaluateReliabilityGate(baseSummary, rg, { configuredTaskCount: tasks.length, taskPassRule }))
    if (config.mcnemar) {
      aaGates.push({
        id: 'mcnemar',
        type: 'mcnemar',
        required: config.mcnemar.required,
        verdict: {
          status: 'inconclusive',
          score: null,
          explain: `Cannot evaluate McNemar test with only 1 group ("${baselineGroup}"); provide at least 2 distinct groups.`
        },
        evidence: { pairedTasks: 0, groupCount: 1 }
      })
    }
    if (config.regression_gate) {
      aaGates.push({
        id: 'regression_gate',
        type: 'regression_gate',
        required: config.regression_gate.required,
        verdict: {
          status: 'inconclusive',
          score: null,
          explain: `Cannot evaluate regression gate with only 1 group ("${baselineGroup}"); provide at least 2 distinct groups.`
        },
        evidence: { pairedTasks: 0, groupCount: 1 }
      })
    }
    for (const ng of config.noise_gates ?? []) {
      aaGates.push({
        id: ng.id,
        type: 'noise_gate',
        required: ng.required,
        verdict: {
          status: 'inconclusive',
          score: null,
          explain: `Cannot evaluate noise gate "${ng.id}" with only 1 group ("${baselineGroup}"); provide at least 2 distinct groups.`
        },
        evidence: {
          metric: ng.metric,
          mode: ng.mode ?? 'pooled_legacy',
          ...(ng.mode === 'paired_task_delta' && ng.weighting !== undefined && { weighting: ng.weighting }),
          pairedTasks: 0,
          groupCount: 1
        }
      })
    }
    if (aaGates.length > 0) {
      verdict = aggregateVerdict(aaGates)
      const errorsExplicitlyAllowed = (config.reliability_gates ?? []).some(
        rg => rg.required && rg.max_errors !== undefined && baseSummary.binary.error <= rg.max_errors
      )
      if (baseSummary.binary.error > 0 && verdict.status !== 'error' && !errorsExplicitlyAllowed) {
        verdict = {
          status: 'error',
          score: null,
          explain: `A/A group "${baselineGroup}": ${baseSummary.binary.error}/${baseSummary.binary.total} evaluation run(s) errored.`
        }
      }
    } else {
      const bb = baseSummary.binary
      const status = bb.error > 0 ? 'error' : bb.passAll ? 'pass' : bb.fail > 0 ? 'fail' : 'inconclusive'
      const rateText = bb.passRate === null ? 'N/A' : `${(bb.passRate * 100).toFixed(1)}%`
      verdict = {
        status,
        score: bb.passRate,
        explain: `A/A group "${baselineGroup}": ${bb.pass}/${bb.total} passed (${rateText})${bb.flaky ? ' (flaky)' : ''}.`
      }
    }
  } else {
    const cmpStatuses = comparisons.map(c => c.verdict.status)
    if (cmpStatuses.includes('error')) {
      verdict = { status: 'error', score: null, explain: 'One or more aggregate comparisons errored.' }
    } else if (cmpStatuses.includes('pass')) {
      const passing = comparisons.filter(c => c.verdict.status === 'pass').map(c => c.name)
      verdict = {
        status: 'pass',
        score: null,
        explain: `${passing.length}/${comparisons.length} treatment group(s) passed aggregate ${hasAnyGates ? 'gates' : 'checks'} (${passing.join(', ')}).`
      }
    } else if (cmpStatuses.includes('inconclusive')) {
      verdict = {
        status: 'inconclusive',
        score: null,
        explain: `0/${comparisons.length} treatment group(s) passed; at least one was inconclusive.`
      }
    } else {
      verdict = {
        status: 'fail',
        score: null,
        explain: `0/${comparisons.length} treatment group(s) passed aggregate ${hasAnyGates ? 'gates' : 'checks'}.`
      }
    }
  }

  const allSingleEvaluators = tasks.flatMap(t => t.arms.flatMap(a => a.evaluators ?? []))
  const allPairwiseEvaluators = tasks.flatMap(t => (t.comparisons ?? []).flatMap(c => c.pairwise ?? []))
  const judgeResources = extractJudgeResources(allSingleEvaluators, allPairwiseEvaluators)

  let cost = null
  if (config.pricing || config.untracked_sources !== undefined) {
    const untrackedSources = [...(config.untracked_sources ?? [])]
    const groupCosts = {}
    let allGroupsComplete = true
    let totalEstimated = 0

    for (const group of allGroups) {
      const runsMap = groupTaskRuns.get(group)
      const flatRuns = runsMap ? [...runsMap.values()].flat() : []
      let groupUsd = 0
      let groupComplete = true
      let anyKnown = false

      for (const r of flatRuns) {
        // Never fall back to root-only cost when multi-agent tree accounting is incomplete.
        if (r.resources?.subagents?.accountingComplete === false) {
          groupComplete = false
          continue
        }
        const usage = r.resources?.tree?.usage ?? r.resources?.usage ?? null
        const model = r.resultModel ?? r.provenance?.resultModel ?? null
        if (!config.pricing) {
          groupComplete = false
          continue
        }
        const c = computeUsageCostUsd(usage, model, config.pricing)
        if (!c.known || c.usd === null) {
          groupComplete = false
        } else {
          anyKnown = true
          groupUsd += c.usd
          if (!c.complete) groupComplete = false
        }
      }

      if (!groupComplete) allGroupsComplete = false
      if (anyKnown) totalEstimated += groupUsd

      groupCosts[group] = {
        coverage: !config.pricing ? 'untracked' : (groupComplete && anyKnown ? 'estimated' : 'untracked'),
        runs: flatRuns.length,
        estimatedUsd: groupComplete && (anyKnown || flatRuns.length === 0) ? Number(groupUsd.toFixed(8)) : null,
        observedFloorUsd: Number(groupUsd.toFixed(8)),
        complete: groupComplete
      }
      if ((!groupComplete || (!anyKnown && flatRuns.length > 0)) && !untrackedSources.includes(`group:${group}`)) {
        untrackedSources.push(`group:${group}`)
      }
    }

    let judgeBucket = {
      coverage: 'none',
      judgeCalls: 0,
      measuredUsd: 0,
      estimatedUsd: 0,
      observedFloorUsd: 0,
      complete: true
    }
    if (judgeResources) {
      if (judgeResources.measuredUsd !== null) {
        totalEstimated += judgeResources.measuredUsd
        judgeBucket = {
          coverage: 'measured',
          judgeCalls: judgeResources.judgeCalls,
          measuredUsd: judgeResources.measuredUsd,
          estimatedUsd: judgeResources.measuredUsd,
          observedFloorUsd: judgeResources.measuredUsd,
          complete: true
        }
      } else {
        let jSum = 0
        let jComplete = judgeResources.entries.length > 0
        let jAnyKnown = false
        for (const entry of judgeResources.entries) {
          if (typeof entry.costUsd === 'number' && Number.isFinite(entry.costUsd)) {
            jAnyKnown = true
            jSum += entry.costUsd
            continue
          }
          if (!config.pricing) {
            jComplete = false
            continue
          }
          const jc = computeUsageCostUsd(entry.usage, entry.model, config.pricing)
          if (!jc.known || jc.usd === null) {
            jComplete = false
          } else {
            jAnyKnown = true
            jSum += jc.usd
            if (!jc.complete) jComplete = false
          }
        }
        if (!jComplete) allGroupsComplete = false
        if (jAnyKnown) totalEstimated += jSum
        if ((!jComplete || !jAnyKnown) && !untrackedSources.includes('evaluator_judge')) {
          untrackedSources.push('evaluator_judge')
        }
        judgeBucket = {
          coverage: jComplete && jAnyKnown ? 'estimated' : 'untracked',
          judgeCalls: judgeResources.judgeCalls,
          measuredUsd: null,
          estimatedUsd: jComplete && jAnyKnown ? Number(jSum.toFixed(8)) : null,
          observedFloorUsd: Number(jSum.toFixed(8)),
          complete: jComplete
        }
      }
    }

    const accountingComplete = allGroupsComplete && untrackedSources.length === 0
    cost = {
      accountingComplete,
      untrackedSources,
      totalEstimatedUsd: accountingComplete ? Number(totalEstimated.toFixed(8)) : null,
      observedFloorUsd: Number(totalEstimated.toFixed(8)),
      groups: groupCosts,
      judge: judgeBucket
    }
  }

  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/eval',
    action: 'aggregate',
    ...projectFields,
    baseline: baselineGroup,
    taskCount: tasks.length,
    taskPassRule,
    verdict,
    groups,
    comparisons,
    ...(judgeResources && { judgeResources }),
    ...(cost && { cost }),
    provenance: {
      configHash: loadedConfig?.configHash ?? null,
      configPath: loadedConfig?.configPath ?? null,
      durationMs: Date.now() - startedAll
    }
  }
}
