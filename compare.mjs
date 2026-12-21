import { resolveWorkspaceDiff } from './diff.mjs'
import { evaluateRun, runExternalEvaluator } from './evaluators.mjs'

const RESOURCE_FIELDS = ['steps', 'modelCalls', 'toolCalls', 'toolErrors', 'durationMs']
const USAGE_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']

function numericDelta(baseVal, varVal) {
  return Number.isFinite(baseVal) && Number.isFinite(varVal) ? varVal - baseVal : null
}

function normalizeArm(rawArm, index) {
  if (!rawArm || typeof rawArm !== 'object' || Array.isArray(rawArm))
    throw new Error(`Invalid arms[${index}]: expected object`)
  const name = typeof rawArm.name === 'string' && rawArm.name ? rawArm.name : `arm-${index}`
  if (rawArm.result && typeof rawArm.result === 'object' && !Array.isArray(rawArm.result)) {
    const result = {
      ...rawArm.result,
      ...(rawArm.workspaceDiff && !rawArm.result.workspaceDiff && { workspaceDiff: rawArm.workspaceDiff })
    }
    return { name, result }
  }
  return { name, result: rawArm }
}

function computeGateChange(baseStatus, treatStatus) {
  if (['error', 'inconclusive'].includes(baseStatus) || ['error', 'inconclusive'].includes(treatStatus))
    return 'error_or_inconclusive'
  if (baseStatus === 'pass' && treatStatus === 'pass') return 'maintained_pass'
  if (baseStatus === 'fail' && treatStatus === 'pass') return 'improved_to_pass'
  if (baseStatus === 'pass' && treatStatus === 'fail') return 'regressed_from_pass'
  return 'still_failing'
}

function statusRank(status) {
  if (status === 'pass') return 1
  if (status === 'fail') return 0
  return null
}

function computePareto(baseEval, treatEval, pairwiseResults = []) {
  const betterOn = []
  const worseOn = []
  const equalOn = []
  const incomparableOn = []

  const compareDim = (dim, bVal, tVal) => {
    if (bVal === null || tVal === null) {
      incomparableOn.push(dim)
    } else if (tVal > bVal) {
      betterOn.push(dim)
    } else if (tVal < bVal) {
      worseOn.push(dim)
    } else {
      equalOn.push(dim)
    }
  }

  compareDim('verdict.status', statusRank(baseEval.verdict.status), statusRank(treatEval.verdict.status))

  for (const tRes of treatEval.evaluators) {
    const bRes = baseEval.evaluators.find(e => e.id === tRes.id)
    if (!bRes) continue
    compareDim(`evaluator:${tRes.id}.status`, statusRank(bRes.verdict.status), statusRank(tRes.verdict.status))
    const bScore = bRes.verdict.score
    const tScore = tRes.verdict.score
    if (typeof bScore === 'number' && Number.isFinite(bScore) && typeof tScore === 'number' && Number.isFinite(tScore)) {
      compareDim(`evaluator:${tRes.id}.score`, bScore, tScore)
    }
  }

  for (const p of pairwiseResults) {
    const dim = `pairwise:${p.id}`
    if (['error', 'inconclusive', 'skipped'].includes(p.verdict.status) || !p.winner) {
      incomparableOn.push(dim)
    } else if (p.winner === 'treatment') {
      betterOn.push(dim)
    } else if (p.winner === 'baseline') {
      worseOn.push(dim)
    } else {
      equalOn.push(dim)
    }
  }

  let relation
  if (betterOn.length > 0 && worseOn.length > 0) relation = 'tradeoff'
  else if (betterOn.length > 0 && worseOn.length === 0) relation = 'dominates'
  else if (worseOn.length > 0 && betterOn.length === 0) relation = 'dominated'
  else if (incomparableOn.length > 0) relation = 'incomparable'
  else relation = 'equal'

  return { relation, betterOn, worseOn, equalOn, incomparableOn }
}

function toBlindCandidate(rec) {
  const { name: _name, variant: _variant, ...sanitizedResult } = rec.result ?? {}
  return {
    result: sanitizedResult,
    workspaceDiff: rec.workspaceDiff ?? null,
    evaluation: rec.evaluation
  }
}

function mapRawWinner(rawWinner, slotA, slotB) {
  if (rawWinner === 'A') return slotA
  if (rawWinner === 'B') return slotB
  return 'tie'
}

