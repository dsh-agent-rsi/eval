export const COST_COVERAGES = Object.freeze(['measured', 'estimated', 'untracked', 'none'])
export const USAGE_TOKEN_FIELDS = Object.freeze([
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens'
])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function finiteNonNegOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function validatePricingTable(raw, label = 'pricing') {
  if (!isPlainObject(raw)) throw new Error(`Invalid ${label}: expected object mapping model IDs to per-1M rates`)
  const table = {}
  for (const [rawModel, entry] of Object.entries(raw)) {
    const model = rawModel.trim()
    if (!model) throw new Error(`Invalid ${label}: model key cannot be empty`)
    if (!isPlainObject(entry)) throw new Error(`Invalid ${label}.${model}: expected rate object`)
    const allowed = new Set(['input_miss', 'input_hit', 'cache_write', 'output', 'reasoning', 'inputMiss', 'inputHit', 'cacheWrite'])
    for (const k of Object.keys(entry)) {
      if (!allowed.has(k)) throw new Error(`Unknown ${label}.${model} key: ${k}`)
    }
    const inputMiss = finiteNonNegOrNull(entry.input_miss ?? entry.inputMiss)
    const output = finiteNonNegOrNull(entry.output)
    if (inputMiss === null || output === null) {
      throw new Error(`Invalid ${label}.${model}: requires finite non-negative input_miss (or inputMiss) and output rates per 1M tokens`)
    }
    const inputHit = finiteNonNegOrNull(entry.input_hit ?? entry.inputHit) ?? inputMiss
    const cacheWrite = finiteNonNegOrNull(entry.cache_write ?? entry.cacheWrite) ?? inputMiss
    const reasoning = finiteNonNegOrNull(entry.reasoning) ?? output
    table[model.toLowerCase()] = {
      inputMiss,
      inputHit,
      cacheWrite,
      output,
      reasoning
    }
  }
  return table
}

export function computeUsageCostUsd(usage, model, pricingTable) {
  if (!isPlainObject(usage) || !isPlainObject(pricingTable)) {
    return { known: false, usd: null, complete: false }
  }
  const key = typeof model === 'string' && model.trim()
    ? model.trim().toLowerCase()
    : (pricingTable['*'] ? '*' : '')
  const rates = pricingTable[key] ?? pricingTable['*'] ?? null
  if (!rates) {
    return { known: false, usd: null, complete: false }
  }

  // Required baseline fields are inputTokens and outputTokens; optional cache/reasoning
  // fields may be 0 or null depending on provider, but if ANY field is missing/null we
  // flag complete=false when strict accountingComplete is requested.
  const inputMiss = finiteNonNegOrNull(usage.inputTokens)
  const output = finiteNonNegOrNull(usage.outputTokens)
  if (inputMiss === null || output === null) {
    return { known: true, usd: null, complete: false }
  }
  const cacheRead = finiteNonNegOrNull(usage.cacheReadTokens) ?? 0
  const cacheWrite = finiteNonNegOrNull(usage.cacheWriteTokens) ?? 0
  const reasoning = finiteNonNegOrNull(usage.reasoningTokens) ?? 0
  const allFieldsPresent = USAGE_TOKEN_FIELDS.every(f => usage[f] === undefined || finiteNonNegOrNull(usage[f]) !== null)

  // reasoningTokens are kept strictly separate from outputTokens in usage counters,
  // and billed according to rates.reasoning (defaulting to rates.output).
  const usd =
    (inputMiss / 1_000_000) * rates.inputMiss +
    (cacheRead / 1_000_000) * rates.inputHit +
    (cacheWrite / 1_000_000) * rates.cacheWrite +
    (output / 1_000_000) * rates.output +
    (reasoning / 1_000_000) * rates.reasoning

  return {
    known: true,
    usd: Number(usd.toFixed(8)),
    complete: allFieldsPresent
  }
}

export function extractJudgeResources(evaluators = [], pairwise = []) {
  const judgeEntries = []
  const collectFromEv = ev => {
    if (!ev || typeof ev !== 'object') return
    const evd = ev.evidence
    if (!isPlainObject(evd)) return
    // Swap-order pairwise evaluators store sub-runs under evidence.forward and evidence.reversed.
    if (isPlainObject(evd.forward) || isPlainObject(evd.reversed)) {
      if (isPlainObject(evd.forward?.evidence?.judge)) judgeEntries.push(evd.forward.evidence.judge)
      if (isPlainObject(evd.reversed?.evidence?.judge)) judgeEntries.push(evd.reversed.evidence.judge)
      return
    }
    if (isPlainObject(evd.judge)) {
      judgeEntries.push(evd.judge)
    }
  }

  for (const ev of evaluators) collectFromEv(ev)
  for (const pw of pairwise) collectFromEv(pw)

  if (judgeEntries.length === 0) return null

  const models = new Set()
  let measuredUsdSum = 0
  let hasMeasuredUsd = true
  const usageTotals = Object.fromEntries(USAGE_TOKEN_FIELDS.map(f => [f, 0]))
  const fieldComplete = Object.fromEntries(USAGE_TOKEN_FIELDS.map(f => [f, true]))
  let anyUsageMissing = false

  for (const j of judgeEntries) {
    if (typeof j.model === 'string' && j.model.trim()) models.add(j.model.trim())
    if (typeof j.costUsd === 'number' && Number.isFinite(j.costUsd) && j.costUsd >= 0) {
      measuredUsdSum += j.costUsd
    } else {
      hasMeasuredUsd = false
    }
    if (!isPlainObject(j.usage)) {
      anyUsageMissing = true
      for (const f of USAGE_TOKEN_FIELDS) fieldComplete[f] = false
      continue
    }
    // inputTokens and outputTokens are mandatory for complete judge token accounting.
    for (const reqField of ['inputTokens', 'outputTokens']) {
      if (finiteNonNegOrNull(j.usage[reqField]) === null) {
        anyUsageMissing = true
        fieldComplete[reqField] = false
      }
    }
    for (const f of USAGE_TOKEN_FIELDS) {
      if (j.usage[f] === undefined) continue
      const v = finiteNonNegOrNull(j.usage[f])
      if (v === null) {
        fieldComplete[f] = false
        anyUsageMissing = true
      } else {
        usageTotals[f] += v
      }
    }
  }

  const usage = Object.fromEntries(
    USAGE_TOKEN_FIELDS.map(f => [f, fieldComplete[f] ? usageTotals[f] : null])
  )

  return {
    judgeCalls: judgeEntries.length,
    models: [...models].sort(),
    accountingComplete: !anyUsageMissing,
    measuredUsd: hasMeasuredUsd ? Number(measuredUsdSum.toFixed(8)) : null,
    usage,
    entries: judgeEntries.map(j => ({
      model: typeof j.model === 'string' && j.model.trim() ? j.model.trim() : null,
      costUsd: typeof j.costUsd === 'number' && Number.isFinite(j.costUsd) && j.costUsd >= 0 ? j.costUsd : null,
      usage: isPlainObject(j.usage) ? j.usage : null
    }))
  }
}
