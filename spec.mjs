import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, posix, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

export const EVALUATOR_TYPES = Object.freeze(['metric', 'diff', 'command', 'external'])
export const EXTERNAL_SCOPES = Object.freeze(['single', 'pairwise'])
export const COMMAND_SANDBOX_MODES = Object.freeze(['none', 'clean_env', 'bwrap'])

const TOP_KEYS = new Set(['version', 'task', 'description', 'score_from', 'evaluators'])
const COMMON_KEYS = new Set(['id', 'type', 'required', 'description', 'run_if_status'])
const METRIC_KEYS = new Set([
  ...COMMON_KEYS, 'field', 'min', 'max', 'gt', 'lt', 'equals', 'not_equals', 'in', 'contains', 'matches'
])
const DIFF_KEYS = new Set([
  ...COMMON_KEYS, 'forbidden_paths', 'allowed_paths', 'required_paths', 'max_files', 'require_changes'
])
const COMMAND_KEYS = new Set([
  ...COMMON_KEYS, 'command', 'expected_exit_code', 'timeout_ms', 'cwd', 'isolate', 'overlay', 'env',
  'stdout_contains', 'stdout_matches', 'sandbox', 'allow_network'
])
const EXTERNAL_KEYS = new Set([
  ...COMMON_KEYS, 'command', 'timeout_ms', 'scope', 'swap_order', 'min_score', 'expose_fields', 'expose_evaluator_explain', 'config', 'env'
])
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_TIMEOUT_MS = 3600000

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPrimitive(value) {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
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

function assertStringArray(value, label, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0))
    throw new Error(`Invalid ${label}: expected ${allowEmpty ? '' : 'non-empty '}array of strings`)
  for (const item of value) assertNonEmptyString(item, label)
  return [...value]
}

function assertEnv(value, label) {
  if (!isPlainObject(value)) throw new Error(`Invalid ${label}: expected object of string values`)
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (!k || k.includes('\0') || typeof v !== 'string' || v.includes('\0'))
      throw new Error(`Invalid ${label} entry: ${k}`)
    out[k] = v
  }
  return out
}

function assertCommand(value, label) {
  if (typeof value === 'string') return assertNonEmptyString(value, label)
  if (Array.isArray(value) && value.length > 0) {
    return value.map(item => assertNonEmptyString(item, label))
  }
  throw new Error(`Invalid ${label}: expected non-empty string or non-empty string array`)
}

function assertTimeout(value, fallback, label) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS)
    throw new Error(`Invalid ${label}: expected integer between 1 and ${MAX_TIMEOUT_MS}`)
  return value
}

function assertRegex(value, label) {
  assertNonEmptyString(value, label)
  try { new RegExp(value) } catch (err) {
    throw new Error(`Invalid regex for ${label}: ${err.message}`)
  }
  return value
}