function runPairwiseCheck(specItem, baseline, treatment, loadedSpec) {
  const started = Date.now()
  const basePayload = {
    schemaVersion: 1,
    scope: 'pairwise',
    task: loadedSpec.spec.task ?? null,
    specDir: loadedSpec.specDir,
    evaluator: { id: specItem.id, config: specItem.config }
  }

  const forward = runExternalEvaluator(specItem, {
    ...basePayload,
    candidateA: toBlindCandidate(baseline),
    candidateB: toBlindCandidate(treatment)
  }, { specDir: loadedSpec.specDir })

  if (forward.verdict.status === 'error') {
    return {
      id: specItem.id,
      type: specItem.type,
      scope: 'pairwise',
      required: specItem.required,
      durationMs: Date.now() - started,
      verdict: forward.verdict,
      evidence: forward.evidence
    }
  }

  const forwardMapped = mapRawWinner(forward.winner ?? 'tie', 'baseline', 'treatment')

  if (!specItem.swap_order) {
    return {
      id: specItem.id,
      type: specItem.type,
      scope: 'pairwise',
      required: specItem.required,
      durationMs: Date.now() - started,
      verdict: forward.verdict,
      winner: forwardMapped,
      evidence: {
        ...forward.evidence,
        ...(forward.winner !== undefined && { rawWinner: forward.winner })
      }
    }
  }

  const reversed = runExternalEvaluator(specItem, {
    ...basePayload,
    candidateA: toBlindCandidate(treatment),
    candidateB: toBlindCandidate(baseline)
  }, { specDir: loadedSpec.specDir })

  if (reversed.verdict.status === 'error') {
    return {
      id: specItem.id,
      type: specItem.type,
      scope: 'pairwise',
      required: specItem.required,
      durationMs: Date.now() - started,
      verdict: reversed.verdict,
      evidence: { forward, reversed }
    }
  }

  const reversedMapped = mapRawWinner(reversed.winner ?? 'tie', 'treatment', 'baseline')
  const consistent = forwardMapped === reversedMapped

  return {
    id: specItem.id,
    type: specItem.type,
    scope: 'pairwise',
    required: specItem.required,
    durationMs: Date.now() - started,
    winner: consistent ? forwardMapped : 'tie',
    verdict: consistent
      ? {
          status: forward.verdict.status,
          score: forward.verdict.score,
          explain: `${forward.verdict.explain} (swap-order consistent: ${forwardMapped})`
        }
      : {
          status: 'inconclusive',
          score: null,
          explain: `Position-bias disagreement: forward picked "${forwardMapped}", swapped picked "${reversedMapped}".`
        },
    evidence: {
      forward: { ...forward, mappedWinner: forwardMapped },
      reversed: { ...reversed, mappedWinner: reversedMapped },
      consistent
    }
  }
}

