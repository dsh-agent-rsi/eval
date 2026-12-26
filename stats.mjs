export function wilsonInterval(successes, total, z = 1.959963984540054) {
  if (!Number.isFinite(total) || total <= 0) return null
  if (!Number.isFinite(successes) || successes < 0 || successes > total)
    throw new Error(`Invalid counts for Wilson interval: ${successes}/${total}`)
  const p = successes / total
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const margin = (z / denom) * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin)
  }
}

export function summarizeBinary(statuses) {
  let pass = 0
  let fail = 0
  let inconclusive = 0
  let error = 0
  let skipped = 0
  for (const s of statuses) {
    if (s === 'pass') pass++
    else if (s === 'fail') fail++
    else if (s === 'error') error++
    else if (s === 'skipped') skipped++
    else inconclusive++
  }
  const total = statuses.length
  const decisive = pass + fail
  return {
    total,
    pass,
    fail,
    inconclusive,
    error,
    skipped,
    decisive,
    passRate: decisive > 0 ? pass / decisive : null,
    strictPassRate: total > 0 ? pass / total : null,
    passAll: total > 0 && pass === total,
    flaky: pass > 0 && pass < total,
    wilson95: decisive > 0 ? wilsonInterval(pass, decisive) : null
  }
}

function quantileSorted(sorted, q) {
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

export function summarizeNumeric(rawValues) {
  const values = []
  for (const v of rawValues) {
    if (typeof v === 'number' && Number.isFinite(v)) values.push(v)
  }
  const missing = rawValues.length - values.length
  const n = values.length
  if (n === 0) {
    return {
      n: 0,
      missing,
      mean: null,
      median: null,
      min: null,
      max: null,
      range: null,
      sd: null,
      se: null,
      mad: null,
      iqr: null
    }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const mean = values.reduce((acc, x) => acc + x, 0) / n
  const median = quantileSorted(sorted, 0.5)
  const min = sorted[0]
  const max = sorted[n - 1]
  let sd = null
  let se = null
  let mad = null
  let iqr = null
  if (n >= 2) {
    const variance = values.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (n - 1)
    sd = Math.sqrt(variance)
    se = sd / Math.sqrt(n)
    const absDevs = values.map(x => Math.abs(x - median)).sort((a, b) => a - b)
    mad = 1.4826 * quantileSorted(absDevs, 0.5)
    iqr = quantileSorted(sorted, 0.75) - quantileSorted(sorted, 0.25)
  }
  return {
    n,
    missing,
    mean,
    median,
    min,
    max,
    range: max - min,
    sd,
    se,
    mad,
    iqr
  }
}

export function exactOneSidedMcNemar(b, c, { alpha = 0.05 } = {}) {
  if (!Number.isSafeInteger(b) || b < 0 || !Number.isSafeInteger(c) || c < 0)
    throw new Error('McNemar counts b and c must be non-negative integers')
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1)
    throw new Error('McNemar alpha must be a finite number strictly between 0 and 1')

  const nd = b + c
  let pValue = 1
  let exactSignificant = false
  if (nd > 0) {
    if (nd <= 1022) {
      // Exact BigInt binomial upper tail: sum_{k=b..nd} C(nd, k) / 2^nd.
      // Computing in BigInt avoids log/exp drift at exact dyadic boundaries (e.g. 1/16 = 0.0625).
      const m = Math.min(b, nd - b)
      let comb = 1n
      for (let i = 1; i <= m; i++) {
        comb = (comb * BigInt(nd - m + i)) / BigInt(i)
      }
      let tailSum = comb
      for (let k = b; k < nd; k++) {
        comb = (comb * BigInt(nd - k)) / BigInt(k + 1)
        tailSum += comb
      }
      pValue = Math.min(1, Math.max(0, Number(tailSum) / (2 ** nd)))
      exactSignificant = b > c && pValue <= alpha
    } else {
      const logFact = new Float64Array(nd + 1)
      for (let i = 1; i <= nd; i++) logFact[i] = logFact[i - 1] + Math.log(i)
      const logHalfPow = -nd * Math.LN2
      let sum = 0
      for (let k = b; k <= nd; k++) {
        const logTerm = logFact[nd] - logFact[k] - logFact[nd - k] + logHalfPow
        sum += Math.exp(logTerm)
      }
      pValue = Math.min(1, Math.max(0, sum))
      exactSignificant = b > c && pValue <= alpha + 1e-12
    }
  }

  let minDiscordantForAlpha = Math.ceil(-Math.log2(alpha))
  while (minDiscordantForAlpha > 1 && 2 ** -(minDiscordantForAlpha - 1) <= alpha) {
    minDiscordantForAlpha--
  }
  while (2 ** -minDiscordantForAlpha > alpha) {
    minDiscordantForAlpha++
  }

  const underpowered = nd < minDiscordantForAlpha
  const significant = nd > 0 && exactSignificant

  let status
  if (c > b) status = 'fail'
  else if (significant) status = 'pass'
  else if (underpowered) status = 'inconclusive'
  else status = 'fail'

  return {
    b,
    c,
    discordant: nd,
    pValue,
    alpha,
    minDiscordantForAlpha,
    underpowered,
    significant,
    status
  }
}

export function evaluateNoiseGate(baseSummary, treatSummary, {
  id,
  metric,
  direction,
  multiplier = 2,
  estimator = 'mad',
  min_delta = 0,
  min_repeats = 3,
  required = false
}) {
  if (baseSummary.n < min_repeats || treatSummary.n < min_repeats) {
    return {
      id,
      type: 'noise_gate',
      required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Insufficient samples for noise gate "${id}" (baseline n=${baseSummary.n}, treatment n=${treatSummary.n}, min_repeats=${min_repeats}).`
      },
      evidence: {
        metric,
        direction,
        estimator,
        baselineN: baseSummary.n,
        treatmentN: treatSummary.n,
        minRepeats: min_repeats
      }
    }
  }

  let noise
  if (estimator === 'se') {
    noise = Math.sqrt((baseSummary.sd ** 2) / baseSummary.n + (treatSummary.sd ** 2) / treatSummary.n)
  } else if (estimator === 'sd') {
    noise = Math.sqrt(
      ((baseSummary.n - 1) * baseSummary.sd ** 2 + (treatSummary.n - 1) * treatSummary.sd ** 2) /
      (baseSummary.n + treatSummary.n - 2)
    )
  } else {
    noise = Math.max(baseSummary.mad, treatSummary.mad)
  }

  const rawDelta = treatSummary.mean - baseSummary.mean
  const improvement = direction === 'higher' ? rawDelta : -rawDelta
  const threshold = Math.max(min_delta, multiplier * noise)
  const snr = noise > 0 ? improvement / noise : null
  const passed = threshold === 0 ? improvement > 0 : improvement >= threshold

  const fmt = x => Number.isFinite(x) ? Number(x.toPrecision(4)) : String(x)
  const explain = passed
    ? `${metric} improved by ${fmt(improvement)} >= threshold ${fmt(threshold)} (noise=${fmt(noise)}, ${estimator}×${multiplier}).`
    : `${metric} improved by ${fmt(improvement)} < threshold ${fmt(threshold)} (noise=${fmt(noise)}, ${estimator}×${multiplier}).`

  return {
    id,
    type: 'noise_gate',
    required,
    verdict: { status: passed ? 'pass' : 'fail', score: passed ? 1 : 0, explain },
    evidence: {
      metric,
      direction,
      estimator,
      baselineMean: baseSummary.mean,
      treatmentMean: treatSummary.mean,
      rawDelta,
      improvement,
      noise,
      multiplier,
      minDelta: min_delta,
      threshold,
      snr,
      baselineN: baseSummary.n,
      treatmentN: treatSummary.n,
      minRepeats: min_repeats
    }
  }
}

export const NOISE_MODES = Object.freeze(['pooled_legacy', 'paired_task_delta'])
export const NOISE_WEIGHTINGS = Object.freeze(['task_equal', 'run_weighted'])

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function isNonFiniteNum(v) {
  return typeof v === 'number' && !Number.isFinite(v)
}

export function evaluatePairedTaskNoiseGate(pairedTaskEntries, {
  id,
  metric,
  direction,
  multiplier = 2,
  estimator = 'mad',
  min_delta = 0,
  min_repeats = 3,
  min_tasks,
  weighting = 'task_equal',
  required = false
}) {
  const requiredMinTasks = min_tasks ?? min_repeats
  const entries = Array.isArray(pairedTaskEntries) ? pairedTaskEntries : []
  const excludedReasons = {
    missing_baseline_metric: 0,
    missing_treatment_metric: 0,
    unpaired_task: 0,
    non_finite_metric: 0
  }
  const taskDeltas = []
  const taskWeights = []
  const usedLevels = new Set()
  let baselineRunsUsed = 0
  let treatmentRunsUsed = 0
  let baseMeansSum = 0
  let treatMeansSum = 0

  for (const entry of entries) {
    if (!entry || entry.unpaired) {
      excludedReasons.unpaired_task++
      continue
    }
    const rawPairs = Array.isArray(entry.pairs) ? entry.pairs : null
    if (rawPairs && entry.pairingLevel === 'repeat_paired') {
      let sawNonFinite = false
      let validBaseCount = 0
      let validTreatCount = 0
      const pairDeltas = []
      let bSum = 0
      let tSum = 0
      for (const p of rawPairs) {
        if (isNonFiniteNum(p?.base) || isNonFiniteNum(p?.treat)) sawNonFinite = true
        if (isFiniteNum(p?.base)) validBaseCount++
        if (isFiniteNum(p?.treat)) validTreatCount++
        if (isFiniteNum(p?.base) && isFiniteNum(p?.treat)) {
          pairDeltas.push(direction === 'higher' ? p.treat - p.base : p.base - p.treat)
          bSum += p.base
          tSum += p.treat
        }
      }
      if (pairDeltas.length === 0) {
        if (sawNonFinite) excludedReasons.non_finite_metric++
        else if (validBaseCount === 0) excludedReasons.missing_baseline_metric++
        else if (validTreatCount === 0) excludedReasons.missing_treatment_metric++
        else excludedReasons.unpaired_task++
        continue
      }
      const n = pairDeltas.length
      const taskDelta = pairDeltas.reduce((a, x) => a + x, 0) / n
      taskDeltas.push(taskDelta)
      taskWeights.push(n)
      usedLevels.add('repeat_paired')
      baselineRunsUsed += n
      treatmentRunsUsed += n
      baseMeansSum += bSum / n
      treatMeansSum += tSum / n
    } else {
      const baseRaw = Array.isArray(entry.baseValues) ? entry.baseValues : []
      const treatRaw = Array.isArray(entry.treatValues) ? entry.treatValues : []
      const sawNonFinite = baseRaw.some(isNonFiniteNum) || treatRaw.some(isNonFiniteNum)
      const baseVals = baseRaw.filter(isFiniteNum)
      const treatVals = treatRaw.filter(isFiniteNum)
      if (baseVals.length === 0 || treatVals.length === 0) {
        if (sawNonFinite) excludedReasons.non_finite_metric++
        else if (baseVals.length === 0) excludedReasons.missing_baseline_metric++
        else excludedReasons.missing_treatment_metric++
        continue
      }
      const baseMean = baseVals.reduce((a, x) => a + x, 0) / baseVals.length
      const treatMean = treatVals.reduce((a, x) => a + x, 0) / treatVals.length
      const taskDelta = direction === 'higher' ? treatMean - baseMean : baseMean - treatMean
      taskDeltas.push(taskDelta)
      taskWeights.push(Math.min(baseVals.length, treatVals.length))
      usedLevels.add('task_mean_diff')
      baselineRunsUsed += baseVals.length
      treatmentRunsUsed += treatVals.length
      baseMeansSum += baseMean
      treatMeansSum += treatMean
    }
  }

  const includedTasks = taskDeltas.length
  const totalCandidateTasks = entries.length
  const excludedTasks = totalCandidateTasks - includedTasks
  const pairingLevel = usedLevels.size === 0
    ? null
    : usedLevels.size === 1
      ? [...usedLevels][0]
      : 'mixed'
  const denominators = {
    totalCandidateTasks,
    includedTasks,
    excludedTasks,
    baselineRunsUsed,
    treatmentRunsUsed
  }

  const taskEqualSummary = summarizeNumeric(taskDeltas)
  const weightSum = taskWeights.reduce((a, w) => a + w, 0)
  const runWeightedImprovement = weightSum > 0
    ? taskDeltas.reduce((acc, d, i) => acc + d * taskWeights[i], 0) / weightSum
    : null
  const baselineMean = includedTasks > 0 ? baseMeansSum / includedTasks : null
  const treatmentMean = includedTasks > 0 ? treatMeansSum / includedTasks : null

  const baseEvidence = {
    mode: 'paired_task_delta',
    weighting,
    pairingLevel,
    metric,
    direction,
    estimator,
    multiplier,
    minDelta: min_delta,
    minRepeats: min_repeats,
    minTasks: min_tasks ?? null,
    requiredMinTasks,
    baselineN: baselineRunsUsed,
    treatmentN: treatmentRunsUsed,
    baselineMean,
    treatmentMean,
    taskEqualImprovement: taskEqualSummary.mean,
    runWeightedImprovement,
    taskDeltaSummary: taskEqualSummary,
    excludedReasons,
    denominators
  }

  const effectiveMinTasks = Math.max(2, requiredMinTasks)
  if (includedTasks < effectiveMinTasks) {
    return {
      id,
      type: 'noise_gate',
      required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Insufficient paired tasks for noise gate "${id}" (included=${includedTasks}, required=${effectiveMinTasks}, mode=paired_task_delta, weighting=${weighting}).`
      },
      evidence: {
        ...baseEvidence,
        rawDelta: null,
        improvement: null,
        noise: null,
        threshold: null,
        snr: null,
        zeroDispersionWarning: false,
        inferenceNote: `Requires at least ${effectiveMinTasks} paired task(s) with finite baseline and treatment "${metric}" observations.`
      }
    }
  }

  const noise = estimator === 'se'
    ? taskEqualSummary.se
    : estimator === 'sd'
      ? taskEqualSummary.sd
      : taskEqualSummary.mad

  if (noise === null || !Number.isFinite(noise)) {
    return {
      id,
      type: 'noise_gate',
      required,
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: `Dispersion estimate unavailable for noise gate "${id}" (included=${includedTasks}, estimator=${estimator}, mode=paired_task_delta, weighting=${weighting}).`
      },
      evidence: {
        ...baseEvidence,
        rawDelta: null,
        improvement: null,
        noise: null,
        threshold: null,
        snr: null,
        zeroDispersionWarning: false,
        inferenceNote: `Dispersion estimator "${estimator}" could not produce a finite value from ${includedTasks} paired task(s).`
      }
    }
  }

  const improvement = weighting === 'run_weighted'
    ? runWeightedImprovement
    : taskEqualSummary.mean
  const rawDelta = direction === 'higher' ? improvement : -improvement
  const threshold = Math.max(min_delta, multiplier * noise)
  const snr = noise > 0 ? improvement / noise : null
  const passed = threshold === 0 ? improvement > 0 : improvement >= threshold
  const zeroDispersionWarning = noise === 0
  const inferenceNote = zeroDispersionWarning
    ? 'Zero dispersion across task-level paired deltas (noise=0); identical deltas yield no variance estimate—confirm practical significance with min_delta and additional tasks.'
    : weighting === 'run_weighted'
      ? 'Point improvement is weighted by min(baselineN, treatmentN) per task; dispersion (noise) uses task-equal paired deltas to avoid pseudo-replication. Quality hard gates take precedence over resource deltas.'
      : 'Both point improvement and dispersion (noise) use equal-weighted per-task paired deltas. Quality hard gates take precedence over resource deltas.'

  const fmt = x => Number.isFinite(x) ? Number(x.toPrecision(4)) : String(x)
  const zeroNote = zeroDispersionWarning ? ' [zero-dispersion warning]' : ''
  const explain = passed
    ? `${metric} improved by ${fmt(improvement)} >= threshold ${fmt(threshold)} (noise=${fmt(noise)}, ${estimator}×${multiplier}, n=${includedTasks} tasks, mode=paired_task_delta, weighting=${weighting})${zeroNote}.`
    : `${metric} improved by ${fmt(improvement)} < threshold ${fmt(threshold)} (noise=${fmt(noise)}, ${estimator}×${multiplier}, n=${includedTasks} tasks, mode=paired_task_delta, weighting=${weighting})${zeroNote}.`

  return {
    id,
    type: 'noise_gate',
    required,
    verdict: { status: passed ? 'pass' : 'fail', score: passed ? 1 : 0, explain },
    evidence: {
      ...baseEvidence,
      rawDelta,
      improvement,
      noise,
      threshold,
      snr,
      zeroDispersionWarning,
      inferenceNote
    }
  }
}

