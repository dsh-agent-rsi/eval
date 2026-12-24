import { extractJudgeResources } from './cost.mjs'
import { resolveWorkspaceDiff } from './diff.mjs'
import { aggregateVerdict, evaluateRun, extractResources, getByPath, runExternalEvaluator, validateOptionalProject } from './evaluators.mjs'

const RESOURCE_FIELDS = ['steps', 'modelCalls', 'toolCalls', 'toolErrors', 'durationMs']
const USAGE_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']

function numericDelta(baseVal, varVal) {
  return Number.isFinite(baseVal) && Number.isFinite(varVal) ? varVal - baseVal : null
}

function normalizeArm(rawArm, index) {
  if (!rawArm || typeof rawArm !== 'object' || Array.isArray(rawArm))
    throw new Error(`Invalid arms[${index}]: expected object`)
  const name = typeof rawArm.name === 'string' && rawArm.name ? rawArm.name : `arm-${index}`
  const rawResult = rawArm.result && typeof rawArm.result === 'object' && !Array.isArray(rawArm.result)
    ? {
        ...rawArm.result,
        ...(rawArm.workspaceDiff && !rawArm.result.workspaceDiff && { workspaceDiff: rawArm.workspaceDiff })
      }
    : rawArm
  const rawGroup = rawArm.group ?? rawResult.group
  const group = typeof rawGroup === 'string' && rawGroup.trim() ? rawGroup : undefined
  const rawRepeat = rawArm.repeat ?? rawResult.repeat
  const repeat = Number.isSafeInteger(rawRepeat) && rawRepeat >= 1 ? rawRepeat : undefined
  return { name, ...(group && { group }), ...(repeat !== undefined && { repeat }), result: rawResult }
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
    const bFinite = typeof bScore === 'number' && Number.isFinite(bScore)
    const tFinite = typeof tScore === 'number' && Number.isFinite(tScore)
    if (bFinite && tFinite) {
      compareDim(`evaluator:${tRes.id}.score`, bScore, tScore)
    } else if (bFinite || tFinite) {
      incomparableOn.push(`evaluator:${tRes.id}.score`)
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

  let observedRelation
  if (betterOn.length > 0 && worseOn.length > 0) observedRelation = 'tradeoff'
  else if (betterOn.length > 0 && worseOn.length === 0) observedRelation = 'dominates'
  else if (worseOn.length > 0 && betterOn.length === 0) observedRelation = 'dominated'
  else if (equalOn.length > 0) observedRelation = 'equal'
  else observedRelation = 'incomparable'

  let relation
  if (betterOn.length > 0 && worseOn.length > 0) relation = 'tradeoff'
  else if (incomparableOn.length > 0) relation = 'incomparable'
  else relation = observedRelation

  return { relation, observedRelation, betterOn, worseOn, equalOn, incomparableOn }
}

function sanitizeDiffForBlind(diff) {
  if (!diff) return null
  return {
    hasChanges: diff.hasChanges,
    changedFiles: diff.changedFiles,
    addedFiles: diff.addedFiles,
    deletedFiles: diff.deletedFiles,
    stat: diff.stat ?? '',
    patch: diff.patch ?? '',
    patchTruncated: Boolean(diff.patchTruncated)
  }
}

function toBlindCandidate(rec, { exposeFields = [], exposeEvaluatorExplain = false } = {}) {
  const candidate = {
    finalText: typeof rec.result?.finalText === 'string' ? rec.result.finalText : '',
    status: rec.result?.status ?? null,
    workspaceDiff: sanitizeDiffForBlind(rec.workspaceDiff),
    evaluators: rec.evaluation.evaluators.map(e => ({
      id: e.id,
      type: e.type,
      required: e.required,
      verdict: exposeEvaluatorExplain
        ? e.verdict
        : { status: e.verdict.status, score: e.verdict.score }
    }))
  }
  if (exposeFields.length > 0) {
    const extra = {}
    for (const field of exposeFields) {
      const { found, value } = getByPath(rec.result, field)
      extra[field] = found ? value : null
    }
    candidate.extra = extra
  }
  return candidate
}

function mapRawWinner(rawWinner, slotA, slotB) {
  if (rawWinner === 'A') return slotA
  if (rawWinner === 'B') return slotB
  return 'tie'
}

function runPairwiseCheck(specItem, baseline, treatment, loadedSpec) {
  const started = Date.now()
  if (specItem.run_if_status) {
    const baselineStatus = baseline.result?.status ?? null
    const treatmentStatus = treatment.result?.status ?? null
    const baseOk = baselineStatus !== null && specItem.run_if_status.includes(baselineStatus)
    const treatOk = treatmentStatus !== null && specItem.run_if_status.includes(treatmentStatus)
    if (!baseOk || !treatOk) {
      return {
        id: specItem.id,
        type: specItem.type,
        scope: 'pairwise',
        required: specItem.required,
        durationMs: Date.now() - started,
        verdict: {
          status: 'skipped',
          score: null,
          explain: `Skipped because baseline status ${JSON.stringify(baselineStatus)} or treatment status ${JSON.stringify(treatmentStatus)} is not in [${specItem.run_if_status.join(', ')}].`
        },
        evidence: { baselineStatus, treatmentStatus, runIfStatus: specItem.run_if_status }
      }
    }
  }
  const blindOpts = {
    exposeFields: specItem.expose_fields ?? [],
    exposeEvaluatorExplain: Boolean(specItem.expose_evaluator_explain)
  }
  const basePayload = {
    schemaVersion: 1,
    scope: 'pairwise',
    task: loadedSpec.spec.task ?? null,
    specDir: loadedSpec.specDir,
    evaluator: { id: specItem.id, config: specItem.config }
  }

  const forward = runExternalEvaluator(specItem, {
    ...basePayload,
    candidateA: toBlindCandidate(baseline, blindOpts),
    candidateB: toBlindCandidate(treatment, blindOpts)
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
    candidateA: toBlindCandidate(treatment, blindOpts),
    candidateB: toBlindCandidate(baseline, blindOpts)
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
  const forwardStatus = forward.verdict.status
  const reversedStatus = reversed.verdict.status
  const nonDecisive = ['inconclusive', 'skipped'].includes(forwardStatus) || ['inconclusive', 'skipped'].includes(reversedStatus)
  const winnerConsistent = forwardMapped === reversedMapped
  const statusConsistent = forwardStatus === reversedStatus
  const fScore = forward.verdict.score
  const rScore = reversed.verdict.score
  const bothScored = typeof fScore === 'number' && Number.isFinite(fScore) && typeof rScore === 'number' && Number.isFinite(rScore)
  const scoreDelta = bothScored ? Math.abs(fScore - rScore) : null
  const combinedScore = bothScored ? (fScore + rScore) / 2 : (fScore ?? rScore ?? null)
  const consistent = !nonDecisive && winnerConsistent && statusConsistent

  let explain
  if (consistent) {
    explain = `${forward.verdict.explain} (swap-order consistent: ${forwardStatus}, ${forwardMapped})`
  } else if (nonDecisive) {
    explain = `Swap-order inconclusive: forward was "${forwardStatus}" (${forwardMapped}), swapped was "${reversedStatus}" (${reversedMapped}).`
  } else if (!winnerConsistent && !statusConsistent) {
    explain = `Swap-order disagreement: forward (${forwardStatus}, ${forwardMapped}) vs swapped (${reversedStatus}, ${reversedMapped}).`
  } else if (!winnerConsistent) {
    explain = `Position-bias disagreement: forward picked "${forwardMapped}", swapped picked "${reversedMapped}".`
  } else {
    explain = `Swap-order status disagreement: forward was "${forwardStatus}", swapped was "${reversedStatus}" (both picked "${forwardMapped}").`
  }

  return {
    id: specItem.id,
    type: specItem.type,
    scope: 'pairwise',
    required: specItem.required,
    durationMs: Date.now() - started,
    winner: consistent ? forwardMapped : 'tie',
    verdict: consistent
      ? { status: forwardStatus, score: combinedScore, explain }
      : { status: 'inconclusive', score: null, explain },
    evidence: {
      forward: { ...forward, mappedWinner: forwardMapped },
      reversed: { ...reversed, mappedWinner: reversedMapped },
      consistent,
      winnerConsistent,
      statusConsistent,
      scoreDelta
    }
  }
}

export function compareArms(comparisonInput, loadedSpec) {
  if (!comparisonInput || typeof comparisonInput !== 'object' || !Array.isArray(comparisonInput.arms) || comparisonInput.arms.length < 2) {
    throw new Error('Comparison input must include an arms array with at least 2 arms')
  }

  const startedAll = Date.now()
  const projectSet = new Set()
  const topProject = validateOptionalProject(comparisonInput.project, 'comparison.project')
  if (topProject !== null) projectSet.add(topProject)
  let untaggedArmCount = 0
  comparisonInput.arms.forEach((rawArm, idx) => {
    let armEff = topProject
    if (rawArm && typeof rawArm === 'object' && !Array.isArray(rawArm)) {
      const armProject = validateOptionalProject(rawArm.project, `arms[${idx}].project`)
      if (armProject !== null) {
        projectSet.add(armProject)
        armEff = armProject
      }
      if (rawArm.result && typeof rawArm.result === 'object' && !Array.isArray(rawArm.result)) {
        const resProject = validateOptionalProject(rawArm.result.project, `arms[${idx}].result.project`)
        if (resProject !== null) {
          projectSet.add(resProject)
          armEff = resProject
        }
      }
    }
    if (armEff === null) untaggedArmCount += 1
  })
  if (projectSet.size > 1) {
    throw new Error(`Conflicting project labels in compare input: ${[...projectSet].sort().join(', ')}`)
  }
  if (projectSet.size === 1 && untaggedArmCount > 0) {
    throw new Error(`Partially tagged project labels in compare input: [${[...projectSet][0]}, (untagged)]`)
  }
  const project = projectSet.size === 1 ? [...projectSet][0] : null

  const normalized = comparisonInput.arms.map(normalizeArm)
  const seenNames = new Set()
  for (const arm of normalized) {
    if (seenNames.has(arm.name)) throw new Error(`Duplicate arm name: ${arm.name}`)
    seenNames.add(arm.name)
  }
  const requestedBaseline = comparisonInput.comparison?.baseline
  let baselineEntry
  if (requestedBaseline !== undefined && requestedBaseline !== null) {
    if (typeof requestedBaseline !== 'string' || !requestedBaseline.trim())
      throw new Error('Invalid comparison.baseline: expected non-empty arm name')
    baselineEntry = normalized.find(a => a.name === requestedBaseline)
    if (!baselineEntry)
      throw new Error(`Baseline arm "${requestedBaseline}" not found in arms`)
  } else {
    baselineEntry = normalized[0]
  }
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
      ...(entry.group && { group: entry.group }),
      ...(entry.repeat !== undefined && { repeat: entry.repeat }),
      result: entry.result,
      workspaceDiff,
      evaluation: evaluateRun(entry.result, loadedSpec)
    }
  })

  const baseRec = armRecords.find(r => r.name === baselineEntry.name && r.result === baselineEntry.result)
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
    if (baseRec.result?.tree || treatRec.result?.tree) {
      const treeDelta = {}
      for (const field of ['steps', 'modelCalls', 'toolCalls', 'toolErrors']) {
        treeDelta[field] = numericDelta(baseRec.result?.tree?.[field], treatRec.result?.tree?.[field])
      }
      treeDelta.usage = {}
      for (const field of USAGE_FIELDS) {
        treeDelta.usage[field] = numericDelta(baseRec.result?.tree?.usage?.[field], treatRec.result?.tree?.usage?.[field])
      }
      resourceDeltas.tree = treeDelta
    }
    if (baseRec.result?.subagents || treatRec.result?.subagents) {
      resourceDeltas.subagentCount = numericDelta(baseRec.result?.subagents?.count, treatRec.result?.subagents?.count)
    }

    const pairwise = pairwiseEvaluators.map(item => runPairwiseCheck(item, baseRec, treatRec, loadedSpec))
    const singleVerdict = treatRec.evaluation.verdict
    const pairwiseVerdict = pairwise.length > 0 ? aggregateVerdict(pairwise) : null
    const admissionVerdict = aggregateVerdict(
      [...treatRec.evaluation.evaluators, ...pairwise],
      { scoreFrom: loadedSpec.spec.score_from ?? null }
    )

    return {
      name: treatRec.name,
      singleVerdict,
      pairwiseVerdict,
      admissionVerdict,
      gateChange: computeGateChange(baseRec.evaluation.verdict.status, admissionVerdict.status),
      evaluatorDeltas,
      resourceDeltas,
      pareto: computePareto(baseRec.evaluation, treatRec.evaluation, pairwise),
      ...(pairwise.length > 0 && { pairwise })
    }
  })

  const admissionStatuses = comparisons.map(c => c.admissionVerdict.status)

  let verdictStatus
  let explain
  if (baseRec.evaluation.verdict.status === 'error' || admissionStatuses.includes('error')) {
    verdictStatus = 'error'
    explain = 'One or more required gates or evaluators errored.'
  } else if (admissionStatuses.includes('pass')) {
    verdictStatus = 'pass'
    const admitted = comparisons.filter(c => c.admissionVerdict.status === 'pass').map(c => c.name)
    explain = !hasSingleEvaluators
      ? `${admitted.length}/${comparisons.length} treatment arm(s) passed pairwise gates (${admitted.join(', ')}).`
      : `${admitted.length}/${comparisons.length} treatment arm(s) passed admission gates (${admitted.join(', ')}); baseline "${baseRec.name}" was ${baseRec.evaluation.verdict.status}.`
  } else if (admissionStatuses.includes('inconclusive')) {
    verdictStatus = 'inconclusive'
    explain = !hasSingleEvaluators
      ? `Pairwise comparison inconclusive across ${comparisons.length} treatment arm(s).`
      : `0/${comparisons.length} treatment arm(s) passed admission gates; at least one was inconclusive (baseline "${baseRec.name}" was ${baseRec.evaluation.verdict.status}).`
  } else {
    verdictStatus = 'fail'
    explain = !hasSingleEvaluators
      ? `Pairwise comparison did not pass across ${comparisons.length} treatment arm(s).`
      : `0/${comparisons.length} treatment arm(s) passed admission gates (baseline "${baseRec.name}" was ${baseRec.evaluation.verdict.status}).`
  }

  const allSingleEvaluators = armRecords.flatMap(r => r.evaluation.evaluators)
  const allPairwise = comparisons.flatMap(c => c.pairwise ?? [])
  const judgeResources = extractJudgeResources(allSingleEvaluators, allPairwise)

  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/eval',
    action: 'compare',
    ...(project !== null && { project }),
    task: loadedSpec.spec.task ?? null,
    baseline: baseRec.name,
    verdict: { status: verdictStatus, score: null, explain },
    arms: armRecords.map(r => {
      const rawModel = typeof r.result?.model?.model === 'string'
        ? r.result.model.model
        : (typeof r.result?.model === 'string' ? r.result.model : null)
      return {
        name: r.name,
        ...(r.group && { group: r.group }),
        ...(r.repeat !== undefined && { repeat: r.repeat }),
        verdict: r.evaluation.verdict,
        evaluators: r.evaluation.evaluators,
        resources: extractResources(r.result),
        ...(rawModel && { resultModel: rawModel }),
        resultStatus: r.result?.status ?? null,
        resultId: r.result?.id ?? null
      }
    }),
    comparisons,
    ...(judgeResources && { judgeResources }),
    provenance: {
      specHash: loadedSpec.specHash,
      specPath: loadedSpec.specPath,
      parent: comparisonInput.parent ?? null,
      armCount: armRecords.length,
      durationMs: Date.now() - startedAll
    }
  }
}