export function compareArms(comparisonInput, loadedSpec) {
  if (!comparisonInput || typeof comparisonInput !== 'object' || !Array.isArray(comparisonInput.arms) || comparisonInput.arms.length < 2) {
    throw new Error('Comparison input must include an arms array with at least 2 arms')
  }

  const startedAll = Date.now()
  const normalized = comparisonInput.arms.map(normalizeArm)
  const seenNames = new Set()
  for (const arm of normalized) {
    if (seenNames.has(arm.name)) throw new Error(`Duplicate arm name: ${arm.name}`)
    seenNames.add(arm.name)
  }
  const requestedBaseline = comparisonInput.comparison?.baseline
  const baselineEntry = requestedBaseline
    ? normalized.find(a => a.name === requestedBaseline) ?? normalized[0]
    : normalized[0]
  const treatmentEntries = normalized.filter(a => a !== baselineEntry)

  const armRecords = normalized.map(entry => {
    let workspaceDiff = null
    try {
      workspaceDiff = resolveWorkspaceDiff(entry.result)
    } catch {
      workspaceDiff = null
    }
    return {
      name: entry.name,
      result: entry.result,
      workspaceDiff,
      evaluation: evaluateRun(entry.result, loadedSpec)
    }
  })

  const baseRec = armRecords.find(r => r.name === baselineEntry.name && r.result === baselineEntry.result)
  const treatmentRecords = armRecords.filter(r => r !== baseRec)
  const pairwiseEvaluators = loadedSpec.spec.evaluators.filter(e => e.type === 'external' && e.scope === 'pairwise')
  const hasSingleEvaluators = loadedSpec.spec.evaluators.some(e => !(e.type === 'external' && e.scope === 'pairwise'))

  const comparisons = treatmentEntries.map(entry => {
    const treatRec = armRecords.find(r => r.name === entry.name && r.result === entry.result)
    const evaluatorDeltas = treatRec.evaluation.evaluators.map(tRes => {
      const bRes = baseRec.evaluation.evaluators.find(e => e.id === tRes.id)
      const bScore = bRes?.verdict.score ?? null
      const tScore = tRes.verdict.score ?? null
      return {
        id: tRes.id,
        required: tRes.required,
        baselineStatus: bRes?.verdict.status ?? null,
        treatmentStatus: tRes.verdict.status,
        baselineScore: bScore,
        treatmentScore: tScore,
        scoreDelta: numericDelta(bScore, tScore)
      }
    })

    const resourceDeltas = {}
    for (const field of RESOURCE_FIELDS) {
      resourceDeltas[field] = numericDelta(baseRec.result?.[field], treatRec.result?.[field])
    }
    const usageDelta = {}
    for (const field of USAGE_FIELDS) {
      usageDelta[field] = numericDelta(baseRec.result?.usage?.[field], treatRec.result?.usage?.[field])
    }
    resourceDeltas.usage = usageDelta

    const pairwise = pairwiseEvaluators.map(item => runPairwiseCheck(item, baseRec, treatRec, loadedSpec))

    return {
      name: treatRec.name,
      gateChange: computeGateChange(baseRec.evaluation.verdict.status, treatRec.evaluation.verdict.status),
      evaluatorDeltas,
      resourceDeltas,
      pareto: computePareto(baseRec.evaluation, treatRec.evaluation, pairwise),
      ...(pairwise.length > 0 && { pairwise })
    }
  })

  const allArmStatuses = armRecords.map(r => r.evaluation.verdict.status)
  const treatmentStatuses = treatmentRecords.map(r => r.evaluation.verdict.status)
  const pairwiseStatuses = comparisons.flatMap(c => (c.pairwise ?? []).map(p => p.verdict.status))

  let verdictStatus
  let explain
  if (allArmStatuses.includes('error') || pairwiseStatuses.includes('error')) {
    verdictStatus = 'error'
    explain = 'One or more arms or pairwise checks errored.'
  } else if (!hasSingleEvaluators) {
    if (pairwiseStatuses.includes('pass')) {
      verdictStatus = 'pass'
      explain = `Completed pairwise comparison across ${treatmentRecords.length} treatment arm(s).`
    } else if (pairwiseStatuses.includes('inconclusive')) {
      verdictStatus = 'inconclusive'
      explain = `Pairwise comparison inconclusive across ${treatmentRecords.length} treatment arm(s).`
    } else {
      verdictStatus = 'fail'
      explain = `Pairwise comparison did not pass across ${treatmentRecords.length} treatment arm(s).`
    }
  } else if (treatmentStatuses.includes('pass')) {
    verdictStatus = 'pass'
    const passing = treatmentRecords
      .filter(r => r.evaluation.verdict.status === 'pass')
      .map(r => r.name)
    explain = `${passing.length} treatment arm(s) passed (${passing.join(', ')}); baseline "${baseRec.name}" was ${baseRec.evaluation.verdict.status}.`
  } else if (treatmentStatuses.includes('inconclusive')) {
    verdictStatus = 'inconclusive'
    explain = `No treatment arm passed; at least one treatment arm was inconclusive (baseline "${baseRec.name}" was ${baseRec.evaluation.verdict.status}).`
  } else {
    verdictStatus = 'fail'
    explain = `No treatment arm passed (baseline "${baseRec.name}" was ${baseRec.evaluation.verdict.status}).`
  }

  return {
    schemaVersion: 1,
    action: 'compare',
    task: loadedSpec.spec.task ?? null,
    baseline: baseRec.name,
    verdict: { status: verdictStatus, score: null, explain },
    arms: armRecords.map(r => ({
      name: r.name,
      verdict: r.evaluation.verdict,
      evaluators: r.evaluation.evaluators,
      resultStatus: r.result?.status ?? null,
      resultId: r.result?.id ?? null
    })),
    comparisons,
    provenance: {
      specHash: loadedSpec.specHash,
      specPath: loadedSpec.specPath,
      parent: comparisonInput.parent ?? null,
      armCount: armRecords.length,
      durationMs: Date.now() - startedAll
    }
  }
}
