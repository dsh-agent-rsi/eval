import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { aggregateVerdict } from './evaluators.mjs'
import { evaluateNoiseGate, exactOneSidedMcNemar, summarizeBinary, summarizeNumeric } from './stats.mjs'

export const TASK_PASS_RULES = Object.freeze(['all', 'majority', 'any'])
export const NOISE_ESTIMATORS = Object.freeze(['mad', 'sd', 'se'])
export const NOISE_DIRECTIONS = Object.freeze(['higher', 'lower'])

const TOP_KEYS = new Set(['version', 'baseline', 'task_pass_rule', 'mcnemar', 'noise_gates', 'reliability_gates'])
const MCNEMAR_KEYS = new Set(['alpha', 'required'])
const NOISE_KEYS = new Set(['id', 'metric', 'direction', 'multiplier', 'estimator', 'min_delta', 'min_repeats', 'required'])
const RELIABILITY_KEYS = new Set(['id', 'min_pass_rate', 'min_wilson_low', 'require_no_flaky', 'min_repeats', 'required'])
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const RESOURCE_KEYS = ['steps', 'modelCalls', 'toolCalls', 'toolErrors', 'durationMs']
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
      return { id, metric, direction: entry.direction, multiplier, estimator, min_delta: minDelta, min_repeats: minRepeats, required }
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
      let ruleCount = 0
      for (const field of ['min_pass_rate', 'min_wilson_low']) {
        if (entry[field] !== undefined) {
          if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field]) || entry[field] < 0 || entry[field] > 1)
            throw new Error(`Invalid ${ctx}.${field}: expected number between 0 and 1`)
          out[field] = entry[field]
          ruleCount++
        }
      }
      if (entry.require_no_flaky !== undefined) {
        if (typeof entry.require_no_flaky !== 'boolean')
          throw new Error(`Invalid ${ctx}.require_no_flaky: expected boolean`)
        out.require_no_flaky = entry.require_no_flaky
        ruleCount++
      }
      if (ruleCount === 0)
        throw new Error(`Invalid ${ctx}: specify at least one of min_pass_rate, min_wilson_low, or require_no_flaky`)
      const minRepeats = entry.min_repeats ?? 1
      if (!Number.isSafeInteger(minRepeats) || minRepeats < 1)
        throw new Error(`Invalid ${ctx}.min_repeats: expected integer >= 1`)
      const required = entry.required ?? false
      if (typeof required !== 'boolean')
        throw new Error(`Invalid ${ctx}.required: expected boolean`)
      return { ...out, min_repeats: minRepeats, required }
    })
  }

  return {
    version: 1,
    ...(baseline !== null && { baseline }),
    task_pass_rule: taskPassRule,
    ...(mcnemar && { mcnemar }),
    ...(noiseGates.length > 0 && { noise_gates: noiseGates }),
    ...(reliabilityGates.length > 0 && { reliability_gates: reliabilityGates })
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
  // majority
  if (binary.pass > binary.total / 2) return 'pass'
  if (binary.fail + binary.error >= binary.total / 2 && binary.pass <= binary.total / 2) return 'fail'
  return 'inconclusive'
}

