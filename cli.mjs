#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { aggregateResults, loadAggregateConfig } from './aggregate.mjs'
import { compareArms } from './compare.mjs'
import { evaluateRun } from './evaluators.mjs'
import { loadSpec } from './spec.mjs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

const actions = {
  evaluate: ['result', 'spec', 'failOnError'],
  compare: ['result', 'spec', 'failOnError'],
  aggregate: ['result', 'config', 'failOnError'],
  validate: ['spec']
}

const BOOLEAN_OPTIONS = new Set(['failOnError'])

const help = `dsh-eval (dsh-rsi-eval) ${pkg.version}
  evaluate --result (<FILE> | -) --spec <FILE> [--fail-on-error]
  compare --result (<FILE> | -) --spec <FILE> [--fail-on-error]
  aggregate --result (<FILE> | -) [--config <FILE>] [--fail-on-error]
  validate --spec <FILE>
  --fail-on-error Exit with code 2 when evaluation output contains error status (stdout JSON is still emitted).
  --json    Read one request from stdin. See PROTOCOL.md.
  --version Print version.
Default evaluators (metric, diff, command) are deterministic and require no model SDK.
Use external evaluators for trajectory, LLM-as-judge, or pairwise checks.`

export function hasEvaluationError(output) {
  if (!output || typeof output !== 'object') return false
  if (output.verdict?.status === 'error') return true
  if (Array.isArray(output.arms) && output.arms.some(a => a?.verdict?.status === 'error')) return true
  if (Array.isArray(output.comparisons) && output.comparisons.some(c =>
    c?.verdict?.status === 'error' || c?.admissionVerdict?.status === 'error'
  )) return true
  if (
    output.baseline &&
    (output.groups?.[output.baseline]?.binary?.error ?? 0) > 0 &&
    Array.isArray(output.comparisons) &&
    output.comparisons.length > 0
  ) return true
  return false
}

function samePath(a, b) {
  const norm = p => {
    const abs = existsSync(p) ? (realpathSync.native ?? realpathSync)(p) : resolve(p)
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }
  return norm(a) === norm(b)
}

function readJsonInput(source, { allowArray = false } = {}) {
  if (source && typeof source === 'object' && (allowArray || !Array.isArray(source))) return source
  if (typeof source !== 'string' || !source.trim())
    throw new Error(`Expected result file path, "-", or JSON ${allowArray ? 'object/array' : 'object'}`)
  const raw = source === '-'
    ? readFileSync(0, 'utf8')
    : readFileSync(resolve(source), 'utf8')
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object' || (!allowArray && Array.isArray(parsed)))
      throw new Error(`Root JSON value must be ${allowArray ? 'an object or array' : 'an object'}`)
    return parsed
  } catch (err) {
    throw new Error(`Failed to parse JSON result (${source}): ${err.message}`)
  }
}

export function parseArgs(args) {
  if (args.length === 1 && args[0] === '--json') {
    const raw = readFileSync(0, 'utf8')
    try { return JSON.parse(raw.replace(/^\uFEFF/, '')) }
    catch { throw new Error('Expected one UTF-8 JSON object on stdin') }
  }
  const rest = [...args]
  const action = rest.shift()
  const input = { action }
  while (rest.length) {
    const token = rest.shift()
    if (!token.startsWith('--') || !/^--[a-z]+(-[a-z]+)*$/.test(token))
      throw new Error('Invalid option ' + token)
    const key = token.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
    if (Object.hasOwn(input, key)) throw new Error('Duplicate option ' + token)
    if (BOOLEAN_OPTIONS.has(key)) {
      input[key] = true
      continue
    }
    if (!rest.length) throw new Error('Missing value for ' + token)
    input[key] = rest.shift()
  }
  return input
}

export function invoke(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput))
    throw new Error('Request must be a JSON object')
  const { action, ...rest } = rawInput
  if (!Object.hasOwn(actions, action))
    throw new Error(`Unknown action: ${String(action)}`)
  const allowed = new Set(actions[action])
  for (const key of Object.keys(rest)) {
    if (!allowed.has(key)) throw new Error(`Unknown field "${key}" for action "${action}"`)
  }
  if (rest.failOnError !== undefined && typeof rest.failOnError !== 'boolean') {
    throw new Error('Field "failOnError" must be a boolean')
  }

  if (action === 'aggregate') {
    if (rest.result === undefined) throw new Error('Missing required field "result" for action "aggregate"')
    const result = readJsonInput(rest.result, { allowArray: true })
    const loadedConfig = rest.config !== undefined ? loadAggregateConfig(rest.config) : null
    return aggregateResults(result, loadedConfig)
  }

  if (rest.spec === undefined) throw new Error(`Missing required field "spec" for action "${action}"`)
  const loadedSpec = loadSpec(rest.spec)

  if (action === 'validate') {
    return {
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/eval',
      action: 'validate',
      task: loadedSpec.spec.task ?? null,
      valid: true,
      evaluatorCount: loadedSpec.spec.evaluators.length,
      evaluators: loadedSpec.spec.evaluators.map(e => ({
        id: e.id,
        type: e.type,
        required: e.required,
        ...(e.type === 'external' && { scope: e.scope })
      })),
      provenance: {
        specHash: loadedSpec.specHash,
        specPath: loadedSpec.specPath
      }
    }
  }

  if (rest.result === undefined) throw new Error(`Missing required field "result" for action "${action}"`)
  const result = readJsonInput(rest.result)

  if (action === 'evaluate') return evaluateRun(result, loadedSpec)
  return compareArms(result, loadedSpec)
}

const isMain = Boolean(process.argv[1] && existsSync(process.argv[1]) &&
  samePath(process.argv[1], fileURLToPath(import.meta.url)))
if (isMain) {
  try {
    const args = process.argv.slice(2)
    if (!args.length || args[0] === '--help' || args[0] === '-h') {
      console.log(help)
    } else if (args[0] === '--version' || args[0] === '-v') {
      console.log(pkg.version)
    } else {
      const req = parseArgs(args)
      const output = invoke(req)
      console.log(JSON.stringify(output))
      if (req.failOnError === true && hasEvaluationError(output)) {
        process.exitCode = 2
      }
    }
  } catch (error) {
    console.log(JSON.stringify({ schemaVersion: 1, producer: 'dsh-agent-rsi/eval', error: { message: error.message } }))
    process.exitCode = 1
  }
}