function validateOverlay(overlay, label) {
  if (!Array.isArray(overlay)) throw new Error(`Invalid ${label}: expected array of { from, to }`)
  return overlay.map((entry, idx) => {
    if (!isPlainObject(entry)) throw new Error(`Invalid ${label}[${idx}]: expected object`)
    checkAllowedKeys(entry, new Set(['from', 'to']), `${label}[${idx}]`)
    const from = assertNonEmptyString(entry.from, `${label}[${idx}].from`)
    const to = assertNonEmptyString(entry.to, `${label}[${idx}].to`)
    if (isAbsolute(to) || /^[A-Za-z]:[\\/]/.test(to))
      throw new Error(`Invalid ${label}[${idx}].to: must be a relative path`)
    const normalized = posix.normalize(to.replaceAll('\\', '/'))
    const parts = normalized.split('/')
    if (!normalized || normalized === '.' || parts.includes('..') || normalized.startsWith('/'))
      throw new Error(`Invalid ${label}[${idx}].to: path traversal is not allowed`)
    return { from, to: normalized }
  })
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

function validateEvaluator(raw, index) {
  const ctx = `evaluators[${index}]`
  if (!isPlainObject(raw)) throw new Error(`Invalid ${ctx}: expected object`)
  const id = assertNonEmptyString(raw.id, `${ctx}.id`)
  if (!ID_RE.test(id)) throw new Error(`Invalid ${ctx}.id "${id}": must match ${ID_RE}`)
  const label = `evaluator "${id}"`
  if (!EVALUATOR_TYPES.includes(raw.type))
    throw new Error(`Invalid type for ${label}: expected one of ${EVALUATOR_TYPES.join(', ')}`)
  if (raw.required !== undefined && typeof raw.required !== 'boolean')
    throw new Error(`Invalid required flag for ${label}: expected boolean`)
  if (raw.description !== undefined && typeof raw.description !== 'string')
    throw new Error(`Invalid description for ${label}: expected string`)
  const runIfStatus = raw.run_if_status === undefined
    ? null
    : assertStringArray(raw.run_if_status, `${label}.run_if_status`)

  const base = {
    id,
    type: raw.type,
    required: raw.required ?? false,
    ...(raw.description !== undefined && { description: raw.description }),
    ...(runIfStatus && { run_if_status: runIfStatus })
  }

  if (raw.type === 'metric') {
    checkAllowedKeys(raw, METRIC_KEYS, label)
    const field = assertNonEmptyString(raw.field, `${label}.field`)
    const segments = field.split('.')
    if (segments.some(s => !s || FORBIDDEN_SEGMENTS.has(s)))
      throw new Error(`Invalid field path for ${label}: ${field}`)
    const out = { ...base, field }
    let opCount = 0
    for (const key of ['min', 'max', 'gt', 'lt']) {
      if (raw[key] !== undefined) {
        if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]))
          throw new Error(`Invalid ${label}.${key}: expected finite number`)
        out[key] = raw[key]
        opCount++
      }
    }
    for (const key of ['equals', 'not_equals']) {
      if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
        if (!isPrimitive(raw[key]))
          throw new Error(`Invalid ${label}.${key}: expected primitive or null`)
        out[key] = raw[key]
        opCount++
      }
    }
    if (raw.in !== undefined) {
      if (!Array.isArray(raw.in) || raw.in.length === 0 || !raw.in.every(isPrimitive))
        throw new Error(`Invalid ${label}.in: expected non-empty array of primitives`)
      out.in = [...raw.in]
      opCount++
    }
    if (raw.contains !== undefined) {
      if (typeof raw.contains !== 'string')
        throw new Error(`Invalid ${label}.contains: expected string`)
      out.contains = raw.contains
      opCount++
    }
    if (raw.matches !== undefined) {
      out.matches = assertRegex(raw.matches, `${label}.matches`)
      opCount++
    }
    if (opCount === 0)
      throw new Error(`Metric ${label} requires at least one comparison operator`)
    return out
  }

  if (raw.type === 'diff') {
    checkAllowedKeys(raw, DIFF_KEYS, label)
    const out = { ...base }
    let ruleCount = 0
    for (const key of ['forbidden_paths', 'allowed_paths', 'required_paths']) {
      if (raw[key] !== undefined) {
        out[key] = assertStringArray(raw[key], `${label}.${key}`, { allowEmpty: true })
        ruleCount++
      }
    }
    if (raw.max_files !== undefined) {
      if (!Number.isSafeInteger(raw.max_files) || raw.max_files < 0)
        throw new Error(`Invalid ${label}.max_files: expected non-negative integer`)
      out.max_files = raw.max_files
      ruleCount++
    }
    if (raw.require_changes !== undefined) {
      if (typeof raw.require_changes !== 'boolean')
        throw new Error(`Invalid ${label}.require_changes: expected boolean`)
      out.require_changes = raw.require_changes
      ruleCount++
    }
    if (ruleCount === 0)
      throw new Error(`Diff ${label} requires at least one rule`)
    return out
  }

  if (raw.type === 'command') {
    checkAllowedKeys(raw, COMMAND_KEYS, label)
    const command = assertCommand(raw.command, `${label}.command`)
    const expectedExitCode = raw.expected_exit_code ?? 0
    if (!Number.isSafeInteger(expectedExitCode))
      throw new Error(`Invalid ${label}.expected_exit_code: expected integer`)
    const timeoutMs = assertTimeout(raw.timeout_ms, 60000, `${label}.timeout_ms`)
    const isolate = raw.isolate ?? false
    if (typeof isolate !== 'boolean')
      throw new Error(`Invalid ${label}.isolate: expected boolean`)
    let overlay
    if (raw.overlay !== undefined) {
      if (!isolate)
        throw new Error(`Invalid ${label}.overlay: overlay requires isolate: true`)
      overlay = validateOverlay(raw.overlay, `${label}.overlay`)
    }
    let sandbox
    if (raw.sandbox !== undefined) {
      if (!COMMAND_SANDBOX_MODES.includes(raw.sandbox))
        throw new Error(`Invalid ${label}.sandbox: expected one of ${COMMAND_SANDBOX_MODES.join(', ')}`)
      if (raw.sandbox === 'bwrap' && !isolate)
        throw new Error(`Invalid ${label}.sandbox: sandbox "bwrap" requires isolate: true`)
      sandbox = raw.sandbox
    }
    let allowNetwork
    if (raw.allow_network !== undefined) {
      if (typeof raw.allow_network !== 'boolean')
        throw new Error(`Invalid ${label}.allow_network: expected boolean`)
      if (sandbox !== 'bwrap')
        throw new Error(`Invalid ${label}.allow_network: only valid when sandbox is "bwrap"`)
      allowNetwork = raw.allow_network
    }
    const out = {
      ...base,
      command,
      expected_exit_code: expectedExitCode,
      timeout_ms: timeoutMs,
      isolate,
      ...(sandbox !== undefined && { sandbox }),
      ...(allowNetwork !== undefined && { allow_network: allowNetwork }),
      ...(raw.cwd !== undefined && { cwd: assertNonEmptyString(raw.cwd, `${label}.cwd`) }),
      ...(overlay !== undefined && { overlay }),
      ...(raw.env !== undefined && { env: assertEnv(raw.env, `${label}.env`) })
    }
    if (raw.stdout_contains !== undefined) {
      if (typeof raw.stdout_contains !== 'string')
        throw new Error(`Invalid ${label}.stdout_contains: expected string`)
      out.stdout_contains = raw.stdout_contains
    }
    if (raw.stdout_matches !== undefined) {
      out.stdout_matches = assertRegex(raw.stdout_matches, `${label}.stdout_matches`)
    }
    return out
  }

  // external
  checkAllowedKeys(raw, EXTERNAL_KEYS, label)
  const command = assertCommand(raw.command, `${label}.command`)
  const timeoutMs = assertTimeout(raw.timeout_ms, 120000, `${label}.timeout_ms`)
  const scope = raw.scope ?? 'single'
  if (!EXTERNAL_SCOPES.includes(scope))
    throw new Error(`Invalid ${label}.scope: expected one of ${EXTERNAL_SCOPES.join(', ')}`)
  const swapOrder = raw.swap_order ?? false
  if (typeof swapOrder !== 'boolean')
    throw new Error(`Invalid ${label}.swap_order: expected boolean`)
  if (swapOrder && scope !== 'pairwise')
    throw new Error(`Invalid ${label}.swap_order: only valid when scope is "pairwise"`)
  let minScore
  if (raw.min_score !== undefined) {
    if (typeof raw.min_score !== 'number' || !Number.isFinite(raw.min_score))
      throw new Error(`Invalid ${label}.min_score: expected finite number`)
    if (scope !== 'single')
      throw new Error(`Invalid ${label}.min_score: only valid when scope is "single"`)
    minScore = raw.min_score
  }
  let exposeFields
  if (raw.expose_fields !== undefined) {
    if (scope !== 'pairwise')
      throw new Error(`Invalid ${label}.expose_fields: only valid when scope is "pairwise"`)
    exposeFields = assertStringArray(raw.expose_fields, `${label}.expose_fields`)
    for (const field of exposeFields) {
      const segments = field.split('.')
      if (segments.some(s => !s || FORBIDDEN_SEGMENTS.has(s)))
        throw new Error(`Invalid ${label}.expose_fields path: ${field}`)
    }
  }
  const exposeEvaluatorExplain = raw.expose_evaluator_explain ?? false
  if (typeof exposeEvaluatorExplain !== 'boolean')
    throw new Error(`Invalid ${label}.expose_evaluator_explain: expected boolean`)
  if (exposeEvaluatorExplain && scope !== 'pairwise')
    throw new Error(`Invalid ${label}.expose_evaluator_explain: only valid when scope is "pairwise"`)
  const config = raw.config ?? {}
  if (!isPlainObject(config))
    throw new Error(`Invalid ${label}.config: expected plain object`)
  return {
    ...base,
    command,
    timeout_ms: timeoutMs,
    scope,
    swap_order: swapOrder,
    ...(minScore !== undefined && { min_score: minScore }),
    ...(exposeFields !== undefined && { expose_fields: exposeFields }),
    ...(exposeEvaluatorExplain && { expose_evaluator_explain: true }),
    config,
    ...(raw.env !== undefined && { env: assertEnv(raw.env, `${label}.env`) })
  }
}