function collectScoreSeries(runs) {
  const verdictScores = runs.map(r => r.verdict?.score)
  const scores = { 'verdict.score': summarizeNumeric(verdictScores) }
  const evalIds = new Set()
  for (const r of runs) {
    for (const ev of r.evaluators ?? []) {
      if (ev?.id) evalIds.add(ev.id)
    }
  }
  for (const id of [...evalIds].sort()) {
    scores[`evaluator:${id}.score`] = summarizeNumeric(
      runs.map(r => r.evaluators?.find(e => e.id === id)?.verdict?.score)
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
  return resources
}

function resolveMetricSeries(groupSummary, metric) {
  if (metric === 'passRate') {
    return summarizeNumeric(groupSummary.perTask.map(t => t.binary.passRate))
  }
  if (Object.hasOwn(groupSummary.scores, metric)) {
    return groupSummary.scores[metric]
  }
  if (metric.startsWith('resources.')) {
    const key = metric.slice('resources.'.length)
    if (Object.hasOwn(groupSummary.resources, key)) return groupSummary.resources[key]
  }
  return summarizeNumeric([])
}

function evaluateReliabilityGate(groupSummary, gate) {
  const b = groupSummary.binary
  if (b.decisive < gate.min_repeats) {
    return {
      id: gate.id,
      type: 'reliability_gate',
      required: gate.required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Insufficient decisive repeats for "${gate.id}" (${b.decisive} < min_repeats ${gate.min_repeats}).`
      },
      evidence: { decisive: b.decisive, minRepeats: gate.min_repeats, passRate: b.passRate, wilson95: b.wilson95, flaky: b.flaky }
    }
  }
  const reasons = []
  if (gate.min_pass_rate !== undefined && b.passRate < gate.min_pass_rate) {
    reasons.push(`passRate ${b.passRate.toFixed(3)} < ${gate.min_pass_rate}`)
  }
  if (gate.min_wilson_low !== undefined && (b.wilson95?.low ?? 0) < gate.min_wilson_low) {
    reasons.push(`wilson95.low ${(b.wilson95?.low ?? 0).toFixed(3)} < ${gate.min_wilson_low}`)
  }
  if (gate.require_no_flaky === true && b.flaky) {
    reasons.push(`flaky (${b.pass}/${b.total} passed)`)
  }
  const passed = reasons.length === 0
  return {
    id: gate.id,
    type: 'reliability_gate',
    required: gate.required,
    verdict: {
      status: passed ? 'pass' : 'fail',
      score: b.passRate,
      explain: passed
        ? `Reliability satisfied (${b.pass}/${b.total} passed, wilson95.low=${(b.wilson95?.low ?? 0).toFixed(3)}).`
        : `Reliability failed: ${reasons.join('; ')}.`
    },
    evidence: {
      total: b.total,
      pass: b.pass,
      fail: b.fail,
      decisive: b.decisive,
      passRate: b.passRate,
      wilson95: b.wilson95,
      flaky: b.flaky
    }
  }
}

function normalizeInputTasks(input) {
  let explicitBaseline = null
  let taskEntries

  if (Array.isArray(input)) {
    taskEntries = input
  } else if (isPlainObject(input)) {
    if (Array.isArray(input.tasks)) {
      if (typeof input.baseline === 'string' && input.baseline.trim()) explicitBaseline = input.baseline
      taskEntries = input.tasks
    } else if (Array.isArray(input.runs)) {
      if (typeof input.baseline === 'string' && input.baseline.trim()) explicitBaseline = input.baseline
      // Group flat evaluate runs by task -> group
      const byTask = new Map()
      for (let i = 0; i < input.runs.length; i++) {
        const r = input.runs[i]
        if (!isPlainObject(r)) throw new Error(`Invalid runs[${i}]: expected object`)
        const taskId = r.task ?? 'default'
        if (!byTask.has(taskId)) byTask.set(taskId, [])
        const group = typeof r.group === 'string' && r.group ? r.group : (typeof r.name === 'string' && r.name ? r.name : 'default')
        byTask.get(taskId).push({ ...r, group })
      }
      return {
        explicitBaseline,
        tasks: [...byTask.entries()].map(([taskId, arms]) => ({ taskId, baselineHint: null, arms }))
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
  const tasks = taskEntries.map((entry, idx) => {
    if (!isPlainObject(entry) || !Array.isArray(entry.arms) || entry.arms.length === 0)
      throw new Error(`Invalid task entry at index ${idx}: expected object with non-empty arms array`)
    const taskId = entry.taskId ?? entry.task ?? `task-${idx + 1}`
    if (seenTaskIds.has(taskId)) throw new Error(`Duplicate taskId "${taskId}" in aggregate input`)
    seenTaskIds.add(taskId)
    let baselineHint = null
    if (entry.baseline) {
      const bArm = entry.arms.find(a => a.name === entry.baseline)
      baselineHint = bArm?.group ?? entry.baseline
    }
    return { taskId, baselineHint, arms: entry.arms }
  })

  return { explicitBaseline, tasks }
}

export function aggregateResults(input, loadedConfig = null) {
  const startedAll = Date.now()
  const config = loadedConfig?.config ?? validateAggregateConfig({ version: 1 })
  const taskPassRule = config.task_pass_rule
  const { explicitBaseline, tasks } = normalizeInputTasks(input)

  const allGroupsSet = new Set()
  const perTaskGroups = tasks.map(t => {
    const map = new Map()
    for (const arm of t.arms) {
      const group = typeof arm.group === 'string' && arm.group ? arm.group : arm.name
      if (typeof group !== 'string' || !group)
        throw new Error(`Arm missing name/group in task "${t.taskId}"`)
      allGroupsSet.add(group)
      if (!map.has(group)) map.set(group, [])
      map.get(group).push(arm)
    }
    return { taskId: t.taskId, baselineHint: t.baselineHint, map }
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
  for (const group of allGroups) {
    const allRuns = []
    const perTask = []
    for (const t of perTaskGroups) {
      const runs = t.map.get(group)
      if (!runs) continue
      allRuns.push(...runs)
      const binary = summarizeBinary(runs.map(r => r.verdict?.status ?? 'inconclusive'))
      perTask.push({
        taskId: t.taskId,
        repeatCount: runs.length,
        binary,
        taskOutcome: resolveTaskOutcome(binary, taskPassRule),
        scores: collectScoreSeries(runs),
        resources: collectResourceSeries(runs)
      })
    }
    groups[group] = {
      name: group,
      taskCount: perTask.length,
      repeatCount: allRuns.length,
      binary: summarizeBinary(allRuns.map(r => r.verdict?.status ?? 'inconclusive')),
      taskBinary: summarizeBinary(perTask.map(t => t.taskOutcome)),
      scores: collectScoreSeries(allRuns),
      resources: collectResourceSeries(allRuns),
      perTask
    }
  }

  const treatmentGroups = allGroups.filter(g => g !== baselineGroup)
  const baseSummary = groups[baselineGroup]
  const baseByTask = new Map(baseSummary.perTask.map(t => [t.taskId, t]))

  const hasAnyGates = Boolean(config.mcnemar || config.noise_gates?.length || config.reliability_gates?.length)
  const comparisons = treatmentGroups.map(name => {
    const treatSummary = groups[name]
    let bothPass = 0
    let bothFail = 0
    let b = 0
    let c = 0
    let excludedTasks = 0
    let pairedTasks = 0
    for (const tEntry of treatSummary.perTask) {
      const bEntry = baseByTask.get(tEntry.taskId)
      if (!bEntry) continue
      pairedTasks++
      const bo = bEntry.taskOutcome
      const to = tEntry.taskOutcome
      if (bo === 'inconclusive' || to === 'inconclusive') {
        excludedTasks++
      } else if (bo === 'pass' && to === 'pass') {
        bothPass++
      } else if (bo === 'fail' && to === 'fail') {
        bothFail++
      } else if (bo === 'fail' && to === 'pass') {
        b++
      } else {
        c++
      }
    }

    const alpha = config.mcnemar?.alpha ?? 0.05
    const mcnemarStats = exactOneSidedMcNemar(b, c, { alpha })
    const mcnemar = { pairedTasks, excludedTasks, bothPass, bothFail, ...mcnemarStats }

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

    for (const ng of config.noise_gates ?? []) {
      const baseMetric = resolveMetricSeries(baseSummary, ng.metric)
      const treatMetric = resolveMetricSeries(treatSummary, ng.metric)
      gates.push(evaluateNoiseGate(baseMetric, treatMetric, ng))
    }

    for (const rg of config.reliability_gates ?? []) {
      gates.push(evaluateReliabilityGate(treatSummary, rg))
    }

    let verdict
    if (gates.length > 0) {
      verdict = aggregateVerdict(gates)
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

    return { name, verdict, mcnemar, gates }
  })

  let verdict
  if (comparisons.length === 0) {
    // Pure A/A single-group summary
    const aaGates = (config.reliability_gates ?? []).map(rg => evaluateReliabilityGate(baseSummary, rg))
    if (aaGates.length > 0) {
      verdict = aggregateVerdict(aaGates)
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

  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/eval',
    action: 'aggregate',
    baseline: baselineGroup,
    taskCount: tasks.length,
    taskPassRule,
    verdict,
    groups,
    comparisons,
    provenance: {
      configHash: loadedConfig?.configHash ?? null,
      configPath: loadedConfig?.configPath ?? null,
      durationMs: Date.now() - startedAll
    }
  }
}
