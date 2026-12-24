import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { extractJudgeResources } from './cost.mjs'
import { matchGlob, resolveWorkspaceDiff } from './diff.mjs'

export const EVALUATOR_STATUSES = Object.freeze(['pass', 'fail', 'inconclusive', 'error', 'skipped'])
export const VERDICT_STATUSES = Object.freeze(['pass', 'fail', 'inconclusive', 'error'])
export const PAIRWISE_WINNERS = Object.freeze(['baseline', 'treatment', 'tie'])
export const PAIRWISE_RAW_WINNERS = Object.freeze(['A', 'B', 'tie'])

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const TAIL_MAX_BYTES = 4096
const RESOURCE_FIELDS = ['steps', 'modelCalls', 'toolCalls', 'toolErrors', 'durationMs']
const TREE_RESOURCE_FIELDS = ['steps', 'modelCalls', 'toolCalls', 'toolErrors']
const SUBAGENT_RESOURCE_FIELDS = ['count', 'activations', 'maxDepth', 'failed']
const USAGE_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']

const finiteOrNull = val => (typeof val === 'number' && Number.isFinite(val) ? val : null)

export function validateOptionalProject(value, label = 'project') {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${label}: expected non-empty string`)
  }
  return value.trim()
}

export function extractResources(result) {
  const out = {}
  for (const field of RESOURCE_FIELDS) {
    out[field] = finiteOrNull(result?.[field])
  }
  const usage = {}
  for (const field of USAGE_FIELDS) {
    usage[field] = finiteOrNull(result?.usage?.[field])
  }
  out.usage = usage
  if (result?.tree && typeof result.tree === 'object' && !Array.isArray(result.tree)) {
    const tree = {}
    for (const field of TREE_RESOURCE_FIELDS) tree[field] = finiteOrNull(result.tree[field])
    tree.usage = {}
    for (const field of USAGE_FIELDS) tree.usage[field] = finiteOrNull(result.tree.usage?.[field])
    out.tree = tree
  }
  if (result?.subagents && typeof result.subagents === 'object' && !Array.isArray(result.subagents)) {
    const subagents = {}
    for (const field of SUBAGENT_RESOURCE_FIELDS) subagents[field] = finiteOrNull(result.subagents[field])
    subagents.accountingComplete = typeof result.subagents.accountingComplete === 'boolean'
      ? result.subagents.accountingComplete : null
    subagents.concurrentWriters = typeof result.subagents.concurrentWriters === 'boolean'
      ? result.subagents.concurrentWriters : null
    out.subagents = subagents
  }
  return out
}

function tailUtf8(text, maxBytes = TAIL_MAX_BYTES) {
  if (!text) return ''
  const buf = Buffer.from(String(text), 'utf8')
  if (buf.length <= maxBytes) return buf.toString('utf8')
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

function summarizeIds(items, limit = 3) {
  const ids = items.map(i => i.id)
  if (ids.length <= limit) return ids.join(', ')
  return `${ids.slice(0, limit).join(', ')} (+${ids.length - limit} more)`
}

function formatAdvisoryNote(results) {
  const failed = results.filter(r => !r.required && (r.verdict.status === 'fail' || r.verdict.status === 'error'))
  if (!failed.length) return ''
  const label = failed.length === 1 ? 'advisory check' : 'advisory checks'
  return ` (${failed.length} ${label} did not pass: ${summarizeIds(failed)})`
}

const CLEAN_ENV_PASSTHROUGH_KEYS = [
  'PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'LANG', 'LC_ALL', 'TZ'
]

function buildCleanCommandEnv(explicitEnv = {}, scratchHome = null) {
  const clean = {}
  for (const key of CLEAN_ENV_PASSTHROUGH_KEYS) {
    if (typeof process.env[key] === 'string') clean[key] = process.env[key]
  }
  if (scratchHome) {
    clean.HOME = scratchHome
    clean.USERPROFILE = scratchHome
    clean.TMPDIR = scratchHome
    clean.TEMP = scratchHome
    clean.TMP = scratchHome
  }
  if (explicitEnv) Object.assign(clean, explicitEnv)
  return clean
}

function collectNodeRuntimeRoBinds() {
  const binds = new Set()
  const home = resolve(homedir())
  for (const candidate of [process.execPath, (() => { try { return (realpathSync.native ?? realpathSync)(process.execPath) } catch { return process.execPath } })()]) {
    if (typeof candidate !== 'string' || !candidate) continue
    const resolvedCandidate = resolve(candidate)
    const root = dirname(dirname(resolvedCandidate))
    if (!root || root === '/' || root.startsWith('/usr/') || root === '/usr' || root === '/bin') continue
    if (root === home || dirname(root) === '/home' || root === '/root') {
      const binDir = dirname(resolvedCandidate)
      if (binDir !== home && binDir !== '/root' && existsSync(binDir)) binds.add(binDir)
      continue
    }
    // Never bind broad /home, /root, /tmp, or /opt roots wholesale; only bind the specific Node runtime prefix.
    if (root === '/home' || root === '/tmp' || root === '/opt' || root === '/var') continue
    if (existsSync(root)) binds.add(root)
  }
  return [...binds]
}

function runBwrapSpawn(command, { isoReal, explicitEnv, timeout, allowNetwork = false }) {
  if (process.platform !== 'linux') {
    return {
      error: new Error(`Command sandbox "bwrap" is only supported on Linux (current platform: ${process.platform})`),
      status: null,
      signal: null,
      stdout: '',
      stderr: ''
    }
  }
  const nodeDir = dirname(resolve(process.execPath))
  const defaultPath = `/usr/local/bin:/usr/bin:/bin:${nodeDir}`
  const envMap = {
    PATH: defaultPath,
    HOME: '/tmp',
    TMPDIR: '/tmp',
    LANG: process.env.LANG || 'C.UTF-8',
    ...(explicitEnv ?? {})
  }

  const args = ['--die-with-parent', '--unshare-all']
  if (allowNetwork) args.push('--share-net')
  args.push('--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')

  const roCandidates = [
    '/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32',
    '/etc/alternatives', '/etc/ld.so.cache',
    ...(allowNetwork ? ['/etc/resolv.conf', '/etc/ssl', '/etc/ca-certificates'] : []),
    ...collectNodeRuntimeRoBinds()
  ]
  const mounted = new Set()
  for (const p of roCandidates) {
    if (!mounted.has(p) && existsSync(p)) {
      mounted.add(p)
      args.push('--ro-bind', p, p)
    }
  }
  args.push('--bind', isoReal, '/work', '--chdir', '/work')
  for (const [k, v] of Object.entries(envMap)) {
    args.push('--setenv', k, String(v))
  }
  if (typeof command === 'string') {
    args.push('--', '/bin/sh', '-c', command)
  } else {
    args.push('--', ...command)
  }
  return spawnSync('bwrap', args, {
    cwd: isoReal,
    timeout,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
}

function runSpawn(command, { cwd, env, fullEnv = null, timeout, input } = {}) {
  const mergedEnv = fullEnv ?? (env ? { ...process.env, ...env } : process.env)
  const common = {
    cwd,
    env: mergedEnv,
    timeout,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...(input !== undefined && { input })
  }
  if (typeof command === 'string') {
    return spawnSync(command, { ...common, shell: true })
  }
  return spawnSync(command[0], command.slice(1), { ...common, shell: false })
}

function maybeSkipByStatus(specItem, result) {
  if (!specItem.run_if_status) return null
  const actual = result?.status ?? null
  if (actual !== null && specItem.run_if_status.includes(actual)) return null
  return {
    verdict: {
      status: 'skipped',
      score: null,
      explain: `Skipped because result status ${JSON.stringify(actual)} is not in [${specItem.run_if_status.join(', ')}].`
    },
    evidence: { resultStatus: actual, runIfStatus: specItem.run_if_status }
  }
}

export function getByPath(obj, path) {
  const parts = String(path).split('.')
  let cur = obj
  for (const part of parts) {
    if (!part || FORBIDDEN_SEGMENTS.has(part)) return { found: false, value: undefined }
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, part)) {
      return { found: false, value: undefined }
    }
    cur = cur[part]
  }
  return { found: cur !== undefined, value: cur }
}

export function aggregateVerdict(results, { scoreFrom = null } = {}) {
  let score = null
  if (scoreFrom) {
    const source = results.find(r => r.id === scoreFrom)
    if (source && typeof source.verdict?.score === 'number' && Number.isFinite(source.verdict.score)) {
      score = source.verdict.score
    }
  }

  if (results.length === 0) {
    return { status: 'inconclusive', score, explain: 'No single-arm evaluators ran.' }
  }

  const gates = results.filter(r => r.required)
  const pool = gates.length > 0 ? gates : results
  const scopeLabel = gates.length > 0 ? 'required gate' : 'evaluator'
  const pluralLabel = gates.length > 0 ? 'required gates' : 'evaluators'

  const errored = pool.filter(r => r.verdict.status === 'error')
  if (errored.length > 0) {
    return {
      status: 'error',
      score,
      explain: `${errored.length} ${errored.length === 1 ? scopeLabel : pluralLabel} errored: ${summarizeIds(errored)}.`
    }
  }

  const failed = pool.filter(r => r.verdict.status === 'fail')
  if (failed.length > 0) {
    return {
      status: 'fail',
      score,
      explain: `${failed.length} ${failed.length === 1 ? scopeLabel : pluralLabel} failed: ${summarizeIds(failed)}.`
    }
  }

  const inconclusive = pool.filter(r => r.verdict.status === 'inconclusive')
  const skipped = pool.filter(r => r.verdict.status === 'skipped')
  if (gates.length > 0 && (inconclusive.length > 0 || skipped.length > 0)) {
    const affected = [...inconclusive, ...skipped]
    return {
      status: 'inconclusive',
      score,
      explain: `${affected.length} ${affected.length === 1 ? scopeLabel : pluralLabel} inconclusive or skipped: ${summarizeIds(affected)}.`
    }
  }
  if (gates.length === 0 && (inconclusive.length > 0 || (pool.length > 0 && skipped.length === pool.length))) {
    const affected = inconclusive.length > 0 ? inconclusive : skipped
    return {
      status: 'inconclusive',
      score,
      explain: `${affected.length} ${affected.length === 1 ? scopeLabel : pluralLabel} inconclusive or skipped: ${summarizeIds(affected)}.`
    }
  }

  const advisoryNote = gates.length > 0 ? formatAdvisoryNote(results) : ''
  return {
    status: 'pass',
    score,
    explain: `All ${pool.length} ${pool.length === 1 ? scopeLabel : pluralLabel} passed.${advisoryNote}`
  }
}

export function runMetricEvaluator(specItem, result) {
  const skipped = maybeSkipByStatus(specItem, result)
  if (skipped) return skipped

  const { found, value: actual } = getByPath(result, specItem.field)
  const checks = []
  let inconclusiveReason = null

  if (!found) {
    inconclusiveReason = `Field "${specItem.field}" is missing.`
  }

  if (!inconclusiveReason) {
    for (const [op, check] of [
      ['min', (a, b) => a >= b],
      ['max', (a, b) => a <= b],
      ['gt', (a, b) => a > b],
      ['lt', (a, b) => a < b]
    ]) {
      if (specItem[op] !== undefined) {
        if (typeof actual !== 'number' || !Number.isFinite(actual)) {
          inconclusiveReason = `Field "${specItem.field}" is ${JSON.stringify(actual)}, expected a finite number for ${op}.`
          break
        }
        const passed = check(actual, specItem[op])
        checks.push({ op, expected: specItem[op], passed })
      }
    }
  }

  if (!inconclusiveReason && Object.hasOwn(specItem, 'equals')) {
    checks.push({ op: 'equals', expected: specItem.equals, passed: actual === specItem.equals })
  }
  if (!inconclusiveReason && Object.hasOwn(specItem, 'not_equals')) {
    checks.push({ op: 'not_equals', expected: specItem.not_equals, passed: actual !== specItem.not_equals })
  }
  if (!inconclusiveReason && specItem.in !== undefined) {
    checks.push({ op: 'in', expected: specItem.in, passed: specItem.in.includes(actual) })
  }

  if (!inconclusiveReason && specItem.contains !== undefined) {
    if (typeof actual !== 'string') {
      inconclusiveReason = `Field "${specItem.field}" is ${JSON.stringify(actual)}, expected a string for contains.`
    } else {
      checks.push({ op: 'contains', expected: specItem.contains, passed: actual.includes(specItem.contains) })
    }
  }
  if (!inconclusiveReason && specItem.matches !== undefined) {
    if (typeof actual !== 'string') {
      inconclusiveReason = `Field "${specItem.field}" is ${JSON.stringify(actual)}, expected a string for matches.`
    } else {
      checks.push({ op: 'matches', expected: specItem.matches, passed: new RegExp(specItem.matches).test(actual) })
    }
  }

  if (inconclusiveReason) {
    return {
      verdict: { status: 'inconclusive', score: null, explain: inconclusiveReason },
      evidence: { field: specItem.field, actual: found ? actual : null, checks }
    }
  }

  const failed = checks.filter(c => !c.passed)
  const passed = failed.length === 0
  const explain = passed
    ? `${specItem.field}=${JSON.stringify(actual)} satisfied all ${checks.length} check(s).`
    : `${specItem.field}=${JSON.stringify(actual)} failed ${failed.map(c => `${c.op} ${JSON.stringify(c.expected)}`).join(', ')}.`

  return {
    verdict: { status: passed ? 'pass' : 'fail', score: passed ? 1 : 0, explain },
    evidence: { field: specItem.field, actual, checks }
  }
}

export function runDiffEvaluator(specItem, result, cachedDiff) {
  const skipped = maybeSkipByStatus(specItem, result)
  if (skipped) return skipped

  if (cachedDiff instanceof Error) {
    return {
      verdict: { status: 'error', score: null, explain: `Failed to compute workspace diff: ${cachedDiff.message}` },
      evidence: { error: cachedDiff.message }
    }
  }

  if (!cachedDiff) {
    return {
      verdict: {
        status: 'inconclusive',
        score: null,
        explain: 'Workspace diff unavailable (no workspaceDiff or readable Git cwd).'
      },
      evidence: { source: null, violations: [] }
    }
  }

  const allTouched = [...new Set([...cachedDiff.changedFiles, ...cachedDiff.addedFiles, ...cachedDiff.deletedFiles])].sort()
  const violations = []

  if (specItem.forbidden_paths) {
    for (const file of allTouched) {
      const matched = specItem.forbidden_paths.filter(p => matchGlob(file, p))
      if (matched.length) violations.push({ rule: 'forbidden_paths', file, patterns: matched })
    }
  }

  if (specItem.allowed_paths) {
    for (const file of allTouched) {
      if (!specItem.allowed_paths.some(p => matchGlob(file, p))) {
        violations.push({ rule: 'allowed_paths', file, patterns: specItem.allowed_paths })
      }
    }
  }

  if (specItem.required_paths) {
    for (const pattern of specItem.required_paths) {
      if (!allTouched.some(file => matchGlob(file, pattern))) {
        violations.push({ rule: 'required_paths', pattern })
      }
    }
  }

  if (specItem.max_files !== undefined && allTouched.length > specItem.max_files) {
    violations.push({ rule: 'max_files', actual: allTouched.length, max: specItem.max_files })
  }

  if (specItem.require_changes === true && allTouched.length === 0) {
    violations.push({ rule: 'require_changes', expected: true, actual: 0 })
  } else if (specItem.require_changes === false && allTouched.length > 0) {
    violations.push({ rule: 'require_changes', expected: false, actual: allTouched.length })
  }

  const passed = violations.length === 0
  const explain = passed
    ? `Workspace diff (${allTouched.length} file(s)) satisfied all constraints.`
    : `Workspace diff violated ${violations.length} rule(s): ${violations.slice(0, 3).map(v => v.rule + (v.file ? `(${v.file})` : v.pattern ? `(${v.pattern})` : '')).join(', ')}.`

  return {
    verdict: { status: passed ? 'pass' : 'fail', score: passed ? 1 : 0, explain },
    evidence: {
      source: cachedDiff.source,
      totalTouched: allTouched.length,
      changedFiles: cachedDiff.changedFiles,
      addedFiles: cachedDiff.addedFiles,
      deletedFiles: cachedDiff.deletedFiles,
      violations
    }
  }
}

export function runCommandEvaluator(specItem, result, { specDir = process.cwd() } = {}) {
  const skipped = maybeSkipByStatus(specItem, result)
  if (skipped) return skipped

  const sourceCwd = specItem.cwd === 'spec_dir'
    ? specDir
    : specItem.cwd
      ? resolve(specDir, specItem.cwd)
      : result?.cwd

  if (typeof sourceCwd !== 'string' || !sourceCwd || !existsSync(sourceCwd)) {
    return {
      verdict: { status: 'error', score: null, explain: `Working directory not found: ${sourceCwd ?? '(none)'}.` },
      evidence: { cwd: sourceCwd ?? null, isolated: specItem.isolate }
    }
  }

  const envSandbox = process.env.DSH_EVAL_COMMAND_SANDBOX
  const effectiveSandbox = specItem.sandbox
    ?? (envSandbox === 'bwrap' ? (specItem.isolate ? 'bwrap' : 'clean_env') : (envSandbox === 'clean_env' ? 'clean_env' : 'none'))

  if (effectiveSandbox === 'bwrap' && !specItem.isolate) {
    return {
      verdict: { status: 'error', score: null, explain: 'Command sandbox "bwrap" requires isolate: true.' },
      evidence: { isolated: specItem.isolate, sandbox: effectiveSandbox }
    }
  }

  let execCwd = sourceCwd
  let isoDir = null
  let scratchHome = null
  try {
    if (specItem.isolate) {
      isoDir = mkdtempSync(join(tmpdir(), 'dsh-eval-'))
      cpSync(sourceCwd, isoDir, { recursive: true })
      const isoReal = (realpathSync.native ?? realpathSync)(isoDir)
      if (specItem.overlay) {
        for (const entry of specItem.overlay) {
          const fromPath = resolve(specDir, entry.from)
          if (!existsSync(fromPath)) {
            throw new Error(`Overlay source not found: ${fromPath}`)
          }
          const toPath = resolve(isoReal, entry.to)
          const rel = relative(isoReal, toPath)
          if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
            throw new Error(`Overlay destination escapes isolated directory: ${entry.to}`)
          }
          mkdirSync(dirname(toPath), { recursive: true })
          cpSync(fromPath, toPath, { recursive: true, force: true })
        }
      }
      execCwd = isoReal
    }

    let res
    if (effectiveSandbox === 'bwrap') {
      res = runBwrapSpawn(specItem.command, {
        isoReal: execCwd,
        explicitEnv: specItem.env,
        timeout: specItem.timeout_ms,
        allowNetwork: Boolean(specItem.allow_network)
      })
    } else if (effectiveSandbox === 'clean_env') {
      scratchHome = mkdtempSync(join(tmpdir(), 'dsh-eval-home-'))
      res = runSpawn(specItem.command, {
        cwd: execCwd,
        fullEnv: buildCleanCommandEnv(specItem.env, scratchHome),
        timeout: specItem.timeout_ms
      })
    } else {
      res = runSpawn(specItem.command, {
        cwd: execCwd,
        env: specItem.env,
        timeout: specItem.timeout_ms
      })
    }

    const timedOut = Boolean(res.error?.code === 'ETIMEDOUT' || (res.signal && res.status === null))
    const stdoutTail = tailUtf8(res.stdout)
    const stderrTail = tailUtf8(res.stderr)

    if (res.error || res.signal) {
      const reason = timedOut
        ? `Command timed out after ${specItem.timeout_ms}ms.`
        : `Command failed to execute: ${res.error?.message ?? `signal ${res.signal}`}.`
      return {
        verdict: { status: 'error', score: null, explain: reason },
        evidence: {
          exitCode: res.status,
          expectedExitCode: specItem.expected_exit_code,
          timedOut,
          isolated: specItem.isolate,
          ...(effectiveSandbox !== 'none' && { sandbox: effectiveSandbox }),
          ...(res.signal && { signal: res.signal }),
          stdoutTail,
          stderrTail
        }
      }
    }

    if (effectiveSandbox === 'bwrap' && res.status !== 0 && /^\s*bwrap:/m.test(res.stderr ?? '')) {
      return {
        verdict: {
          status: 'error',
          score: null,
          explain: `Bubblewrap sandbox failed to launch: ${(res.stderr ?? '').trim().split(/\r?\n/)[0]}`
        },
        evidence: {
          exitCode: res.status,
          expectedExitCode: specItem.expected_exit_code,
          timedOut: false,
          isolated: specItem.isolate,
          sandbox: effectiveSandbox,
          stdoutTail,
          stderrTail
        }
      }
    }

    const reasons = []
    if (res.status !== specItem.expected_exit_code) {
      reasons.push(`exit code ${res.status} (expected ${specItem.expected_exit_code})`)
    }
    const fullStdout = res.stdout ?? ''
    if (specItem.stdout_contains !== undefined && !fullStdout.includes(specItem.stdout_contains)) {
      reasons.push(`stdout missing ${JSON.stringify(specItem.stdout_contains)}`)
    }
    if (specItem.stdout_matches !== undefined && !new RegExp(specItem.stdout_matches).test(fullStdout)) {
      reasons.push(`stdout did not match /${specItem.stdout_matches}/`)
    }

    const passed = reasons.length === 0
    return {
      verdict: {
        status: passed ? 'pass' : 'fail',
        score: passed ? 1 : 0,
        explain: passed
          ? `Command passed (exit code ${res.status}).`
          : `Command failed: ${reasons.join('; ')}.`
      },
      evidence: {
        exitCode: res.status,
        expectedExitCode: specItem.expected_exit_code,
        timedOut: false,
        isolated: specItem.isolate,
        ...(effectiveSandbox !== 'none' && { sandbox: effectiveSandbox }),
        stdoutTail,
        stderrTail
      }
    }
  } catch (err) {
    return {
      verdict: { status: 'error', score: null, explain: `Command setup failed: ${err.message}` },
      evidence: {
        isolated: specItem.isolate,
        ...(effectiveSandbox !== 'none' && { sandbox: effectiveSandbox }),
        error: err.message
      }
    }
  } finally {
    if (isoDir) rmSync(isoDir, { recursive: true, force: true })
    if (scratchHome) rmSync(scratchHome, { recursive: true, force: true })
  }
}

export function runExternalEvaluator(specItem, payload, { specDir = process.cwd() } = {}) {
  const res = runSpawn(specItem.command, {
    cwd: specDir,
    env: specItem.env,
    timeout: specItem.timeout_ms,
    input: JSON.stringify(payload)
  })

  const timedOut = Boolean(res.error?.code === 'ETIMEDOUT' || (res.signal && res.status === null))
  const stdoutTail = tailUtf8(res.stdout)
  const stderrTail = tailUtf8(res.stderr)

  if (res.error || res.signal) {
    const reason = timedOut
      ? `External evaluator timed out after ${specItem.timeout_ms}ms.`
      : `External evaluator failed to execute: ${res.error?.message ?? `signal ${res.signal}`}.`
    return {
      verdict: { status: 'error', score: null, explain: reason },
      evidence: { timedOut, exitCode: res.status, stdoutTail, stderrTail }
    }
  }

  if (res.status !== 0) {
    return {
      verdict: {
        status: 'error',
        score: null,
        explain: `External evaluator exited with code ${res.status}.`
      },
      evidence: { timedOut: false, exitCode: res.status, stdoutTail, stderrTail }
    }
  }

  let parsed
  try {
    parsed = JSON.parse((res.stdout ?? '').replace(/^\uFEFF/, ''))
  } catch (err) {
    return {
      verdict: {
        status: 'error',
        score: null,
        explain: `External evaluator returned invalid JSON: ${err.message}`
      },
      evidence: { stdoutTail, stderrTail }
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      verdict: { status: 'error', score: null, explain: 'External evaluator output must be a JSON object.' },
      evidence: { stdoutTail, stderrTail }
    }
  }

  if (parsed.status !== undefined) {
    if (!EVALUATOR_STATUSES.includes(parsed.status)) {
      return {
        verdict: {
          status: 'error',
          score: null,
          explain: `External evaluator returned invalid status ${JSON.stringify(parsed.status)}.`
        },
        evidence: { stdoutTail, stderrTail }
      }
    }
  } else if (specItem.min_score === undefined) {
    return {
      verdict: {
        status: 'error',
        score: null,
        explain: `External evaluator returned invalid status ${JSON.stringify(parsed.status)}.`
      },
      evidence: { stdoutTail, stderrTail }
    }
  }

  if (typeof parsed.explain !== 'string' || !parsed.explain.trim()) {
    return {
      verdict: { status: 'error', score: null, explain: 'External evaluator must return a non-empty explain string.' },
      evidence: { stdoutTail, stderrTail }
    }
  }

  const score = parsed.score === undefined || parsed.score === null ? null : parsed.score
  if (score !== null && (typeof score !== 'number' || !Number.isFinite(score))) {
    return {
      verdict: { status: 'error', score: null, explain: 'External evaluator score must be a finite number or null.' },
      evidence: { stdoutTail, stderrTail }
    }
  }

  if (specItem.scope === 'pairwise' && parsed.winner !== undefined && !PAIRWISE_RAW_WINNERS.includes(parsed.winner)) {
    return {
      verdict: {
        status: 'error',
        score: null,
        explain: `External pairwise evaluator returned invalid winner ${JSON.stringify(parsed.winner)}.`
      },
      evidence: { stdoutTail, stderrTail }
    }
  }

  let status = parsed.status
  let explain = parsed.explain
  if (specItem.min_score !== undefined && !['error', 'inconclusive', 'skipped'].includes(parsed.status)) {
    if (score === null) {
      status = 'inconclusive'
      explain = `${explain} (numeric score required for min_score ${specItem.min_score})`
    } else if (score >= specItem.min_score) {
      status = 'pass'
    } else {
      status = 'fail'
      if (parsed.status === undefined || parsed.status === 'pass') {
        explain = `${explain} (score ${score} < min_score ${specItem.min_score})`
      }
    }
  }

  return {
    verdict: { status, score, explain },
    ...(specItem.scope === 'pairwise' && parsed.winner !== undefined && { winner: parsed.winner }),
    evidence: parsed.evidence && typeof parsed.evidence === 'object' ? parsed.evidence : {}
  }
}

export function evaluateRun(result, loadedSpec) {
  const { spec, specDir, specHash, specPath } = loadedSpec
  const startedAll = Date.now()
  let cachedDiff
  let diffResolved = false

  const getDiff = () => {
    if (!diffResolved) {
      diffResolved = true
      try {
        cachedDiff = resolveWorkspaceDiff(result)
      } catch (err) {
        cachedDiff = err
      }
    }
    return cachedDiff
  }

  const singleEvaluators = spec.evaluators.filter(e => !(e.type === 'external' && e.scope === 'pairwise'))
  const evaluatorResults = []

  for (const item of singleEvaluators) {
    const started = Date.now()
    let outcome
    if (item.type === 'metric') {
      outcome = runMetricEvaluator(item, result)
    } else if (item.type === 'diff') {
      outcome = runDiffEvaluator(item, result, getDiff())
    } else if (item.type === 'command') {
      outcome = runCommandEvaluator(item, result, { specDir })
    } else {
      const skipped = maybeSkipByStatus(item, result)
      if (skipped) {
        outcome = skipped
      } else {
        const diff = getDiff()
        outcome = runExternalEvaluator(item, {
          schemaVersion: 1,
          scope: 'single',
          task: spec.task ?? null,
          specDir,
          evaluator: { id: item.id, config: item.config },
          result,
          workspaceDiff: diff instanceof Error ? null : diff
        }, { specDir })
      }
    }

    evaluatorResults.push({
      id: item.id,
      type: item.type,
      required: item.required,
      durationMs: Date.now() - started,
      verdict: outcome.verdict,
      evidence: outcome.evidence
    })
  }

  const project = validateOptionalProject(result?.project, 'result.project')
  const verdict = aggregateVerdict(evaluatorResults, { scoreFrom: spec.score_from ?? null })
  const judgeResources = extractJudgeResources(evaluatorResults)
  const rawModel = typeof result?.model?.model === 'string'
    ? result.model.model
    : (typeof result?.model === 'string' ? result.model : null)
  return {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/eval',
    action: 'evaluate',
    ...(project !== null && { project }),
    task: spec.task ?? null,
    verdict,
    evaluators: evaluatorResults,
    resources: extractResources(result),
    ...(judgeResources && { judgeResources }),
    provenance: {
      specHash,
      specPath,
      resultId: result?.id ?? null,
      resultStatus: result?.status ?? null,
      ...(rawModel && { resultModel: rawModel }),
      durationMs: Date.now() - startedAll
    }
  }
}