export function validateSpec(raw) {
  if (!isPlainObject(raw)) throw new Error('Spec must be a YAML/JSON object')
  checkAllowedKeys(raw, TOP_KEYS, 'spec')
  if (raw.version !== 1) throw new Error('Spec version must be 1')
  const task = raw.task === undefined ? null : assertNonEmptyString(raw.task, 'spec.task')
  if (raw.description !== undefined && typeof raw.description !== 'string')
    throw new Error('Invalid spec.description: expected string')
  if (!Array.isArray(raw.evaluators) || raw.evaluators.length === 0)
    throw new Error('Spec evaluators must be a non-empty array')

  const seen = new Set()
  const evaluators = raw.evaluators.map((item, idx) => {
    const validated = validateEvaluator(item, idx)
    if (seen.has(validated.id)) throw new Error(`Duplicate evaluator id: ${validated.id}`)
    seen.add(validated.id)
    return validated
  })

  let scoreFrom = null
  if (raw.score_from !== undefined && raw.score_from !== null) {
    scoreFrom = assertNonEmptyString(raw.score_from, 'spec.score_from')
    const target = evaluators.find(e => e.id === scoreFrom)
    if (!target)
      throw new Error(`Invalid spec.score_from "${scoreFrom}": no matching evaluator id`)
    if (target.type === 'external' && target.scope === 'pairwise')
      throw new Error(`Invalid spec.score_from "${scoreFrom}": cannot reference a pairwise evaluator`)
  }

  return {
    version: 1,
    ...(task !== null && { task }),
    ...(raw.description !== undefined && { description: raw.description }),
    ...(scoreFrom !== null && { score_from: scoreFrom }),
    evaluators
  }
}

export function loadSpec(specInput, { baseDir = process.cwd() } = {}) {
  let raw
  let specPath = null
  let specDir = resolve(baseDir)

  if (typeof specInput === 'string') {
    specPath = resolve(baseDir, specInput)
    specDir = dirname(specPath)
    const content = readFileSync(specPath, 'utf8').replace(/^\uFEFF/, '')
    try {
      raw = parseYaml(content)
    } catch (err) {
      throw new Error(`Failed to parse spec ${specPath}: ${err.message}`)
    }
  } else if (isPlainObject(specInput)) {
    raw = specInput
  } else {
    throw new Error('Spec must be a file path or object')
  }

  const spec = validateSpec(raw)
  const specHash = createHash('sha256')
    .update(JSON.stringify(canonicalize(spec)))
    .digest('hex')
  return { spec, specPath, specDir, specHash }
}
