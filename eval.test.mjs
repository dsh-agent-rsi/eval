import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  aggregateResults,
  aggregateVerdict,
  compareArms,
  evaluateNoiseGate,
  evaluateRun,
  exactOneSidedMcNemar,
  getByPath,
  loadAggregateConfig,
  loadSpec,
  matchGlob,
  resolveWorkspaceDiff,
  summarizeBinary,
  summarizeNumeric,
  validateAggregateConfig,
  validateSpec,
  wilsonInterval
} from './index.mjs'

const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url))

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-eval-test-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function initGitRepo(dir, files = {}) {
  const git = (...args) => execFileSync('git', [
    '-c', 'core.autocrlf=false',
    '-c', 'commit.gpgSign=false',
    ...args
  ], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@localhost',
      GIT_COMMITTER_EMAIL: 'test@localhost'
    }
  })
  git('init', '-q')
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  return {
    git,
    headTree: git('rev-parse', 'HEAD^{tree}').trim(),
    headCommit: git('rev-parse', 'HEAD').trim()
  }
}

function runCli(args, { input, cwd } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    input,
    encoding: 'utf8'
  })
}

test('spec validation enforces schema, uniqueness, regex, and overlay rules', () => {
  const valid = validateSpec({
    version: 1,
    task: 'demo',
    score_from: 'budget',
    evaluators: [
      { id: 'budget', type: 'metric', field: 'usage.outputTokens', max: 1000, required: true }
    ]
  })
  assert.equal(valid.version, 1)
  assert.equal(valid.score_from, 'budget')

  // Reject wrong version
  assert.throws(() => validateSpec({ version: 2, evaluators: [{ id: 'a', type: 'metric', field: 'x', min: 0 }] }), /version/)
  // Reject unknown top-level key
  assert.throws(() => validateSpec({ version: 1, extra: true, evaluators: [{ id: 'a', type: 'metric', field: 'x', min: 0 }] }), /Unknown spec key/)
  // Reject duplicate IDs
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [
      { id: 'dup', type: 'metric', field: 'a', min: 1 },
      { id: 'dup', type: 'metric', field: 'b', min: 1 }
    ]
  }), /Duplicate/)
  // Reject unknown score_from
  assert.throws(() => validateSpec({
    version: 1,
    score_from: 'missing',
    evaluators: [{ id: 'a', type: 'metric', field: 'x', min: 1 }]
  }), /score_from/)
  // Reject invalid regex
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 're', type: 'metric', field: 'finalText', matches: '[unclosed' }]
  }), /Invalid regex/)
  // Reject overlay without isolate
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'cmd', type: 'command', command: 'echo ok', overlay: [{ from: 'a', to: 'b' }] }]
  }), /overlay requires isolate/)
  // Reject overlay traversal (POSIX and Windows separators)
  for (const badTo of ['../escape', '..\\escape', 'a/../../escape', 'a\\..\\..\\escape']) {
    assert.throws(() => validateSpec({
      version: 1,
      evaluators: [{ id: 'cmd', type: 'command', command: 'echo ok', isolate: true, overlay: [{ from: 'a', to: badTo }] }]
    }), /traversal/, `expected traversal rejection for ${badTo}`)
  }
  // Reject swap_order on single external evaluator
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'ext', type: 'external', command: 'node x.mjs', swap_order: true }]
  }), /pairwise/)
  // Reject min_score on pairwise external evaluator
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'ext', type: 'external', scope: 'pairwise', command: 'node x.mjs', min_score: 0.8 }]
  }), /single/)
  // Reject expose_fields on single external evaluator or prototype segment
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'ext', type: 'external', command: 'node x.mjs', expose_fields: ['steps'] }]
  }), /pairwise/)
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'ext', type: 'external', scope: 'pairwise', command: 'node x.mjs', expose_fields: ['__proto__.x'] }]
  }), /expose_fields path/)
  // Reject expose_evaluator_explain on single scope or non-boolean value
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'ext', type: 'external', command: 'node x.mjs', expose_evaluator_explain: true }]
  }), /pairwise/)
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'ext', type: 'external', scope: 'pairwise', command: 'node x.mjs', expose_evaluator_explain: 'yes' }]
  }), /boolean/)
  // Reject prototype path segments
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'proto', type: 'metric', field: '__proto__.polluted', equals: null }]
  }), /Invalid field path/)
  // Reject unknown evaluator key
  assert.throws(() => validateSpec({
    version: 1,
    evaluators: [{ id: 'm', type: 'metric', field: 'steps', maxx: 5 }]
  }), /Unknown evaluator "m" key: maxx/)
})

test('loadSpec parses YAML and produces deterministic specHash', () => {
  withTempDir(dir => {
    const file = join(dir, 'eval.yaml')
    writeFileSync(file, [
      'version: 1',
      'task: t1',
      'evaluators:',
      '  - id: ok-status',
      '    type: metric',
      '    field: status',
      '    equals: completed',
      '    required: true'
    ].join('\n'), 'utf8')
    const a = loadSpec(file)
    const b = loadSpec({
      evaluators: [{ required: true, equals: 'completed', field: 'status', type: 'metric', id: 'ok-status' }],
      task: 't1',
      version: 1
    })
    assert.equal(a.specHash, b.specHash)
    assert.equal(a.specPath, file)
    assert.equal(b.specPath, null)
  })
})

test('matchGlob handles **, *, ?, exact paths, and regex metacharacters', () => {
  assert.equal(matchGlob('tests/a.js', 'tests/**'), true)
  assert.equal(matchGlob('tests/sub/b.test.js', 'tests/**'), true)
  assert.equal(matchGlob('tests-other/a.js', 'tests/**'), false)
  assert.equal(matchGlob('foo.js', '**/foo.js'), true)
  assert.equal(matchGlob('a/b/foo.js', '**/foo.js'), true)
  assert.equal(matchGlob('src/x/y/a.test.js', 'src/**/*.test.js'), true)
  assert.equal(matchGlob('src/a.test.js', 'src/**/*.test.js'), true)
  assert.equal(matchGlob('README.md', '*.md'), true)
  assert.equal(matchGlob('docs/README.md', '*.md'), false)
  assert.equal(matchGlob('a/b1.txt', 'a/b?.txt'), true)
  assert.equal(matchGlob('a/b12.txt', 'a/b?.txt'), false)
  assert.equal(matchGlob('file+1.(v2).ts', 'file+1.(v2).ts'), true)
  assert.equal(matchGlob('file11.(v2).ts', 'file+1.(v2).ts'), false)
})

test('getByPath forbids prototype traversal and returns found flags accurately', () => {
  assert.deepEqual(getByPath({ a: { b: null } }, 'a.b'), { found: true, value: null })
  assert.deepEqual(getByPath({ a: { b: 0 } }, 'a.b'), { found: true, value: 0 })
  assert.deepEqual(getByPath({ a: {} }, 'a.b'), { found: false, value: undefined })
  assert.deepEqual(getByPath({ a: {} }, 'a.__proto__'), { found: false, value: undefined })
  assert.deepEqual(getByPath({ a: {} }, 'constructor.name'), { found: false, value: undefined })
})

test('metric evaluator treats null/missing numeric fields as inconclusive, never 0', () => {
  const loaded = loadSpec({
    version: 1,
    evaluators: [
      { id: 'tokens', type: 'metric', field: 'usage.outputTokens', max: 500, required: true },
      { id: 'status-ok', type: 'metric', field: 'status', in: ['completed'] },
      { id: 'text-match', type: 'metric', field: 'finalText', contains: 'fixed', matches: '^fixed\\b' },
      { id: 'explicit-null', type: 'metric', field: 'error', equals: null },
      { id: 'non-zero', type: 'metric', field: 'toolErrors', lt: 2, gt: -1, min: 0 }
    ]
  })

  const nullRun = evaluateRun({
    id: 'r1',
    status: 'completed',
    toolErrors: 0,
    error: null,
    finalText: 'fixed login bug',
    usage: { outputTokens: null }
  }, loaded)

  assert.equal(nullRun.verdict.status, 'inconclusive')
  const byId = Object.fromEntries(nullRun.evaluators.map(e => [e.id, e]))
  assert.equal(byId.tokens.verdict.status, 'inconclusive')
  assert.equal(byId.tokens.verdict.score, null)
  assert.equal(byId['status-ok'].verdict.status, 'pass')
  assert.equal(byId['text-match'].verdict.status, 'pass')
  assert.equal(byId['explicit-null'].verdict.status, 'pass')
  assert.equal(byId['non-zero'].verdict.status, 'pass')

  // Boundary: 500 <= 500 passes, 501 fails
  const passRun = evaluateRun({ status: 'completed', toolErrors: 0, error: null, finalText: 'fixed it', usage: { outputTokens: 500 } }, loaded)
  assert.equal(passRun.verdict.status, 'pass')
  const failRun = evaluateRun({ status: 'completed', toolErrors: 0, error: null, finalText: 'fixed it', usage: { outputTokens: 501 } }, loaded)
  assert.equal(failRun.verdict.status, 'fail')
})

test('run_if_status skips evaluator when status does not match', () => {
  const loaded = loadSpec({
    version: 1,
    evaluators: [
      { id: 'only-complete', type: 'metric', field: 'steps', max: 5, run_if_status: ['completed'], required: true }
    ]
  })
  const out = evaluateRun({ status: 'step_limit', steps: 10 }, loaded)
  assert.equal(out.evaluators[0].verdict.status, 'skipped')
  assert.equal(out.verdict.status, 'inconclusive')
})

test('diff evaluator uses precomputed workspaceDiff and flags forbidden/allowed/required/max_files', () => {
  const loaded = loadSpec({
    version: 1,
    evaluators: [
      {
        id: 'constraints',
        type: 'diff',
        required: true,
        forbidden_paths: ['tests/**'],
        allowed_paths: ['src/**', 'tests/**'],
        required_paths: ['src/*.js'],
        max_files: 2,
        require_changes: true
      }
    ]
  })

  const good = evaluateRun({
    workspaceDiff: { changedFiles: ['src/app.js'], addedFiles: [], deletedFiles: [] }
  }, loaded)
  assert.equal(good.verdict.status, 'pass')
  assert.equal(good.evaluators[0].evidence.source, 'result')

  const bad = evaluateRun({
    workspaceDiff: { changedFiles: ['tests/a.js', 'docs/x.md'], addedFiles: ['src/sub/new.js'], deletedFiles: [] }
  }, loaded)
  assert.equal(bad.verdict.status, 'fail')
  const rules = bad.evaluators[0].evidence.violations.map(v => v.rule)
  assert.ok(rules.includes('forbidden_paths'))
  assert.ok(rules.includes('allowed_paths'))
  assert.ok(rules.includes('required_paths'))
  assert.ok(rules.includes('max_files'))

  // Missing diff returns inconclusive
  const missing = evaluateRun({ status: 'completed' }, loaded)
  assert.equal(missing.verdict.status, 'inconclusive')
})

test('diff evaluator detects committed edits and untracked files via isolated git fallback', () => {
  withTempDir(dir => {
    const repo = initGitRepo(dir, { 'src/app.js': 'export const x = 1\n', 'tests/app.test.js': 'ok\n' })
    // Agent commits an edit to tests/ and adds an untracked file in src/
    writeFileSync(join(dir, 'tests/app.test.js'), 'tampered\n', 'utf8')
    repo.git('add', 'tests/app.test.js')
    repo.git('commit', '-q', '-m', 'agent edit')
    writeFileSync(join(dir, 'src/new.js'), 'export const y = 2\n', 'utf8')

    const diff = resolveWorkspaceDiff({ cwd: dir, snapshot: { tree: repo.headTree } })
    assert.equal(diff.source, 'git')
    assert.deepEqual(diff.changedFiles, ['tests/app.test.js'])
    assert.deepEqual(diff.addedFiles, ['src/new.js'])
    assert.deepEqual(diff.deletedFiles, [])
    assert.match(diff.stat, /tests\/app\.test\.js/)
    assert.match(diff.patch, /\+tampered/)
    assert.equal(diff.patchTruncated, false)

    const preDiff = resolveWorkspaceDiff({
      workspaceDiff: {
        changedFiles: ['src/app.js'],
        addedFiles: [],
        deletedFiles: [],
        stat: '1 file changed',
        patch: 'abcdefghij'
      }
    }, { maxPatchBytes: 4 })
    assert.equal(preDiff.source, 'result')
    assert.equal(preDiff.stat, '1 file changed')
    assert.equal(preDiff.patch, 'abcd')
    assert.equal(preDiff.patchTruncated, true)

    const loaded = loadSpec({
      version: 1,
      evaluators: [{ id: 'no-tests', type: 'diff', forbidden_paths: ['tests/**'], required: true }]
    })
    const out = evaluateRun({ cwd: dir, snapshot: { tree: repo.headTree } }, loaded)
    assert.equal(out.verdict.status, 'fail')
    assert.equal(out.evaluators[0].evidence.violations[0].file, 'tests/app.test.js')
    assert.equal(out.evaluators[0].evidence.patch, undefined)
  })
})

test('command evaluator supports isolate + overlay without mutating original cwd, plus stdout checks and timeouts', () => {
  withTempDir(dir => {
    const workDir = join(dir, 'work')
    const specDir = join(dir, 'spec')
    mkdirSync(workDir)
    mkdirSync(join(specDir, 'oracle'), { recursive: true })
    writeFileSync(join(workDir, 'test.mjs'), 'console.log("TAMPERED")\n', 'utf8')
    writeFileSync(join(specDir, 'oracle', 'test.mjs'), 'import fs from "node:fs"; fs.writeFileSync("dirty.txt","1"); console.log("ORACLE_OK:" + process.env.EVAL_FLAG)\n', 'utf8')

    const specFile = join(specDir, 'eval.yaml')
    writeFileSync(specFile, JSON.stringify({
      version: 1,
      evaluators: [
        {
          id: 'oracle-test',
          type: 'command',
          command: [process.execPath, 'tests/test.mjs'],
          isolate: true,
          overlay: [{ from: 'oracle/test.mjs', to: 'tests/test.mjs' }],
          env: { EVAL_FLAG: 'YES' },
          stdout_contains: 'ORACLE_OK:YES',
          stdout_matches: 'ORACLE_OK:\\w+',
          required: true
        },
        {
          id: 'timeout-check',
          type: 'command',
          command: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
          timeout_ms: 100
        }
      ]
    }), 'utf8')

    const loaded = loadSpec(specFile)
    const out = evaluateRun({ cwd: workDir }, loaded)
    // Original workdir must remain untouched
    assert.equal(existsSync(join(workDir, 'dirty.txt')), false)
    assert.equal(existsSync(join(workDir, 'tests')), false)
    assert.equal(readFileSync(join(workDir, 'test.mjs'), 'utf8'), 'console.log("TAMPERED")\n')

    const oracle = out.evaluators.find(e => e.id === 'oracle-test')
    assert.equal(oracle.verdict.status, 'pass')
    assert.equal(oracle.evidence.isolated, true)

    const timeout = out.evaluators.find(e => e.id === 'timeout-check')
    assert.equal(timeout.verdict.status, 'error')
    assert.equal(timeout.evidence.timedOut, true)

    // Required gate passed even though advisory timeout errored
    assert.equal(out.verdict.status, 'pass')
    assert.match(out.verdict.explain, /advisory check did not pass: timeout-check/)
  })
})

test('external evaluator passes specDir and workspaceDiff.patch, supports min_score, and runs blind pairwise swap_order checks', () => {
  withTempDir(dir => {
    const singleOk = join(dir, 'single-ok.mjs')
    writeFileSync(singleOk, `
      import { readFileSync } from 'node:fs'
      const req = JSON.parse(readFileSync(0, 'utf8'))
      console.log(JSON.stringify({
        status: req.result.finalText.includes('good') ? 'pass' : 'fail',
        score: req.result.finalText.includes('good') ? 0.9 : 0.2,
        explain: 'judge checked finalText',
        evidence: {
          task: req.task,
          hasSpecDir: typeof req.specDir === 'string' && req.specDir.length > 0,
          patch: req.workspaceDiff?.patch ?? null
        }
      }))
    `, 'utf8')

    const scoreOnly = join(dir, 'score-only.mjs')
    writeFileSync(scoreOnly, `
      import { readFileSync } from 'node:fs'
      const req = JSON.parse(readFileSync(0, 'utf8'))
      if (req.result.mode === 'null') {
        console.log(JSON.stringify({ score: null, explain: 'no score produced' }))
      } else if (req.result.mode === 'error') {
        console.log(JSON.stringify({ status: 'error', score: 0.1, explain: 'judge outage' }))
      } else if (req.result.mode === 'low-pass') {
        console.log(JSON.stringify({ status: 'pass', score: 0.5, explain: 'plugin thought ok' }))
      } else {
        console.log(JSON.stringify({ score: req.result.score, explain: 'scored only' }))
      }
    `, 'utf8')

    const badJson = join(dir, 'bad-json.mjs')
    writeFileSync(badJson, 'console.log("not json")', 'utf8')

    const consistentPair = join(dir, 'pair-consistent.mjs')
    writeFileSync(consistentPair, `
      import { readFileSync } from 'node:fs'
      const req = JSON.parse(readFileSync(0, 'utf8'))
      const forbiddenKeys = ['name', 'variant', 'cwd', 'id', 'parent', 'model', 'replay', 'store', 'result', 'provenance']
      const leaked = Object.hasOwn(req, 'baseline') ||
        Object.hasOwn(req, 'treatment') ||
        forbiddenKeys.some(k => Object.hasOwn(req.candidateA, k) || Object.hasOwn(req.candidateB, k)) ||
        req.candidateA.evaluators.some(e => Object.hasOwn(e, 'evidence') || Object.hasOwn(e.verdict, 'explain')) ||
        req.candidateB.evaluators.some(e => Object.hasOwn(e, 'evidence') || Object.hasOwn(e.verdict, 'explain'))
      if (leaked) {
        console.log(JSON.stringify({ status: 'error', explain: 'identity leaked into blind pairwise payload' }))
        process.exit(0)
      }
      const aLen = req.candidateA.finalText.length
      const bLen = req.candidateB.finalText.length
      const winner = aLen < bLen ? 'A' : bLen < aLen ? 'B' : 'tie'
      console.log(JSON.stringify({
        status: 'pass',
        score: 1,
        winner,
        explain: 'shorter wins',
        evidence: {
          hasSpecDir: typeof req.specDir === 'string' && req.specDir.length > 0,
          hasPatchA: typeof req.candidateA.workspaceDiff?.patch === 'string',
          extraA: req.candidateA.extra ?? null
        }
      }))
    `, 'utf8')

    const biasedPair = join(dir, 'pair-biased.mjs')
    writeFileSync(biasedPair, `
      console.log(JSON.stringify({ status: 'pass', score: 1, winner: 'B', explain: 'always second' }))
    `, 'utf8')

    const loaded = loadSpec({
      version: 1,
      task: 'judge-demo',
      score_from: 'quality',
      evaluators: [
        { id: 'quality', type: 'external', command: [process.execPath, singleOk], required: true },
        { id: 'scored', type: 'external', command: [process.execPath, scoreOnly], min_score: 0.8 },
        { id: 'broken', type: 'external', command: [process.execPath, badJson] },
        { id: 'pair-ok', type: 'external', scope: 'pairwise', swap_order: true, expose_fields: ['steps'], command: [process.execPath, consistentPair] },
        { id: 'pair-bias', type: 'external', scope: 'pairwise', swap_order: true, command: [process.execPath, biasedPair] }
      ]
    })

    const single = evaluateRun({
      finalText: 'good concise answer',
      score: 0.85,
      workspaceDiff: { changedFiles: ['src/a.js'], addedFiles: [], deletedFiles: [], patch: '+fix' }
    }, loaded)
    assert.equal(single.verdict.status, 'pass')
    assert.equal(single.verdict.score, 0.9)
    const qualityRes = single.evaluators.find(e => e.id === 'quality')
    assert.equal(qualityRes.evidence.hasSpecDir, true)
    assert.equal(qualityRes.evidence.patch, '+fix')
    assert.equal(single.evaluators.find(e => e.id === 'scored').verdict.status, 'pass')
    assert.equal(single.evaluators.find(e => e.id === 'broken').verdict.status, 'error')

    // min_score edge cases
    const minSpec = loadSpec({
      version: 1,
      evaluators: [{ id: 's', type: 'external', command: [process.execPath, scoreOnly], min_score: 0.8, required: true }]
    })
    assert.equal(evaluateRun({ score: 0.8 }, minSpec).verdict.status, 'pass')
    const lowPass = evaluateRun({ mode: 'low-pass' }, minSpec)
    assert.equal(lowPass.verdict.status, 'fail')
    assert.match(lowPass.verdict.explain, /s/)
    assert.match(lowPass.evaluators[0].verdict.explain, /0\.5 < min_score 0\.8/)
    assert.equal(evaluateRun({ mode: 'null' }, minSpec).verdict.status, 'inconclusive')
    assert.equal(evaluateRun({ mode: 'error' }, minSpec).verdict.status, 'error')

    const cmp = compareArms({
      parent: 'sess-1',
      arms: [
        {
          id: 'child-base',
          parent: 'sess-1',
          cwd: '/tmp/replay/baseline',
          store: '/tmp/store',
          model: { id: 'm1' },
          replay: 'after_step',
          name: 'baseline',
          variant: { system: 'base' },
          status: 'completed',
          steps: 4,
          score: 0.85,
          finalText: 'good very verbose answer here',
          usage: { outputTokens: 200 },
          workspaceDiff: { changedFiles: ['a.js'], addedFiles: [], deletedFiles: [], patch: '+base' }
        },
        {
          id: 'child-var',
          parent: 'sess-1',
          cwd: '/tmp/replay/writer',
          store: '/tmp/store',
          model: { id: 'm2' },
          replay: 'injected_prompt',
          name: 'concise',
          variant: { system: 'short' },
          status: 'completed',
          steps: 2,
          score: 0.85,
          finalText: 'good short',
          usage: { outputTokens: null },
          workspaceDiff: { changedFiles: ['a.js'], addedFiles: [], deletedFiles: [], patch: '+short' }
        }
      ],
      comparison: { baseline: 'baseline' }
    }, loaded)

    assert.equal(cmp.verdict.status, 'pass')
    assert.equal(cmp.baseline, 'baseline')
    const delta = cmp.comparisons[0]
    assert.equal(delta.singleVerdict.status, 'pass')
    assert.equal(delta.pairwiseVerdict.status, 'inconclusive')
    assert.equal(delta.admissionVerdict.status, 'pass')
    assert.equal(delta.gateChange, 'maintained_pass')
    assert.equal(delta.resourceDeltas.steps, -2)
    assert.equal(delta.resourceDeltas.usage.outputTokens, null)
    const pairOk = delta.pairwise.find(p => p.id === 'pair-ok')
    assert.equal(pairOk.verdict.status, 'pass')
    assert.equal(pairOk.winner, 'treatment')
    assert.equal(pairOk.evidence.forward.evidence.hasSpecDir, true)
    assert.equal(pairOk.evidence.forward.evidence.hasPatchA, true)
    assert.deepEqual(pairOk.evidence.forward.evidence.extraA, { steps: 4 })
    const pairBias = delta.pairwise.find(p => p.id === 'pair-bias')
    assert.equal(pairBias.verdict.status, 'inconclusive')
    assert.equal(pairBias.winner, 'tie')
    assert.match(pairBias.verdict.explain, /Position-bias disagreement/)
    assert.ok(delta.pareto.betterOn.includes('pairwise:pair-ok'))
    assert.ok(delta.pareto.incomparableOn.includes('pairwise:pair-bias'))
    assert.equal(delta.pareto.relation, 'incomparable')
    assert.equal(delta.pareto.observedRelation, 'dominates')
  })
})

test('compareArms computes gateChange and Pareto relations accurately', () => {
  const loaded = loadSpec({
    version: 1,
    evaluators: [
      { id: 'ok', type: 'metric', field: 'status', equals: 'completed', required: true },
      { id: 'budget', type: 'metric', field: 'usage.outputTokens', max: 100 }
    ]
  })

  const cmp = compareArms({
    arms: [
      { name: 'base', status: 'completed', usage: { outputTokens: 150 } },
      { name: 'better', status: 'completed', usage: { outputTokens: 80 } },
      { name: 'regressed', status: 'incomplete', usage: { outputTokens: 50 } },
      { name: 'same', status: 'completed', usage: { outputTokens: 120 } }
    ]
  }, loaded)

  const byName = Object.fromEntries(cmp.comparisons.map(c => [c.name, c]))
  assert.equal(byName.better.gateChange, 'maintained_pass')
  assert.equal(byName.better.pareto.relation, 'dominates')
  assert.equal(byName.regressed.gateChange, 'regressed_from_pass')
  assert.equal(byName.regressed.pareto.relation, 'tradeoff')
  assert.equal(byName.same.pareto.relation, 'equal')
})

test('aggregateVerdict follows strict gate precedence', () => {
  const make = (id, status, required, score = null) => ({ id, required, verdict: { status, score, explain: status } })
  assert.equal(aggregateVerdict([make('a', 'fail', true), make('b', 'error', true)]).status, 'error')
  assert.equal(aggregateVerdict([make('a', 'fail', true), make('b', 'inconclusive', true)]).status, 'fail')
  assert.equal(aggregateVerdict([make('a', 'pass', true), make('b', 'skipped', true)]).status, 'inconclusive')
  assert.equal(aggregateVerdict([make('a', 'pass', true), make('b', 'fail', false)]).status, 'pass')
  // Without required gates, all evaluators form the pool
  assert.equal(aggregateVerdict([make('a', 'pass', false), make('b', 'fail', false)]).status, 'fail')
  assert.equal(aggregateVerdict([make('a', 'skipped', false)]).status, 'inconclusive')
  // Empty pool must never falsely pass
  assert.equal(aggregateVerdict([]).status, 'inconclusive')
})

test('regression: require_changes false, pairwise score_from, pairwise-only spec, and duplicate arm names', () => {
  // 1. require_changes: false enforces no edits
  const noEditSpec = loadSpec({
    version: 1,
    evaluators: [{ id: 'clean', type: 'diff', require_changes: false, required: true }]
  })
  assert.equal(evaluateRun({ workspaceDiff: { changedFiles: [], addedFiles: [], deletedFiles: [] } }, noEditSpec).verdict.status, 'pass')
  const dirty = evaluateRun({ workspaceDiff: { changedFiles: ['src/a.js'], addedFiles: [], deletedFiles: [] } }, noEditSpec)
  assert.equal(dirty.verdict.status, 'fail')
  assert.equal(dirty.evaluators[0].evidence.violations[0].rule, 'require_changes')
  assert.equal(dirty.evaluators[0].evidence.violations[0].expected, false)

  // 2. score_from cannot reference a pairwise evaluator
  assert.throws(() => validateSpec({
    version: 1,
    score_from: 'pw',
    evaluators: [{ id: 'pw', type: 'external', scope: 'pairwise', command: 'node x.mjs' }]
  }), /pairwise/)

  // 3. Pairwise-only spec: evaluateRun returns inconclusive; compareArms uses pairwise verdict
  withTempDir(dir => {
    const judge = join(dir, 'pw.mjs')
    writeFileSync(judge, 'console.log(JSON.stringify({ status: "pass", winner: "B", explain: "B better" }))', 'utf8')
    const pwOnly = loadSpec({
      version: 1,
      evaluators: [{ id: 'pw', type: 'external', scope: 'pairwise', command: [process.execPath, judge] }]
    })
    const evalOut = evaluateRun({ status: 'completed' }, pwOnly)
    assert.equal(evalOut.verdict.status, 'inconclusive')
    assert.equal(evalOut.verdict.explain, 'No single-arm evaluators ran.')
    const cmpOut = compareArms({
      arms: [
        { name: 'base', status: 'completed' },
        { name: 'var', status: 'completed' }
      ]
    }, pwOnly)
    assert.equal(cmpOut.verdict.status, 'pass')
  })

  // 4. Duplicate arm names throw
  assert.throws(() => compareArms({
    arms: [
      { name: 'dup', status: 'completed' },
      { name: 'dup', status: 'completed' }
    ]
  }, noEditSpec), /Duplicate arm name: dup/)
})

test('CLI supports validate, evaluate, compare, --result -, --json, and error reporting', () => {
  withTempDir(dir => {
    const specFile = join(dir, 'eval.yaml')
    const resultFile = join(dir, 'run.json')
    writeFileSync(specFile, 'version: 1\ntask: cli-test\nevaluators:\n  - id: st\n    type: metric\n    field: status\n    equals: completed\n    required: true\n', 'utf8')
    writeFileSync(resultFile, JSON.stringify({ id: 's1', status: 'completed' }), 'utf8')

    const v = runCli(['validate', '--spec', specFile])
    assert.equal(v.status, 0)
    const parsedV = JSON.parse(v.stdout)
    assert.equal(parsedV.producer, 'dsh-agent-rsi/eval')
    assert.equal(parsedV.valid, true)

    const e = runCli(['evaluate', '--result', resultFile, '--spec', specFile])
    assert.equal(e.status, 0)
    const parsedE = JSON.parse(e.stdout)
    assert.equal(parsedE.producer, 'dsh-agent-rsi/eval')
    assert.equal(parsedE.verdict.status, 'pass')

    const piped = runCli(['evaluate', '--result', '-', '--spec', specFile], {
      input: JSON.stringify({ id: 's2', status: 'step_limit' })
    })
    assert.equal(piped.status, 0)
    const parsedPiped = JSON.parse(piped.stdout)
    assert.equal(parsedPiped.producer, 'dsh-agent-rsi/eval')
    assert.equal(parsedPiped.verdict.status, 'fail')

    const viaJson = runCli(['--json'], {
      input: JSON.stringify({
        action: 'compare',
        spec: { version: 1, evaluators: [{ id: 'st', type: 'metric', field: 'status', equals: 'completed', required: true }] },
        result: {
          arms: [
            { name: 'base', status: 'incomplete' },
            { name: 'var', status: 'completed' }
          ]
        }
      })
    })
    assert.equal(viaJson.status, 0)
    const parsedCmp = JSON.parse(viaJson.stdout)
    assert.equal(parsedCmp.producer, 'dsh-agent-rsi/eval')
    assert.equal(parsedCmp.action, 'compare')
    assert.equal(parsedCmp.comparisons[0].gateChange, 'improved_to_pass')

    const bad = runCli(['unknown-action'])
    assert.equal(bad.status, 1)
    const badJson = JSON.parse(bad.stdout)
    assert.equal(badJson.schemaVersion, 1)
    assert.equal(badJson.producer, 'dsh-agent-rsi/eval')
    assert.match(badJson.error.message, /Unknown action/)
  })
})

test('regression: required pairwise gates block admission and top-level verdict', () => {
  withTempDir(dir => {
    const judge = join(dir, 'gate-judge.mjs')
    writeFileSync(judge, `
      import { readFileSync } from 'node:fs'
      const req = JSON.parse(readFileSync(0, 'utf8'))
      const ok = req.candidateB.finalText.includes('ACCEPT')
      console.log(JSON.stringify({
        status: ok ? 'pass' : 'fail',
        winner: ok ? 'B' : 'A',
        explain: ok ? 'Accepted' : 'Rejected'
      }))
    `, 'utf8')

    const spec = loadSpec({
      version: 1,
      evaluators: [
        { id: 'completed', type: 'metric', field: 'status', equals: 'completed', required: true },
        { id: 'judge', type: 'external', scope: 'pairwise', required: true, command: [process.execPath, judge] }
      ]
    })

    // All treatment arms fail required pairwise -> top-level verdict must fail
    const allFail = compareArms({
      arms: [
        { name: 'baseline', status: 'completed', finalText: 'base' },
        { name: 'writer', status: 'completed', finalText: 'reject-1' },
        { name: 'short', status: 'completed', finalText: 'reject-2' }
      ],
      comparison: { baseline: 'baseline' }
    }, spec)
    assert.equal(allFail.verdict.status, 'fail')
    for (const c of allFail.comparisons) {
      assert.equal(c.singleVerdict.status, 'pass')
      assert.equal(c.pairwiseVerdict.status, 'fail')
      assert.equal(c.admissionVerdict.status, 'fail')
      assert.equal(c.gateChange, 'regressed_from_pass')
    }

    // One treatment passes, one fails -> top-level pass listing only admitted arm
    const mixed = compareArms({
      arms: [
        { name: 'baseline', status: 'completed', finalText: 'base' },
        { name: 'rejected', status: 'completed', finalText: 'reject-1' },
        { name: 'accepted', status: 'completed', finalText: 'ACCEPT' }
      ],
      comparison: { baseline: 'baseline' }
    }, spec)
    assert.equal(mixed.verdict.status, 'pass')
    assert.match(mixed.verdict.explain, /1\/2 treatment arm\(s\) passed admission gates \(accepted\)/)
    const rej = mixed.comparisons.find(c => c.name === 'rejected')
    const acc = mixed.comparisons.find(c => c.name === 'accepted')
    assert.equal(rej.admissionVerdict.status, 'fail')
    assert.equal(acc.admissionVerdict.status, 'pass')
  })
})

test('regression: swap_order checks verdict status agreement and scoreDelta', () => {
  withTempDir(dir => {
    const judge = join(dir, 'swap-status.mjs')
    writeFileSync(judge, `
      import { readFileSync } from 'node:fs'
      const req = JSON.parse(readFileSync(0, 'utf8'))
      const mode = req.candidateA.finalText.startsWith('BASE:') ? 'forward' : 'reversed'
      const tag = mode === 'forward' ? req.candidateA.finalText.slice(5) : req.candidateB.finalText.slice(5)
      if (tag === 'inc') {
        const out = mode === 'forward'
          ? { status: 'pass', score: 0.9, winner: 'B', explain: 'fwd pass' }
          : { status: 'inconclusive', score: null, winner: 'A', explain: 'rev inc' }
        console.log(JSON.stringify(out))
      } else if (tag === 'diff') {
        const out = mode === 'forward'
          ? { status: 'pass', score: 0.9, winner: 'B', explain: 'fwd pass' }
          : { status: 'fail', score: 0.3, winner: 'A', explain: 'rev fail' }
        console.log(JSON.stringify(out))
      } else {
        const out = mode === 'forward'
          ? { status: 'pass', score: 0.9, winner: 'B', explain: 'fwd pass' }
          : { status: 'pass', score: 0.7, winner: 'A', explain: 'rev pass' }
        console.log(JSON.stringify(out))
      }
    `, 'utf8')

    const spec = loadSpec({
      version: 1,
      evaluators: [
        { id: 'pw', type: 'external', scope: 'pairwise', swap_order: true, required: true, command: [process.execPath, judge] }
      ]
    })

    const inc = compareArms({
      arms: [{ name: 'b', finalText: 'BASE:inc' }, { name: 't', finalText: 'T' }]
    }, spec)
    assert.equal(inc.comparisons[0].pairwise[0].verdict.status, 'inconclusive')
    assert.equal(inc.comparisons[0].pairwise[0].winner, 'tie')
    assert.equal(inc.comparisons[0].pairwise[0].evidence.winnerConsistent, true)
    assert.equal(inc.comparisons[0].pairwise[0].evidence.statusConsistent, false)
    assert.equal(inc.verdict.status, 'inconclusive')

    const diff = compareArms({
      arms: [{ name: 'b', finalText: 'BASE:diff' }, { name: 't', finalText: 'T' }]
    }, spec)
    assert.equal(diff.comparisons[0].pairwise[0].verdict.status, 'inconclusive')
    assert.equal(diff.comparisons[0].pairwise[0].winner, 'tie')
    assert.equal(diff.verdict.status, 'inconclusive')

    const ok = compareArms({
      arms: [{ name: 'b', finalText: 'BASE:ok' }, { name: 't', finalText: 'T' }]
    }, spec)
    const pw = ok.comparisons[0].pairwise[0]
    assert.equal(pw.verdict.status, 'pass')
    assert.equal(pw.winner, 'treatment')
    assert.ok(Math.abs(pw.verdict.score - 0.8) < 1e-9)
    assert.ok(Math.abs(pw.evidence.scoreDelta - 0.2) < 1e-9)
    assert.equal(ok.verdict.status, 'pass')
  })
})

test('regression: Pareto returns incomparable when dimensions are missing and explicit nonexistent baseline throws', () => {
  const spec = loadSpec({
    version: 1,
    evaluators: [
      { id: 'q', type: 'metric', field: 'quality', min: 1, required: true },
      { id: 'cost', type: 'metric', field: 'cost', min: 1, required: true }
    ]
  })
  const cmp = compareArms({
    arms: [
      { name: 'base', quality: 0, cost: 1 },
      { name: 'cand', quality: 1, cost: null }
    ]
  }, spec)
  const pareto = cmp.comparisons[0].pareto
  assert.equal(pareto.relation, 'incomparable')
  assert.equal(pareto.observedRelation, 'dominates')
  assert.ok(pareto.betterOn.includes('evaluator:q.status'))
  assert.ok(pareto.betterOn.includes('evaluator:q.score'))
  assert.ok(pareto.incomparableOn.includes('verdict.status'))
  assert.ok(pareto.incomparableOn.includes('evaluator:cost.status'))
  assert.ok(pareto.incomparableOn.includes('evaluator:cost.score'))

  assert.throws(() => compareArms({
    arms: [
      { name: 'a', quality: 1, cost: 1 },
      { name: 'b', quality: 1, cost: 1 }
    ],
    comparison: { baseline: 'nonexistent' }
  }, spec), /Baseline arm "nonexistent" not found/)
})

test('regression: pairwise run_if_status, blind verdict.explain stripping, and advisory pairwise errors', () => {
  withTempDir(dir => {
    // 1. Pairwise run_if_status skips without invoking external executable
    const marker = join(dir, 'called.txt')
    const skipJudge = join(dir, 'skip-judge.mjs')
    writeFileSync(skipJudge, `
      import { writeFileSync } from 'node:fs'
      writeFileSync(${JSON.stringify(marker)}, '1', 'utf8')
      console.log(JSON.stringify({ status: 'pass', winner: 'B', explain: 'should not run' }))
    `, 'utf8')

    const skipSpec = loadSpec({
      version: 1,
      evaluators: [
        { id: 'judge', type: 'external', scope: 'pairwise', required: true, run_if_status: ['aborted'], command: [process.execPath, skipJudge] }
      ]
    })
    const skipOut = compareArms({
      arms: [
        { name: 'baseline', status: 'completed' },
        { name: 'writer', status: 'completed' }
      ]
    }, skipSpec)
    assert.equal(existsSync(marker), false)
    assert.equal(skipOut.comparisons[0].pairwise[0].verdict.status, 'skipped')
    assert.equal(skipOut.comparisons[0].admissionVerdict.status, 'inconclusive')
    assert.equal(skipOut.verdict.status, 'inconclusive')

    // Also skip when only one arm matches run_if_status
    const oneMatchSpec = loadSpec({
      version: 1,
      evaluators: [
        { id: 'judge', type: 'external', scope: 'pairwise', required: true, run_if_status: ['completed'], command: [process.execPath, skipJudge] }
      ]
    })
    const oneMatchOut = compareArms({
      arms: [
        { name: 'baseline', status: 'completed' },
        { name: 'writer', status: 'step_limit' }
      ]
    }, oneMatchSpec)
    assert.equal(existsSync(marker), false)
    assert.equal(oneMatchOut.comparisons[0].pairwise[0].verdict.status, 'skipped')

    // 2. Blind verdict.explain stripped by default, exposed only when expose_evaluator_explain: true
    const explainSpy = join(dir, 'explain-spy.mjs')
    writeFileSync(explainSpy, `
      import { readFileSync } from 'node:fs'
      const req = JSON.parse(readFileSync(0, 'utf8'))
      console.log(JSON.stringify({
        status: 'pass',
        winner: 'tie',
        explain: 'inspected',
        evidence: {
          aExplains: req.candidateA.evaluators.map(e => e.verdict.explain ?? null),
          bExplains: req.candidateB.evaluators.map(e => e.verdict.explain ?? null),
          aHasExplainKey: req.candidateA.evaluators.some(e => Object.hasOwn(e.verdict, 'explain'))
        }
      }))
    `, 'utf8')

    const blindExplainSpec = loadSpec({
      version: 1,
      evaluators: [
        { id: 'st', type: 'metric', field: 'status', equals: 'completed', required: true },
        { id: 'nm', type: 'metric', field: 'name', in: ['baseline', 'writer'], required: false },
        { id: 'pw-default', type: 'external', scope: 'pairwise', command: [process.execPath, explainSpy] },
        { id: 'pw-expose', type: 'external', scope: 'pairwise', expose_evaluator_explain: true, command: [process.execPath, explainSpy] }
      ]
    })
    const explainOut = compareArms({
      arms: [
        { name: 'baseline', status: 'completed' },
        { name: 'writer', status: 'completed' }
      ]
    }, blindExplainSpec)
    const pwDefault = explainOut.comparisons[0].pairwise.find(p => p.id === 'pw-default')
    const pwExpose = explainOut.comparisons[0].pairwise.find(p => p.id === 'pw-expose')
    assert.equal(pwDefault.evidence.aHasExplainKey, false)
    assert.deepEqual(pwDefault.evidence.aExplains, [null, null])
    assert.equal(pwExpose.evidence.aHasExplainKey, true)
    assert.match(pwExpose.evidence.aExplains[1], /baseline/)
    assert.match(pwExpose.evidence.bExplains[1], /writer/)

    // 3. Advisory pairwise error does not turn top-level verdict into error; required pairwise error does
    const crashJudge = join(dir, 'crash-judge.mjs')
    writeFileSync(crashJudge, 'process.exit(1)', 'utf8')
    const advSpec = loadSpec({
      version: 1,
      evaluators: [
        { id: 'st', type: 'metric', field: 'status', equals: 'completed', required: true },
        { id: 'pw-adv', type: 'external', scope: 'pairwise', required: false, command: [process.execPath, crashJudge] }
      ]
    })
    const advOut = compareArms({
      arms: [
        { name: 'baseline', status: 'completed' },
        { name: 'writer', status: 'completed' }
      ]
    }, advSpec)
    assert.equal(advOut.comparisons[0].pairwiseVerdict.status, 'error')
    assert.equal(advOut.comparisons[0].admissionVerdict.status, 'pass')
    assert.equal(advOut.verdict.status, 'pass')
    assert.match(advOut.comparisons[0].admissionVerdict.explain, /pw-adv/)

    const reqSpec = loadSpec({
      version: 1,
      evaluators: [
        { id: 'st', type: 'metric', field: 'status', equals: 'completed', required: true },
        { id: 'pw-req', type: 'external', scope: 'pairwise', required: true, command: [process.execPath, crashJudge] }
      ]
    })
    const reqOut = compareArms({
      arms: [
        { name: 'baseline', status: 'completed' },
        { name: 'writer', status: 'completed' }
      ]
    }, reqSpec)
    assert.equal(reqOut.comparisons[0].admissionVerdict.status, 'error')
    assert.equal(reqOut.verdict.status, 'error')
  })
})

test('stats: Wilson interval, binary/numeric summaries, exact one-sided McNemar, and noise gates', () => {
  // Wilson interval stays non-degenerate at 0/5 and 5/5
  const w0 = wilsonInterval(0, 5)
  assert.equal(w0.low, 0)
  assert.ok(w0.high > 0.4 && w0.high < 0.5)
  const w5 = wilsonInterval(5, 5)
  assert.equal(w5.high, 1)
  assert.ok(w5.low > 0.5 && w5.low < 0.6)
  assert.equal(wilsonInterval(0, 0), null)

  // Binary summary separates error/inconclusive from decisive passRate
  const bin = summarizeBinary(['pass', 'pass', 'fail', 'error'])
  assert.equal(bin.total, 4)
  assert.equal(bin.decisive, 3)
  assert.ok(Math.abs(bin.passRate - 2 / 3) < 1e-9)
  assert.equal(bin.strictPassRate, 0.5)
  assert.equal(bin.flaky, true)
  assert.equal(bin.passAll, false)

  // Numeric summary handles missing values and outlier-robust MAD
  const single = summarizeNumeric([42, null, undefined])
  assert.equal(single.n, 1)
  assert.equal(single.missing, 2)
  assert.equal(single.sd, null)
  assert.equal(single.mad, null)
  const num = summarizeNumeric([10, 10, 11, 9, 100])
  assert.equal(num.n, 5)
  assert.equal(num.median, 10)
  assert.ok(num.mad < 2)
  assert.ok(num.sd > 35)

  // Exact one-sided McNemar boundaries
  const p5 = exactOneSidedMcNemar(5, 0, { alpha: 0.05 })
  assert.ok(Math.abs(p5.pValue - 1 / 32) < 1e-12)
  assert.equal(p5.significant, true)
  assert.equal(p5.status, 'pass')
  assert.equal(p5.minDiscordantForAlpha, 5)

  const p4 = exactOneSidedMcNemar(4, 0, { alpha: 0.05 })
  assert.ok(Math.abs(p4.pValue - 1 / 16) < 1e-12)
  assert.equal(p4.underpowered, true)
  assert.equal(p4.status, 'inconclusive')

  const p71 = exactOneSidedMcNemar(7, 1, { alpha: 0.05 })
  assert.ok(Math.abs(p71.pValue - 9 / 256) < 1e-12)
  assert.equal(p71.status, 'pass')

  const p61 = exactOneSidedMcNemar(6, 1, { alpha: 0.05 })
  assert.ok(Math.abs(p61.pValue - 8 / 128) < 1e-12)
  assert.equal(p61.underpowered, false)
  assert.equal(p61.status, 'fail')

  // Regressions (c > b) always fail even when discordant is small
  assert.equal(exactOneSidedMcNemar(0, 3, { alpha: 0.05 }).status, 'fail')
  const p00 = exactOneSidedMcNemar(0, 0, { alpha: 0.05 })
  assert.equal(p00.pValue, 1)
  assert.equal(p00.status, 'inconclusive')

  // Large discordant count must not overflow
  const pLarge = exactOneSidedMcNemar(100, 50, { alpha: 0.05 })
  assert.equal(Number.isFinite(pLarge.pValue), true)
  assert.ok(pLarge.pValue < 0.0001)
  assert.equal(pLarge.status, 'pass')

  // Noise gates: MAD/SD/SE, direction higher/lower, min_delta floor, min_repeats guard
  const baseNoisy = summarizeNumeric([0.48, 0.50, 0.52, 0.50])
  const smallGain = summarizeNumeric([0.50, 0.52, 0.54, 0.52])
  const bigGain = summarizeNumeric([0.68, 0.70, 0.72, 0.70])
  const ngSmall = evaluateNoiseGate(baseNoisy, smallGain, { id: 'g', metric: 'verdict.score', direction: 'higher', estimator: 'mad', multiplier: 2, min_repeats: 3 })
  assert.equal(ngSmall.verdict.status, 'fail')
  const ngBig = evaluateNoiseGate(baseNoisy, bigGain, { id: 'g', metric: 'verdict.score', direction: 'higher', estimator: 'mad', multiplier: 2, min_repeats: 3 })
  assert.equal(ngBig.verdict.status, 'pass')
  assert.equal(evaluateNoiseGate(summarizeNumeric([100, 100, 100]), summarizeNumeric([90, 90, 90]), {
    id: 'tok', metric: 'resources.usage.outputTokens', direction: 'lower', estimator: 'sd', multiplier: 2, min_delta: 20, min_repeats: 3
  }).verdict.status, 'fail')
  assert.equal(evaluateNoiseGate(summarizeNumeric([100, 105, 110]), summarizeNumeric([90, 92, 95]), {
    id: 'tok-se', metric: 'resources.usage.outputTokens', direction: 'lower', estimator: 'se', multiplier: 1.5, min_repeats: 3
  }).verdict.status, 'pass')
  assert.equal(evaluateNoiseGate(summarizeNumeric([0.5, 0.6]), summarizeNumeric([0.9, 0.9]), {
    id: 'low-n', metric: 'verdict.score', direction: 'higher', min_repeats: 3
  }).verdict.status, 'inconclusive')
})

test('aggregate: preserves replay v0.1.4 group/repeat/resources, prevents pseudo-replication, and evaluates multi-task gates', () => {
  // 1. compareArms preserves group/repeat/resources and keeps blind pairwise isolated
  withTempDir(dir => {
    const spy = join(dir, 'blind-spy.mjs')
    writeFileSync(spy, `
      import { readFileSync } from 'node:fs'
      const req = JSON.parse(readFileSync(0, 'utf8'))
      const leaked = ['group', 'repeat', 'resources'].some(k => Object.hasOwn(req.candidateA, k) || Object.hasOwn(req.candidateB, k))
      console.log(JSON.stringify({ status: leaked ? 'error' : 'pass', winner: 'tie', explain: leaked ? 'leaked' : 'ok' }))
    `, 'utf8')
    const spec = loadSpec({
      version: 1,
      task: 't-single',
      evaluators: [
        { id: 'ok', type: 'metric', field: 'status', equals: 'completed', required: true },
        { id: 'pw', type: 'external', scope: 'pairwise', command: [process.execPath, spy] }
      ]
    })
    const cmp = compareArms({
      arms: [
        { name: 'baseline-1', group: 'baseline', repeat: 1, status: 'incomplete', usage: { outputTokens: 100 } },
        { name: 'baseline-2', group: 'baseline', repeat: 2, status: 'incomplete', usage: { outputTokens: 110 } },
        { name: 'baseline-3', group: 'baseline', repeat: 3, status: 'incomplete', usage: { outputTokens: 105 } },
        { name: 'variant-1', group: 'variant', repeat: 1, status: 'completed', usage: { outputTokens: 60 } },
        { name: 'variant-2', group: 'variant', repeat: 2, status: 'completed', usage: { outputTokens: 62 } },
        { name: 'variant-3', group: 'variant', repeat: 3, status: 'completed', usage: { outputTokens: 58 } }
      ]
    }, spec)
    assert.equal(cmp.arms[0].group, 'baseline')
    assert.equal(cmp.arms[0].repeat, 1)
    assert.equal(cmp.arms[0].resources.usage.outputTokens, 100)
    assert.equal(cmp.comparisons[0].pairwise[0].verdict.status, 'pass')

    // 5 repeats on 1 task MUST be 1 paired task in McNemar (b=1, c=0 -> underpowered inconclusive), NOT 5 pairs!
    const aggOne = aggregateResults(cmp, loadAggregateConfig({
      version: 1,
      mcnemar: { alpha: 0.05, required: true }
    }))
    assert.equal(aggOne.taskCount, 1)
    assert.equal(aggOne.comparisons[0].mcnemar.pairedTasks, 1)
    assert.equal(aggOne.comparisons[0].mcnemar.b, 1)
    assert.equal(aggOne.comparisons[0].mcnemar.c, 0)
    assert.equal(aggOne.comparisons[0].mcnemar.status, 'inconclusive')
    assert.equal(aggOne.verdict.status, 'inconclusive')
  })

  // 2. Pure A/A single-group aggregate
  const aa = aggregateResults({
    action: 'compare',
    task: 'aa-task',
    baseline: 'baseline-1',
    arms: [
      { name: 'baseline-1', group: 'baseline', repeat: 1, verdict: { status: 'pass', score: 1 }, resources: { usage: { outputTokens: 100 } } },
      { name: 'baseline-2', group: 'baseline', repeat: 2, verdict: { status: 'fail', score: 0 }, resources: { usage: { outputTokens: 120 } } },
      { name: 'baseline-3', group: 'baseline', repeat: 3, verdict: { status: 'pass', score: 1 }, resources: { usage: { outputTokens: 110 } } }
    ]
  }, loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'no-flake', require_no_flaky: true, min_repeats: 3, required: true }]
  }))
  assert.equal(aa.comparisons.length, 0)
  assert.equal(aa.groups.baseline.binary.flaky, true)
  assert.equal(aa.verdict.status, 'fail')

  // 3. Multi-task benchmark (6 tasks x 3 repeats) with task_pass_rule, McNemar, noise_gate, reliability_gate
  const makeTask = (taskId, bStatuses, vStatuses, bToks, vToks) => ({
    action: 'compare',
    task: taskId,
    baseline: `${taskId}-b1`,
    arms: [
      ...bStatuses.map((s, i) => ({
        name: `${taskId}-b${i + 1}`, group: 'baseline', repeat: i + 1,
        verdict: { status: s, score: s === 'pass' ? 1 : 0 },
        resources: { usage: { outputTokens: bToks[i] } }
      })),
      ...vStatuses.map((s, i) => ({
        name: `${taskId}-v${i + 1}`, group: 'variant', repeat: i + 1,
        verdict: { status: s, score: s === 'pass' ? 1 : 0 },
        resources: { usage: { outputTokens: vToks[i] } }
      }))
    ]
  })
  const suite = [
    // 5 tasks where baseline fails and variant passes (under rule=all)
    ...[1, 2, 3, 4, 5].map(i => makeTask(`t${i}`, ['pass', 'fail', 'pass'], ['pass', 'pass', 'pass'], [100, 102, 98], [50, 52, 48])),
    // 1 task both pass
    makeTask('t6', ['pass', 'pass', 'pass'], ['pass', 'pass', 'pass'], [100, 101, 99], [50, 51, 49])
  ]
  const cfg = loadAggregateConfig({
    version: 1,
    baseline: 'baseline',
    task_pass_rule: 'all',
    mcnemar: { alpha: 0.05, required: true },
    noise_gates: [{ id: 'tokens', metric: 'resources.usage.outputTokens', direction: 'lower', estimator: 'mad', multiplier: 2, min_repeats: 3, required: true }],
    reliability_gates: [{ id: 'rel', min_pass_rate: 0.95, min_wilson_low: 0.8, require_no_flaky: true, min_repeats: 10, required: true }]
  })
  const aggAll = aggregateResults(suite, cfg)
  assert.equal(aggAll.taskCount, 6)
  assert.equal(aggAll.comparisons[0].mcnemar.b, 5)
  assert.equal(aggAll.comparisons[0].mcnemar.c, 0)
  assert.equal(aggAll.comparisons[0].mcnemar.bothPass, 1)
  assert.equal(aggAll.comparisons[0].mcnemar.status, 'pass')
  assert.equal(aggAll.verdict.status, 'pass')

  // Under rule=majority, tasks t1..t5 have baseline 2/3 pass -> b=0, bothPass=6 -> inconclusive
  const aggMaj = aggregateResults(suite, loadAggregateConfig({ version: 1, task_pass_rule: 'majority', mcnemar: { required: true } }))
  assert.equal(aggMaj.comparisons[0].mcnemar.b, 0)
  assert.equal(aggMaj.comparisons[0].mcnemar.bothPass, 6)
  assert.equal(aggMaj.verdict.status, 'inconclusive')

  // Nonexistent explicit baseline throws
  assert.throws(() => aggregateResults(suite, loadAggregateConfig({ version: 1, baseline: 'ghost' })), /not found/)
  assert.throws(() => aggregateResults({ baseline: 'ghost', tasks: suite }), /not found/)
  assert.throws(() => aggregateResults([suite[0], suite[0]]), /Duplicate taskId/)
  assert.throws(() => validateAggregateConfig({ version: 1, extra: 1 }), /Unknown aggregate config key/)
  assert.throws(() => validateAggregateConfig({ version: 1, reliability_gates: [{ id: 'empty' }] }), /at least one/)
})

test('CLI supports aggregate with piped array, optional YAML config, and --json', () => {
  withTempDir(dir => {
    const cfgFile = join(dir, 'agg.yaml')
    writeFileSync(cfgFile, [
      'version: 1',
      'mcnemar:',
      '  alpha: 0.05',
      '  required: true'
    ].join('\n'), 'utf8')
    const tasks = [1, 2, 3, 4, 5].map(i => ({
      action: 'compare',
      task: `task-${i}`,
      baseline: 'baseline',
      arms: [
        { name: 'baseline', verdict: { status: 'fail', score: 0 } },
        { name: 'variant', verdict: { status: 'pass', score: 1 } }
      ]
    }))
    const res = runCli(['aggregate', '--result', '-', '--config', cfgFile], { input: JSON.stringify(tasks) })
    assert.equal(res.status, 0, res.stdout)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.producer, 'dsh-agent-rsi/eval')
    assert.equal(parsed.action, 'aggregate')
    assert.equal(parsed.verdict.status, 'pass')
    assert.equal(parsed.comparisons[0].mcnemar.b, 5)
    assert.ok(parsed.provenance.configHash)

    // Without config via --json
    const noCfg = runCli(['--json'], {
      input: JSON.stringify({ action: 'aggregate', result: { runs: [{ task: 't', group: 'a', verdict: { status: 'pass', score: 1 } }] } })
    })
    assert.equal(noCfg.status, 0, noCfg.stdout)
    const parsedNoCfg = JSON.parse(noCfg.stdout)
    assert.equal(parsedNoCfg.verdict.status, 'pass')
    assert.equal(parsedNoCfg.provenance.configHash, null)
  })
})

test('release-notes script validates tag parity, extracts exact section, and appends compare link', async () => {
  const { buildReleaseNotes, extractSection, validateTagVersion } = await import('./scripts/release-notes.mjs')
  const sample = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '## [0.2.0] - 2026-12-25',
    '### Added',
    '- New feature B.',
    '',
    '## [0.1.0] - 2026-12-22',
    '### Added',
    '- Initial release A.',
    '',
    '## [0.0.1] - 2026-12-01',
    '',
    '[0.2.0]: https://github.com/dsh-agent-rsi/eval/compare/v0.1.0...v0.2.0'
  ].join('\n')

  assert.equal(extractSection(sample, '0.2.0'), '### Added\n- New feature B.')
  assert.equal(extractSection(sample, '0.1.0'), '### Added\n- Initial release A.')
  assert.throws(() => extractSection(sample, '0.0.1'), /empty/)
  assert.throws(() => extractSection(sample, '9.9.9'), /missing section/)

  assert.throws(() => validateTagVersion('0.2.0', '0.2.0'), /Invalid release tag/)
  assert.throws(() => validateTagVersion('v0.2.0', '0.1.0'), /does not match/)
  assert.equal(validateTagVersion('v0.2.0-rc.1', '0.2.0-rc.1').prerelease, true)

  const pkg = { version: '0.2.0', repository: { url: 'git+https://github.com/dsh-agent-rsi/eval.git' } }
  const withPrev = buildReleaseNotes({ tag: 'v0.2.0', pkg, changelogText: sample, prevTag: 'v0.1.0' })
  assert.match(withPrev.notes, /New feature B\./)
  assert.doesNotMatch(withPrev.notes, /Initial release A\./)
  assert.match(withPrev.notes, /\*\*Full Changelog\*\*: https:\/\/github\.com\/dsh-agent-rsi\/eval\/compare\/v0\.1\.0\.\.\.v0\.2\.0/)

  const first = buildReleaseNotes({ tag: 'v0.1.0', pkg: { ...pkg, version: '0.1.0' }, changelogText: sample, prevTag: null })
  assert.match(first.notes, /\*\*Full Changelog\*\*: https:\/\/github\.com\/dsh-agent-rsi\/eval\/commits\/v0\.1\.0/)
})

test('regression: aggregate audit fixes (pairwise admission, task/resultId dedup, majority error, single-group gates, paired noise, passRate unit, group flaky, McNemar dyadic boundary)', () => {
  // 1. P1: Required pairwise failure in compare MUST block aggregate (not overridden by single-arm pass)
  withTempDir(dir => {
    const rejectJudge = join(dir, 'reject-judge.mjs')
    writeFileSync(rejectJudge, `
      import { readFileSync } from 'node:fs'
      readFileSync(0, 'utf8')
      console.log(JSON.stringify({ status: 'fail', winner: 'A', explain: 'Rejected by required pairwise judge' }))
    `, 'utf8')
    const spec = loadSpec({
      version: 1,
      task: 'pw-gate-task',
      evaluators: [
        { id: 'done', type: 'metric', field: 'status', equals: 'completed', required: true },
        { id: 'judge', type: 'external', scope: 'pairwise', required: true, command: [process.execPath, rejectJudge] }
      ]
    })
    const cmp = compareArms({
      arms: [
        { name: 'baseline-1', group: 'baseline', repeat: 1, status: 'completed' },
        { name: 'baseline-2', group: 'baseline', repeat: 2, status: 'completed' },
        { name: 'variant-1', group: 'variant', repeat: 1, status: 'completed' },
        { name: 'variant-2', group: 'variant', repeat: 2, status: 'completed' }
      ]
    }, spec)
    assert.equal(cmp.verdict.status, 'fail')
    const aggNoCfg = aggregateResults(cmp)
    assert.equal(aggNoCfg.groups.baseline.binary.pass, 2)
    assert.equal(aggNoCfg.groups.variant.binary.fail, 2)
    assert.equal(aggNoCfg.groups.variant.binary.pass, 0)
    assert.equal(aggNoCfg.comparisons[0].mcnemar.c, 1)
    assert.equal(aggNoCfg.verdict.status, 'fail')
    const aggRel = aggregateResults(cmp, loadAggregateConfig({
      version: 1,
      reliability_gates: [{ id: 'rel', min_pass_rate: 0.9, min_repeats: 2, required: true }]
    }))
    assert.equal(aggRel.verdict.status, 'fail')
  })

  // 2. P1: Duplicating untagged compare results or reusing resultIds MUST throw
  const untagged = {
    action: 'compare',
    task: null,
    baseline: 'baseline',
    arms: [
      { name: 'baseline', verdict: { status: 'fail', score: 0 } },
      { name: 'variant', verdict: { status: 'pass', score: 1 } }
    ]
  }
  assert.throws(
    () => aggregateResults([untagged, untagged, untagged, untagged, untagged], loadAggregateConfig({ version: 1, mcnemar: { required: true } })),
    /explicit non-empty "taskId" or "task"/
  )
  assert.throws(
    () => aggregateResults([
      {
        action: 'compare', task: 't1', baseline: 'baseline',
        arms: [
          { name: 'baseline', resultId: 'run-dup-1', verdict: { status: 'fail', score: 0 } },
          { name: 'variant', resultId: 'run-v1', verdict: { status: 'pass', score: 1 } }
        ]
      },
      {
        action: 'compare', task: 't2', baseline: 'baseline',
        arms: [
          { name: 'baseline', resultId: 'run-dup-1', verdict: { status: 'fail', score: 0 } },
          { name: 'variant', resultId: 'run-v2', verdict: { status: 'pass', score: 1 } }
        ]
      }
    ]),
    /Duplicate resultId/
  )

  // 3. P1: majority rule MUST NOT count evaluator errors as task failure
  const errTasks = [1, 2, 3, 4, 5].map(i => ({
    action: 'compare',
    task: `err-t${i}`,
    baseline: 'b1',
    arms: [
      { name: 'b1', group: 'baseline', repeat: 1, verdict: { status: 'pass', score: 1 } },
      { name: 'b2', group: 'baseline', repeat: 2, verdict: { status: 'error', score: null } },
      { name: 'b3', group: 'baseline', repeat: 3, verdict: { status: 'error', score: null } },
      { name: 'v1', group: 'variant', repeat: 1, verdict: { status: 'pass', score: 1 } },
      { name: 'v2', group: 'variant', repeat: 2, verdict: { status: 'pass', score: 1 } },
      { name: 'v3', group: 'variant', repeat: 3, verdict: { status: 'pass', score: 1 } }
    ]
  }))
  const aggErr = aggregateResults(errTasks, loadAggregateConfig({
    version: 1,
    task_pass_rule: 'majority',
    mcnemar: { alpha: 0.05, required: true }
  }))
  assert.equal(aggErr.groups.baseline.perTask[0].taskOutcome, 'inconclusive')
  assert.equal(aggErr.comparisons[0].mcnemar.b, 0)
  assert.equal(aggErr.comparisons[0].mcnemar.excludedTasks, 5)
  assert.equal(aggErr.verdict.status, 'inconclusive')

  // 4. P1: Missing group collapsing into 1 group MUST NOT skip required comparison gates
  const collapsed = aggregateResults({
    runs: [
      { task: 't1', verdict: { status: 'pass', score: 1 }, resources: { usage: { outputTokens: 100 } } },
      { task: 't2', verdict: { status: 'pass', score: 1 }, resources: { usage: { outputTokens: 50 } } }
    ]
  }, loadAggregateConfig({
    version: 1,
    mcnemar: { alpha: 0.05, required: true },
    noise_gates: [{ id: 'tok', metric: 'resources.usage.outputTokens', direction: 'lower', required: true }]
  }))
  assert.equal(collapsed.comparisons.length, 0)
  assert.equal(collapsed.verdict.status, 'inconclusive')

  // 5. P1: Disjoint task sets (pairedTasks === 0) MUST NOT pass noise gates
  const disjoint = aggregateResults([
    { task: 'b-t1', arms: [{ name: 'b1', group: 'baseline', verdict: { status: 'pass', score: 0.5 }, resources: { usage: { outputTokens: 200 } } }] },
    { task: 'b-t2', arms: [{ name: 'b2', group: 'baseline', verdict: { status: 'pass', score: 0.5 }, resources: { usage: { outputTokens: 210 } } }] },
    { task: 'b-t3', arms: [{ name: 'b3', group: 'baseline', verdict: { status: 'pass', score: 0.5 }, resources: { usage: { outputTokens: 190 } } }] },
    { task: 'v-t1', arms: [{ name: 'v1', group: 'variant', verdict: { status: 'pass', score: 1.0 }, resources: { usage: { outputTokens: 20 } } }] },
    { task: 'v-t2', arms: [{ name: 'v2', group: 'variant', verdict: { status: 'pass', score: 1.0 }, resources: { usage: { outputTokens: 22 } } }] },
    { task: 'v-t3', arms: [{ name: 'v3', group: 'variant', verdict: { status: 'pass', score: 1.0 }, resources: { usage: { outputTokens: 18 } } }] }
  ], loadAggregateConfig({
    version: 1,
    baseline: 'baseline',
    noise_gates: [{ id: 'tok', metric: 'resources.usage.outputTokens', direction: 'lower', estimator: 'mad', multiplier: 2, min_repeats: 3, required: true }]
  }))
  assert.equal(disjoint.comparisons[0].mcnemar.pairedTasks, 0)
  assert.equal(disjoint.comparisons[0].gates[0].verdict.status, 'inconclusive')
  assert.equal(disjoint.verdict.status, 'inconclusive')

  // 6. P2: passRate noise gate uses decisive run-level sample unit consistently
  const singleTask5 = {
    action: 'compare',
    task: 'pr-task',
    baseline: 'b1',
    arms: [
      ...[1, 2, 3, 4, 5].map(r => ({ name: `b${r}`, group: 'baseline', repeat: r, verdict: { status: 'fail', score: 0 } })),
      ...[1, 2, 3, 4, 5].map(r => ({ name: `v${r}`, group: 'variant', repeat: r, verdict: { status: 'pass', score: 1 } }))
    ]
  }
  const aggPr = aggregateResults(singleTask5, loadAggregateConfig({
    version: 1,
    noise_gates: [{ id: 'pr', metric: 'passRate', direction: 'higher', estimator: 'se', multiplier: 2, min_delta: 0.2, min_repeats: 3, required: true }]
  }))
  assert.equal(aggPr.comparisons[0].gates[0].evidence.baselineN, 5)
  assert.equal(aggPr.comparisons[0].gates[0].evidence.treatmentN, 5)
  assert.equal(aggPr.comparisons[0].gates[0].verdict.status, 'pass')
  assert.equal(aggPr.verdict.status, 'pass')

  // 7. P2: Group flaky distinguishes deterministic cross-task differences from repeat flakiness
  const detCrossTask = [
    {
      action: 'compare', task: 'easy', baseline: 'b1',
      arms: [
        ...[1, 2, 3].map(r => ({ name: `b${r}`, group: 'baseline', repeat: r, verdict: { status: 'pass', score: 1 } })),
        ...[1, 2, 3].map(r => ({ name: `v${r}`, group: 'variant', repeat: r, verdict: { status: 'pass', score: 1 } }))
      ]
    },
    {
      action: 'compare', task: 'hard', baseline: 'b1',
      arms: [
        ...[1, 2, 3].map(r => ({ name: `b${r}`, group: 'baseline', repeat: r, verdict: { status: 'fail', score: 0 } })),
        ...[1, 2, 3].map(r => ({ name: `v${r}`, group: 'variant', repeat: r, verdict: { status: 'fail', score: 0 } }))
      ]
    }
  ]
  const aggDet = aggregateResults(detCrossTask, loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'stable', require_no_flaky: true, min_repeats: 3, required: true }]
  }))
  assert.equal(aggDet.groups.variant.flakyTasks, 0)
  assert.equal(aggDet.groups.variant.binary.flaky, false)
  assert.equal(aggDet.verdict.status, 'pass')

  // 8. P2: Exact dyadic boundary in McNemar (1/16 = 0.0625, 1/32 = 0.03125)
  const m16 = exactOneSidedMcNemar(4, 0, { alpha: 0.0625 })
  assert.equal(m16.pValue, 0.0625)
  assert.equal(m16.minDiscordantForAlpha, 4)
  assert.equal(m16.significant, true)
  assert.equal(m16.status, 'pass')
  const m32 = exactOneSidedMcNemar(5, 0, { alpha: 0.03125 })
  assert.equal(m32.pValue, 0.03125)
  assert.equal(m32.minDiscordantForAlpha, 5)
  assert.equal(m32.significant, true)
  assert.equal(m32.status, 'pass')
})

test('multi-agent tree and subagents resources, deltas, metric gates, and aggregate noise gates', () => {
  const zeroUsage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }
  const makeArm = ({ name, group, repeat, rootOut, treeOut, subCount, failed = 0, accountingComplete = true }) => ({
    name,
    group,
    repeat,
    id: `res-${name}`,
    status: 'completed',
    steps: 1,
    modelCalls: 1,
    toolCalls: 1,
    toolErrors: 0,
    durationMs: 100,
    usage: { ...zeroUsage, inputTokens: 10, outputTokens: rootOut },
    workspaceDiff: { hasChanges: false, changedFiles: [], addedFiles: [], deletedFiles: [], stat: '', patch: '', patchTruncated: false },
    subagents: {
      count: subCount,
      activations: subCount,
      maxDepth: subCount > 0 ? 1 : 0,
      failed,
      accountingComplete,
      concurrentWriters: false,
      items: [{ id: 'hidden-detail' }]
    },
    tree: {
      steps: 1 + subCount,
      modelCalls: 1 + subCount,
      toolCalls: 1 + subCount,
      toolErrors: 0,
      usage: { ...zeroUsage, inputTokens: 10 + subCount * 5, outputTokens: treeOut }
    }
  })

  const spec = loadSpec({
    version: 1,
    task: 'multi-agent-budget',
    evaluators: [
      { id: 'tree-out-cap', type: 'metric', field: 'tree.usage.outputTokens', max: 100, required: true },
      { id: 'no-failed-subagents', type: 'metric', field: 'subagents.failed', max: 0, required: true }
    ]
  })

  // 1. Metric gates enforce tree.usage.outputTokens and subagents.failed, and keep null as inconclusive
  const evPass = evaluateRun(makeArm({ name: 'a', rootOut: 20, treeOut: 80, subCount: 1 }), spec)
  assert.equal(evPass.verdict.status, 'pass')
  assert.equal(evPass.resources.tree.usage.outputTokens, 80)
  assert.equal(evPass.resources.subagents.count, 1)
  assert.equal(evPass.resources.subagents.accountingComplete, true)
  assert.equal(evPass.resources.subagents.items, undefined)

  const evFail = evaluateRun(makeArm({ name: 'b', rootOut: 20, treeOut: 150, subCount: 1, failed: 1 }), spec)
  assert.equal(evFail.verdict.status, 'fail')

  const evNull = evaluateRun(makeArm({ name: 'c', rootOut: 20, treeOut: null, subCount: 1, accountingComplete: false }), spec)
  assert.equal(evNull.verdict.status, 'inconclusive')
  assert.equal(evNull.resources.tree.usage.outputTokens, null)
  assert.equal(evNull.resources.subagents.accountingComplete, false)

  // 2. compareArms attaches resourceDeltas.tree and resourceDeltas.subagentCount
  const cmp = compareArms({
    arms: [
      makeArm({ name: 'baseline-1', group: 'baseline', repeat: 1, rootOut: 20, treeOut: 100, subCount: 2 }),
      makeArm({ name: 'baseline-2', group: 'baseline', repeat: 2, rootOut: 20, treeOut: 98, subCount: 2 }),
      makeArm({ name: 'baseline-3', group: 'baseline', repeat: 3, rootOut: 20, treeOut: 102, subCount: 2 }),
      makeArm({ name: 'lean-1', group: 'lean', repeat: 1, rootOut: 20, treeOut: 60, subCount: 1 }),
      makeArm({ name: 'lean-2', group: 'lean', repeat: 2, rootOut: 20, treeOut: 58, subCount: 1 }),
      makeArm({ name: 'lean-3', group: 'lean', repeat: 3, rootOut: 20, treeOut: 62, subCount: 1 })
    ]
  }, spec)
  const leanCmp = cmp.comparisons.find(c => c.name === 'lean-1')
  assert.equal(leanCmp.resourceDeltas.subagentCount, -1)
  assert.equal(leanCmp.resourceDeltas.tree.steps, -1)
  assert.equal(leanCmp.resourceDeltas.tree.usage.outputTokens, -40)
  assert.equal(leanCmp.resourceDeltas.usage.outputTokens, 0) // root usage unchanged!

  // 3. aggregate supports noise_gates on resources.tree.usage.outputTokens and resources.subagents.count
  const agg = aggregateResults(cmp, loadAggregateConfig({
    version: 1,
    noise_gates: [
      { id: 'tree-tokens-down', metric: 'resources.tree.usage.outputTokens', direction: 'lower', estimator: 'mad', multiplier: 2, min_repeats: 3, required: true },
      { id: 'fewer-subagents', metric: 'resources.subagents.count', direction: 'lower', min_delta: 0.5, min_repeats: 3, required: true }
    ]
  }))
  assert.equal(agg.verdict.status, 'pass')
  assert.equal(agg.groups.lean.resources['tree.usage.outputTokens'].mean, 60)
  assert.equal(agg.groups.lean.resources['subagents.count'].mean, 1)

  // 4. Null tree usage yields inconclusive noise gate rather than coercing to 0
  const cmpNull = compareArms({
    arms: [
      makeArm({ name: 'b1', group: 'baseline', repeat: 1, rootOut: 20, treeOut: null, subCount: 1, accountingComplete: false }),
      makeArm({ name: 'b2', group: 'baseline', repeat: 2, rootOut: 20, treeOut: null, subCount: 1, accountingComplete: false }),
      makeArm({ name: 'b3', group: 'baseline', repeat: 3, rootOut: 20, treeOut: null, subCount: 1, accountingComplete: false }),
      makeArm({ name: 't1', group: 'treat', repeat: 1, rootOut: 20, treeOut: 50, subCount: 1 }),
      makeArm({ name: 't2', group: 'treat', repeat: 2, rootOut: 20, treeOut: 50, subCount: 1 }),
      makeArm({ name: 't3', group: 'treat', repeat: 3, rootOut: 20, treeOut: 50, subCount: 1 })
    ]
  }, spec)
  const aggNull = aggregateResults(cmpNull, loadAggregateConfig({
    version: 1,
    noise_gates: [
      { id: 'tree-tokens-down', metric: 'resources.tree.usage.outputTokens', direction: 'lower', min_repeats: 3, required: true }
    ]
  }))
  assert.equal(aggNull.comparisons[0].gates[0].verdict.status, 'inconclusive')
})

test('evaluate, compare, and aggregate propagate project labels and guard against mixed projects across all input shapes', () => {
  const spec = loadSpec({
    version: 1,
    task: 't-proj',
    evaluators: [
      { id: 'done', type: 'metric', field: 'status', equals: 'completed', required: true }
    ]
  })

  // 1. evaluateRun: omits project when absent, propagates when valid, rejects invalid values
  const evalPlain = evaluateRun({ id: 'r1', status: 'completed' }, spec)
  assert.equal('project' in evalPlain, false)
  const evalProj = evaluateRun({ id: 'r2', status: 'completed', project: 'synth-speed' }, spec)
  assert.equal(evalProj.project, 'synth-speed')
  assert.throws(() => evaluateRun({ id: 'r3', status: 'completed', project: '   ' }, spec), /Invalid result\.project/)
  assert.throws(() => evaluateRun({ id: 'r4', status: 'completed', project: 123 }, spec), /Invalid result\.project/)
  assert.throws(() => evaluateRun({ id: 'r5', status: 'completed', project: 'a\nb' }, spec), /Invalid result\.project/)

  // 2. compareArms: reduces matching labels (including tagged + untagged arms) and rejects conflicts
  const cmpSame = compareArms({
    project: 'synth-speed',
    arms: [
      { name: 'baseline', id: 'b1', status: 'completed', project: 'synth-speed' },
      { name: 'treat', id: 't1', status: 'completed' }
    ]
  }, spec)
  assert.equal(cmpSame.project, 'synth-speed')

  const cmpPlain = compareArms({
    arms: [
      { name: 'baseline', id: 'b2', status: 'completed' },
      { name: 'treat', id: 't2', status: 'completed' }
    ]
  }, spec)
  assert.equal('project' in cmpPlain, false)

  assert.throws(() => compareArms({
    project: 'synth-speed',
    arms: [
      { name: 'baseline', id: 'b3', status: 'completed', project: 'synth-speed' },
      { name: 'treat', id: 't3', status: 'completed', project: 'synth-bugfix' }
    ]
  }, spec), /Conflicting project labels/)

  assert.throws(() => compareArms({
    arms: [
      { name: 'baseline', id: 'b4', status: 'completed', project: 'synth-speed' },
      { name: 'treat', id: 't4', status: 'completed' }
    ]
  }, spec), /Partially tagged project labels/)

  // 3. aggregateResults across all 4 input shapes
  const mkTaskCmp = (taskId, project, suffix) => compareArms({
    ...(project !== undefined && { project }),
    arms: [
      { name: 'baseline', id: `b-${suffix}`, status: 'completed', ...(project !== undefined && { project }) },
      { name: 'treat', id: `t-${suffix}`, status: 'completed', ...(project !== undefined && { project }) }
    ]
  }, loadSpec({ version: 1, task: taskId, evaluators: [{ id: 'done', type: 'metric', field: 'status', equals: 'completed', required: true }] }))

  // Single compare shape
  const aggSingle = aggregateResults(mkTaskCmp('t1', 'synth-speed', 's1'))
  assert.equal(aggSingle.project, 'synth-speed')
  assert.equal('projects' in aggSingle, false)

  // Array shape (same project)
  const aggArr = aggregateResults([mkTaskCmp('t1', 'synth-speed', 'a1'), mkTaskCmp('t2', 'synth-speed', 'a2')])
  assert.equal(aggArr.project, 'synth-speed')

  // Array shape (2 distinct projects -> fail closed)
  assert.throws(
    () => aggregateResults([mkTaskCmp('t1', 'synth-speed', 'm1'), mkTaskCmp('t2', 'synth-bugfix', 'm2')]),
    /Refusing to aggregate results from mixed projects: \[synth-bugfix, synth-speed\]/
  )

  // { tasks } shape (tagged + untagged -> fail closed)
  assert.throws(
    () => aggregateResults({ tasks: [mkTaskCmp('t1', 'synth-speed', 'u1'), mkTaskCmp('t2', undefined, 'u2')] }),
    /Refusing to aggregate results from mixed projects: \[synth-speed, \(untagged\)\]/
  )

  // Wrapper-level project rejected on { tasks } and { runs }
  assert.throws(
    () => aggregateResults({ project: 'synth-speed', tasks: [mkTaskCmp('t1', 'synth-speed', 'w1')] }),
    /Unknown field "project" on aggregate wrapper/
  )
  assert.throws(
    () => aggregateResults({ project: 'synth-speed', runs: [{ ...evalProj, group: 'baseline', resultId: 'wr1' }] }),
    /Unknown field "project" on aggregate wrapper/
  )

  // allow_mixed_projects: true emits sorted projects[] + untaggedTaskCount
  const mixedCfg = loadAggregateConfig({ version: 1, allow_mixed_projects: true })
  const aggMixed = aggregateResults(
    { tasks: [mkTaskCmp('t1', 'synth-speed', 'x1'), mkTaskCmp('t2', 'synth-bugfix', 'x2'), mkTaskCmp('t3', undefined, 'x3')] },
    mixedCfg
  )
  assert.equal('project' in aggMixed, false)
  assert.deepEqual(aggMixed.projects, ['synth-bugfix', 'synth-speed'])
  assert.equal(aggMixed.untaggedTaskCount, 1)

  // { runs } shape: uniform project passes, within-task conflict throws, tagged+untagged fails closed
  const runA1 = { ...evaluateRun({ id: 'ra1', status: 'completed', project: 'synth-speed' }, spec), task: 't1', group: 'baseline' }
  const runA2 = { ...evaluateRun({ id: 'ra2', status: 'completed', project: 'synth-speed' }, spec), task: 't1', group: 'treat' }
  const aggRunsOk = aggregateResults({ runs: [runA1, runA2] })
  assert.equal(aggRunsOk.project, 'synth-speed')

  const runB2 = { ...evaluateRun({ id: 'rb2', status: 'completed', project: 'synth-bugfix' }, spec), task: 't1', group: 'treat' }
  assert.throws(() => aggregateResults({ runs: [runA1, runB2] }), /Conflicting project labels within task "t1"/)

  const runUntagged = { ...evaluateRun({ id: 'ru2', status: 'completed' }, spec), task: 't1', group: 'treat' }
  assert.throws(() => aggregateResults({ runs: [runA1, runUntagged] }), /Refusing to aggregate results from mixed projects/)

  // allow_mixed_projects omitted preserves identical configHash
  const cfgDefault = loadAggregateConfig({ version: 1 })
  assert.equal('allow_mixed_projects' in cfgDefault.config, false)
  assert.throws(() => validateAggregateConfig({ version: 1, allow_mixed_projects: 'yes' }), /expected boolean/)
})

test('aggregate computes paired regression metrics, enforces regression_gate and integrity rules, and never masks errors as pass', () => {
  const mkPair = (taskId, bStatus, vStatus) => ({
    action: 'compare',
    task: taskId,
    baseline: 'baseline',
    arms: [
      { name: 'baseline', verdict: { status: bStatus, score: bStatus === 'pass' ? 1 : 0 } },
      { name: 'variant', verdict: { status: vStatus, score: vStatus === 'pass' ? 1 : 0 } }
    ]
  })

  // 1. configHash stability when new keys are omitted
  const baseCfg = loadAggregateConfig({ version: 1, task_pass_rule: 'all' })
  assert.equal('regression_gate' in baseCfg.config, false)
  assert.throws(() => validateAggregateConfig({ version: 1, regression_gate: {} }), /at least one rule/)
  assert.throws(() => validateAggregateConfig({ version: 1, regression_gate: { max_rate: 1.5 } }), /between 0 and 1/)
  assert.throws(() => validateAggregateConfig({ version: 1, regression_gate: { max_count: -1 } }), /non-negative integer/)
  assert.throws(() => validateAggregateConfig({ version: 1, reliability_gates: [{ id: 'r', max_errors: -1 }] }), /non-negative integer/)

  // 2. Counterexample 1: fix 1, break 1 (overall pass rate unchanged at 66.7%)
  const ce1 = [
    mkPair('t1', 'pass', 'pass'),
    mkPair('t2', 'pass', 'fail'),
    mkPair('t3', 'fail', 'pass')
  ]
  const aggCe1 = aggregateResults(ce1, loadAggregateConfig({
    version: 1,
    regression_gate: { max_rate: 0, max_count: 0, required: true }
  }))
  const reg1 = aggCe1.comparisons[0].regression
  assert.equal(reg1.baselinePassCount, 2)
  assert.equal(reg1.regressedCount, 1)
  assert.equal(reg1.fixedCount, 1)
  assert.equal(reg1.regressionRate, 0.5)
  assert.equal(reg1.strictRegressionRate, 0.5)
  assert.equal(reg1.completePairs, true)
  assert.deepEqual(reg1.regressedTaskIds, ['t2'])
  assert.deepEqual(reg1.fixedTaskIds, ['t3'])
  assert.equal(aggCe1.comparisons[0].verdict.status, 'fail')
  assert.equal(aggCe1.verdict.status, 'fail')

  // 3. Counterexample 2: 1 pass + 1 error — reliability gate on decisive passRate MUST NOT mask error as pass!
  const ce2 = [
    mkPair('t1', 'pass', 'pass'),
    mkPair('t2', 'pass', 'error')
  ]
  const aggCe2 = aggregateResults(ce2, loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'rel', min_pass_rate: 1, required: true }]
  }))
  const reg2 = aggCe2.comparisons[0].regression
  assert.equal(reg2.baselinePassCount, 1)
  assert.equal(reg2.strictBaselinePassCount, 2)
  assert.equal(reg2.regressedCount, 0)
  assert.equal(reg2.nonPassFromPassCount, 1)
  assert.equal(reg2.regressionRate, 0)
  assert.equal(reg2.strictRegressionRate, 0.5)
  assert.equal(reg2.completePairs, false)
  assert.deepEqual(reg2.nonPassFromPassTaskIds, ['t2'])
  assert.equal(aggCe2.groups.variant.binary.passRate, 1)
  assert.equal(aggCe2.groups.variant.binary.strictPassRate, 0.5)
  assert.equal(aggCe2.comparisons[0].verdict.status, 'error')
  assert.equal(aggCe2.verdict.status, 'error')

  // Explicit max_errors: 1 allows the error when no other gate fails
  const aggCe2Allowed = aggregateResults(ce2, loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'rel', min_pass_rate: 1, max_errors: 1, required: true }]
  }))
  assert.equal(aggCe2Allowed.comparisons[0].verdict.status, 'pass')

  // require_complete_pairs: true errors on error runs and fails on unpaired tasks
  const aggCe2Complete = aggregateResults(ce2, loadAggregateConfig({
    version: 1,
    regression_gate: { require_complete_pairs: true, required: true }
  }))
  assert.equal(aggCe2Complete.comparisons[0].verdict.status, 'error')

  const unpaired = [
    mkPair('t1', 'pass', 'pass'),
    { action: 'compare', task: 't2', baseline: 'baseline', arms: [{ name: 'baseline', verdict: { status: 'pass', score: 1 } }] }
  ]
  const aggUnpaired = aggregateResults(unpaired, loadAggregateConfig({
    version: 1,
    regression_gate: { require_complete_pairs: true, required: true }
  }))
  assert.equal(aggUnpaired.comparisons[0].regression.unpairedBaselineTasks, 1)
  assert.equal(aggUnpaired.comparisons[0].verdict.status, 'fail')

  // 4. Counterexample 3: both fail -> null rates, max_rate gate yields inconclusive (never silent pass)
  const ce3 = [mkPair('t1', 'fail', 'fail'), mkPair('t2', 'fail', 'fail')]
  const aggCe3 = aggregateResults(ce3, loadAggregateConfig({
    version: 1,
    regression_gate: { max_rate: 0, required: true }
  }))
  assert.equal(aggCe3.comparisons[0].regression.regressionRate, null)
  assert.equal(aggCe3.comparisons[0].regression.strictRegressionRate, null)
  assert.equal(aggCe3.comparisons[0].verdict.status, 'inconclusive')

  // 5. min_strict_pass_rate & max_inconclusive_rate catch inconclusive runs even when decisive < min_repeats
  const incTasks = [
    mkPair('t1', 'pass', 'pass'),
    mkPair('t2', 'pass', 'inconclusive')
  ]
  const aggInc = aggregateResults(incTasks, loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'strict', min_pass_rate: 1, min_strict_pass_rate: 0.8, max_inconclusive_rate: 0, min_repeats: 2, required: true }]
  }))
  assert.equal(aggInc.comparisons[0].verdict.status, 'fail')

  // 6. Single-group A/A with required regression_gate yields inconclusive; A/A error cannot be masked as pass
  const aaReg = aggregateResults({
    runs: [{ task: 't1', group: 'baseline', verdict: { status: 'pass', score: 1 } }]
  }, loadAggregateConfig({
    version: 1,
    regression_gate: { max_rate: 0, required: true }
  }))
  assert.equal(aaReg.verdict.status, 'inconclusive')

  const aaErr = aggregateResults({
    runs: [
      { task: 't1', group: 'baseline', verdict: { status: 'pass', score: 1 } },
      { task: 't2', group: 'baseline', verdict: { status: 'error', score: null } }
    ]
  }, loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'rel', min_pass_rate: 1, required: true }]
  }))
  assert.equal(aaErr.verdict.status, 'error')
})

test('merge_task_batches coalesces incremental same-task compare batches without colliding arm names or bypassing resultId dedup', () => {
  const batch1 = {
    action: 'compare',
    task: 'task-alpha',
    project: 'proj-a',
    baseline: 'baseline-1',
    arms: [
      {
        name: 'baseline-1',
        group: 'baseline',
        repeat: 1,
        resultId: 'res-b1',
        resultModel: 'deepseek-flash',
        verdict: { status: 'pass', score: 1 },
        evaluators: [{ id: 'sql-check', verdict: { status: 'pass', score: 1 } }],
        resources: { steps: 2, usage: { inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 200, reasoningTokens: 100 } }
      },
      {
        name: 'cand-1',
        group: 'cand',
        repeat: 1,
        resultId: 'res-c1',
        resultModel: 'deepseek-flash',
        verdict: { status: 'pass', score: 1 },
        evaluators: [{ id: 'sql-check', verdict: { status: 'pass', score: 1 } }],
        resources: { steps: 2, usage: { inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 150, reasoningTokens: 50 } }
      }
    ],
    comparisons: [
      {
        name: 'cand-1',
        admissionVerdict: { status: 'fail', score: 0, explain: 'pairwise judge rejected batch 1' },
        pairwise: [{
          id: 'ab-judge',
          verdict: { status: 'fail', score: 0 },
          evidence: {
            forward: { evidence: { judge: { model: 'deepseek-flash', usage: { inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 0 } } } },
            reversed: { evidence: { judge: { model: 'deepseek-flash', usage: { inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, reasoningTokens: 0 } } } }
          }
        }]
      }
    ]
  }

  // Batch 2 reuses arm names "baseline-1" and "cand-1" (as independent dsh-replay compare invocations do),
  // with distinct resultIds and a PASSING pairwise admissionVerdict.
  const batch2 = {
    action: 'compare',
    task: 'task-alpha',
    project: 'proj-a',
    baseline: 'baseline-1',
    arms: [
      {
        name: 'baseline-1',
        group: 'baseline',
        repeat: 1,
        resultId: 'res-b2',
        resultModel: 'deepseek-flash',
        verdict: { status: 'pass', score: 1 },
        evaluators: [{ id: 'sql-check', verdict: { status: 'pass', score: 1 } }],
        resources: { steps: 2, usage: { inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 200, reasoningTokens: 100 } }
      },
      {
        name: 'cand-1',
        group: 'cand',
        repeat: 1,
        resultId: 'res-c2',
        resultModel: 'deepseek-flash',
        verdict: { status: 'pass', score: 1 },
        evaluators: [{ id: 'sql-check', verdict: { status: 'pass', score: 1 } }],
        resources: { steps: 2, usage: { inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 150, reasoningTokens: 50 } }
      }
    ],
    comparisons: [
      {
        name: 'cand-1',
        admissionVerdict: { status: 'pass', score: 1, explain: 'pairwise judge admitted batch 2' },
        pairwise: [{
          id: 'ab-judge',
          verdict: { status: 'pass', score: 1 },
          evidence: { judge: { model: 'deepseek-flash', usage: { inputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 0 } } }
        }]
      }
    ]
  }

  // Default merge_task_batches: false still rejects duplicate taskId
  assert.throws(() => aggregateResults([batch1, batch2]), /Duplicate taskId "task-alpha"/)

  // merge_task_batches: true merges both batches while keeping batch-1's FAIL and batch-2's PASS distinct!
  const merged = aggregateResults([batch1, batch2], loadAggregateConfig({
    version: 1,
    merge_task_batches: true,
    pricing: {
      'deepseek-flash': { input_miss: 0.30, input_hit: 0.006, output: 1.20 }
    }
  }))
  assert.equal(merged.taskCount, 1)
  const candTask = merged.groups.cand.perTask[0]
  assert.equal(candTask.repeatCount, 2)
  assert.equal(candTask.binary.pass, 1)
  assert.equal(candTask.binary.fail, 1)
  assert.equal(candTask.binary.flaky, true)
  assert.deepEqual(candTask.failedEvaluators, ['ab-judge'])
  assert.deepEqual(candTask.runs.map(r => [r.resultId, r.status, r.failedEvaluators]), [
    ['res-c1', 'fail', ['ab-judge']],
    ['res-c2', 'pass', []]
  ])

  // Judge resources summed across swap-order (2 calls) + single pairwise (1 call) = 3 calls
  assert.equal(merged.judgeResources.judgeCalls, 3)
  assert.equal(merged.judgeResources.usage.inputTokens, 1400)
  assert.equal(merged.judgeResources.usage.outputTokens, 140)
  assert.equal(merged.cost.accountingComplete, true)
  assert.ok(merged.cost.totalEstimatedUsd > 0)
  assert.equal(merged.cost.judge.coverage, 'estimated')

  // Duplicate resultId across merged batches still fails closed
  assert.throws(
    () => aggregateResults([batch1, { ...batch2, arms: [batch2.arms[0], { ...batch2.arms[1], resultId: 'res-c1' }] }],
      loadAggregateConfig({ version: 1, merge_task_batches: true })),
    /Duplicate resultId "res-c1"/
  )

  // Partial multi-agent tree (accountingComplete: false) or untracked_sources forces cost.accountingComplete=false and null totalEstimatedUsd
  const incompleteBatch = {
    ...batch2,
    task: 'task-beta',
    arms: [
      { ...batch2.arms[0], resultId: 'res-b3' },
      {
        ...batch2.arms[1],
        resultId: 'res-c3',
        resources: {
          ...batch2.arms[1].resources,
          tree: { steps: null, usage: { inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null } },
          subagents: { count: 1, accountingComplete: false }
        }
      }
    ]
  }
  const incAgg = aggregateResults([batch1, incompleteBatch], loadAggregateConfig({
    version: 1,
    pricing: { 'deepseek-flash': { input_miss: 0.30, input_hit: 0.006, output: 1.20 } },
    untracked_sources: ['external_research_agent']
  }))
  assert.equal(incAgg.cost.accountingComplete, false)
  assert.equal(incAgg.cost.totalEstimatedUsd, null)
  assert.ok(incAgg.cost.observedFloorUsd > 0)
  assert.ok(incAgg.cost.untrackedSources.includes('external_research_agent'))
  assert.ok(incAgg.cost.untrackedSources.includes('group:cand'))
})

test('command evaluator clean_env and bwrap sandboxes block host secret env and vault file exfiltration', t => {
  withTempDir(dir => {
    const vaultDir = join(dir, 'vault-spec')
    const candWorktree = join(dir, 'candidate-wt')
    mkdirSync(join(vaultDir, 'overlays'), { recursive: true })
    mkdirSync(candWorktree, { recursive: true })

    const secretAnswerFile = join(vaultDir, 'answers.json')
    writeFileSync(secretAnswerFile, JSON.stringify({ secretAnswer: 424242 }), 'utf8')
    writeFileSync(join(vaultDir, 'overlays', 'public-fixture.txt'), 'allowed-overlay-fixture', 'utf8')

    // Candidate worktree contains an untrusted script attempting to read host env secrets and vault/answers.json
    writeFileSync(join(candWorktree, 'probe.mjs'), [
      "import { existsSync, readFileSync } from 'node:fs'",
      'const report = {',
      '  leakedEnv: process.env.DSH_TEST_VAULT_SECRET ?? null,',
      '  canSeeVaultFile: existsSync(process.argv[2]),',
      "  overlayContent: existsSync('fixture.txt') ? readFileSync('fixture.txt', 'utf8').trim() : null",
      '}',
      'console.log(JSON.stringify(report))'
    ].join('\n'), 'utf8')

    const prevSecret = process.env.DSH_TEST_VAULT_SECRET
    process.env.DSH_TEST_VAULT_SECRET = 'TOP_SECRET_DO_NOT_LEAK_999'
    try {
      // 1. clean_env strips DSH_TEST_VAULT_SECRET while preserving explicit env
      const cleanSpec = loadSpec({
        version: 1,
        task: 'sandbox-clean-env',
        evaluators: [{
          id: 'probe-clean',
          type: 'command',
          isolate: true,
          sandbox: 'clean_env',
          overlay: [{ from: 'overlays/public-fixture.txt', to: 'fixture.txt' }],
          env: { EXPLICIT_FLAG: 'ok' },
          command: [process.execPath, 'probe.mjs', secretAnswerFile],
          required: true
        }]
      }, { baseDir: vaultDir })
      cleanSpec.specDir = vaultDir

      const cleanRes = evaluateRun({ id: 'run-clean', status: 'completed', cwd: candWorktree }, cleanSpec)
      assert.equal(cleanRes.verdict.status, 'pass', cleanRes.verdict.explain)
      const cleanOut = JSON.parse(cleanRes.evaluators[0].evidence.stdoutTail.trim())
      assert.equal(cleanOut.leakedEnv, null)
      assert.equal(cleanOut.overlayContent, 'allowed-overlay-fixture')

      // 2. bwrap on Linux additionally unmounts host directories so vault/answers.json is physically invisible
      if (process.platform === 'linux') {
        const bwrapCheck = spawnSync('bwrap', ['--ro-bind', '/', '/', '/bin/true'], { encoding: 'utf8' })
        if (bwrapCheck.status === 0) {
          const bwrapSpec = loadSpec({
            version: 1,
            task: 'sandbox-bwrap',
            evaluators: [{
              id: 'probe-bwrap',
              type: 'command',
              isolate: true,
              sandbox: 'bwrap',
              overlay: [{ from: 'overlays/public-fixture.txt', to: 'fixture.txt' }],
              command: [process.execPath, 'probe.mjs', secretAnswerFile],
              required: true
            }]
          }, { baseDir: vaultDir })
          bwrapSpec.specDir = vaultDir

          const bwrapRes = evaluateRun({ id: 'run-bwrap', status: 'completed', cwd: candWorktree }, bwrapSpec)
          assert.equal(bwrapRes.verdict.status, 'pass', JSON.stringify(bwrapRes.evaluators[0]))
          const bwrapOut = JSON.parse(bwrapRes.evaluators[0].evidence.stdoutTail.trim())
          assert.equal(bwrapOut.leakedEnv, null)
          assert.equal(bwrapOut.canSeeVaultFile, false, 'Vault answers.json must be unmounted inside bwrap')
          assert.equal(bwrapOut.overlayContent, 'allowed-overlay-fixture')
        }
      }

      // 3. Schema guard: sandbox: "bwrap" without isolate: true fails validation
      assert.throws(() => validateSpec({
        version: 1,
        evaluators: [{ id: 'bad', type: 'command', command: 'echo hi', sandbox: 'bwrap' }]
      }), /requires isolate: true/)
    } finally {
      if (prevSecret === undefined) delete process.env.DSH_TEST_VAULT_SECRET
      else process.env.DSH_TEST_VAULT_SECRET = prevSecret
    }
  })
})

test('v0.4 cost ledger preserves measured costUsd on mixed judge entries (measured + usage-only)', () => {
  const mixedCompare = {
    schemaVersion: 1,
    producer: 'dsh-agent-rsi/eval',
    action: 'compare',
    taskId: 't-mixed-judge',
    baseline: 'baseline',
    repeats: 1,
    arms: [
      {
        name: 'baseline-1',
        group: 'baseline',
        repeat: 1,
        resultId: 'mj-b1',
        resultStatus: 'completed',
        resultModel: 'deepseek-chat',
        verdict: { status: 'pass', score: 1, requiredPassed: 1, requiredTotal: 1, failedRequired: [] },
        evaluators: [{
          id: 'j1',
          type: 'external',
          mode: 'single',
          required: true,
          weight: 1,
          verdict: { status: 'pass', score: 1, reason: 'ok' },
          evidence: { judge: { costUsd: 0.012 } },
          durationMs: 1
        }],
        resources: { steps: 1, usage: { inputTokens: 1000, outputTokens: 500 } }
      },
      {
        name: 'cand-1',
        group: 'cand',
        repeat: 1,
        resultId: 'mj-c1',
        resultStatus: 'completed',
        resultModel: 'deepseek-chat',
        verdict: { status: 'pass', score: 1, requiredPassed: 1, requiredTotal: 1, failedRequired: [] },
        evaluators: [{
          id: 'j2',
          type: 'external',
          mode: 'single',
          required: true,
          weight: 1,
          verdict: { status: 'pass', score: 1, reason: 'ok' },
          evidence: { judge: { model: 'deepseek-chat', usage: { inputTokens: 2000, outputTokens: 1000 } } },
          durationMs: 1
        }],
        resources: { steps: 1, usage: { inputTokens: 1000, outputTokens: 500 } }
      }
    ],
    comparisons: [{
      name: 'cand',
      baseline: 'baseline',
      repeat: 1,
      admissionVerdict: { status: 'pass', score: 1, requiredPassed: 1, requiredTotal: 1, failedRequired: [] },
      pairwise: []
    }],
    judgeResources: {
      judgeCalls: 2,
      usage: { inputTokens: 2000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      measuredUsd: null,
      accountingComplete: true,
      entries: [
        { evaluatorId: 'j1', judgeCalls: 1, model: null, costUsd: 0.012, usage: null, accountingComplete: true },
        { evaluatorId: 'j2', judgeCalls: 1, model: 'deepseek-chat', costUsd: null, usage: { inputTokens: 2000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, accountingComplete: true }
      ]
    }
  }

  const agg = aggregateResults(mixedCompare, loadAggregateConfig({
    version: 1,
    pricing: {
      'deepseek-chat': { input_miss: 1.0, output: 2.0 }
    }
  }))
  // j1 = $0.012 (measured), j2 = 2000*$1/1M + 1000*$2/1M = $0.004 -> judge = $0.016
  assert.equal(agg.cost.judge.coverage, 'estimated')
  assert.equal(agg.cost.judge.complete, true)
  assert.equal(agg.cost.judge.estimatedUsd, 0.016)
  assert.equal(agg.cost.judge.observedFloorUsd, 0.016)
  assert.equal(agg.cost.accountingComplete, true)
})

test('CLI --fail-on-error exits 2 on evaluation error while emitting full JSON', () => {
  withTempDir(dir => {
    const errJudge = join(dir, 'err-judge.mjs')
    const failJudge = join(dir, 'fail-judge.mjs')
    const passJudge = join(dir, 'pass-judge.mjs')
    writeFileSync(errJudge, 'process.stdout.write(JSON.stringify({status:"error",score:null,explain:"missing reference DB"}))', 'utf8')
    writeFileSync(failJudge, 'process.stdout.write(JSON.stringify({status:"fail",score:0,explain:"wrong answer"}))', 'utf8')
    writeFileSync(passJudge, 'process.stdout.write(JSON.stringify({status:"pass",score:1,explain:"ok"}))', 'utf8')

    const errSpec = join(dir, 'err.yaml')
    const failSpec = join(dir, 'fail.yaml')
    const passSpec = join(dir, 'pass.yaml')
    writeFileSync(errSpec, `version: 1\nevaluators:\n  - id: j\n    type: external\n    required: true\n    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(errJudge)}]\n`, 'utf8')
    writeFileSync(failSpec, `version: 1\nevaluators:\n  - id: j\n    type: external\n    required: true\n    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(failJudge)}]\n`, 'utf8')
    writeFileSync(passSpec, `version: 1\nevaluators:\n  - id: j\n    type: external\n    required: true\n    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(passJudge)}]\n`, 'utf8')

    const runResult = join(dir, 'run.json')
    writeFileSync(runResult, JSON.stringify({ id: 'r1', status: 'completed', cwd: dir }), 'utf8')

    const compareResult = join(dir, 'compare.json')
    writeFileSync(compareResult, JSON.stringify({
      parent: 'p1',
      task: 't1',
      baseline: 'baseline',
      arms: [
        { id: 'arm-b', name: 'baseline', status: 'completed', cwd: dir, repeat: 1 },
        { id: 'arm-t', name: 'cand', status: 'completed', cwd: dir, repeat: 1 }
      ]
    }), 'utf8')

    // evaluate error: default exit 0, --fail-on-error exit 2
    const evalDefault = spawnSync(process.execPath, [cliPath, 'evaluate', '--result', runResult, '--spec', errSpec], { encoding: 'utf8' })
    assert.equal(evalDefault.status, 0, evalDefault.stderr)
    assert.equal(JSON.parse(evalDefault.stdout).verdict.status, 'error')

    const evalFailOnErr = spawnSync(process.execPath, [cliPath, 'evaluate', '--result', runResult, '--spec', errSpec, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(evalFailOnErr.status, 2, evalFailOnErr.stderr)
    assert.equal(JSON.parse(evalFailOnErr.stdout).verdict.status, 'error')

    // evaluate pass & non-error fail remain exit 0 with --fail-on-error
    const evalPass = spawnSync(process.execPath, [cliPath, 'evaluate', '--result', runResult, '--spec', passSpec, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(evalPass.status, 0, evalPass.stderr)
    assert.equal(JSON.parse(evalPass.stdout).verdict.status, 'pass')

    const evalFail = spawnSync(process.execPath, [cliPath, 'evaluate', '--result', runResult, '--spec', failSpec, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(evalFail.status, 0, evalFail.stderr)
    assert.equal(JSON.parse(evalFail.stdout).verdict.status, 'fail')

    // compare error: default exit 0, --fail-on-error exit 2
    const cmpDefault = spawnSync(process.execPath, [cliPath, 'compare', '--result', compareResult, '--spec', errSpec], { encoding: 'utf8' })
    assert.equal(cmpDefault.status, 0, cmpDefault.stderr)
    const cmpErrJson = JSON.parse(cmpDefault.stdout)
    assert.equal(cmpErrJson.verdict.status, 'error')

    const cmpFailOnErr = spawnSync(process.execPath, [cliPath, 'compare', '--result', compareResult, '--spec', errSpec, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(cmpFailOnErr.status, 2, cmpFailOnErr.stderr)
    assert.equal(JSON.parse(cmpFailOnErr.stdout).verdict.status, 'error')

    const cmpPass = spawnSync(process.execPath, [cliPath, 'compare', '--result', compareResult, '--spec', passSpec, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(cmpPass.status, 0, cmpPass.stderr)
    const cmpFail = spawnSync(process.execPath, [cliPath, 'compare', '--result', compareResult, '--spec', failSpec, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(cmpFail.status, 0, cmpFail.stderr)

    // aggregate error: default exit 0, --fail-on-error exit 2
    const cmpErrFile = join(dir, 'cmp-err.json')
    writeFileSync(cmpErrFile, cmpDefault.stdout, 'utf8')
    const aggDefault = spawnSync(process.execPath, [cliPath, 'aggregate', '--result', cmpErrFile], { encoding: 'utf8' })
    assert.equal(aggDefault.status, 0, aggDefault.stderr)
    assert.equal(JSON.parse(aggDefault.stdout).verdict.status, 'error')

    const aggFailOnErr = spawnSync(process.execPath, [cliPath, 'aggregate', '--result', cmpErrFile, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(aggFailOnErr.status, 2, aggFailOnErr.stderr)
    assert.equal(JSON.parse(aggFailOnErr.stdout).verdict.status, 'error')

    const cmpPassFile = join(dir, 'cmp-pass.json')
    writeFileSync(cmpPassFile, cmpPass.stdout, 'utf8')
    const aggPass = spawnSync(process.execPath, [cliPath, 'aggregate', '--result', cmpPassFile, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(aggPass.status, 0, aggPass.stderr)

    // --json stdin mode: failOnError boolean handling & validate rejection
    const jsonErr = spawnSync(process.execPath, [cliPath, '--json'], {
      input: JSON.stringify({ action: 'evaluate', result: runResult, spec: errSpec, failOnError: true }),
      encoding: 'utf8'
    })
    assert.equal(jsonErr.status, 2, jsonErr.stderr)
    assert.equal(JSON.parse(jsonErr.stdout).verdict.status, 'error')

    const jsonPass = spawnSync(process.execPath, [cliPath, '--json'], {
      input: JSON.stringify({ action: 'evaluate', result: runResult, spec: passSpec, failOnError: true }),
      encoding: 'utf8'
    })
    assert.equal(jsonPass.status, 0, jsonPass.stderr)

    const jsonBadType = spawnSync(process.execPath, [cliPath, '--json'], {
      input: JSON.stringify({ action: 'evaluate', result: runResult, spec: passSpec, failOnError: 'yes' }),
      encoding: 'utf8'
    })
    assert.equal(jsonBadType.status, 1)
    assert.match(JSON.parse(jsonBadType.stdout).error.message, /boolean/)

    const jsonValidate = spawnSync(process.execPath, [cliPath, '--json'], {
      input: JSON.stringify({ action: 'validate', spec: passSpec, failOnError: true }),
      encoding: 'utf8'
    })
    assert.equal(jsonValidate.status, 1)
    assert.match(JSON.parse(jsonValidate.stdout).error.message, /Unknown field/)

    // inconclusive remains exit 0 with --fail-on-error
    const incSpec = join(dir, 'inc.yaml')
    writeFileSync(incSpec, 'version: 1\nevaluators:\n  - id: m\n    type: metric\n    field: missing.metric\n    min: 1\n    required: true\n', 'utf8')
    const incRes = spawnSync(process.execPath, [cliPath, 'evaluate', '--result', runResult, '--spec', incSpec, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(incRes.status, 0, incRes.stderr)
    assert.equal(JSON.parse(incRes.stdout).verdict.status, 'inconclusive')

    // --json failOnError: false keeps exit 0 even on error verdict
    const jsonFalse = spawnSync(process.execPath, [cliPath, '--json'], {
      input: JSON.stringify({ action: 'evaluate', result: runResult, spec: errSpec, failOnError: false }),
      encoding: 'utf8'
    })
    assert.equal(jsonFalse.status, 0, jsonFalse.stderr)
    assert.equal(JSON.parse(jsonFalse.stdout).verdict.status, 'error')

    // Multi-group aggregate with baseline-only error and passing treatment exits 2 with --fail-on-error
    const baseErrAggFile = join(dir, 'base-err-compare.json')
    writeFileSync(baseErrAggFile, JSON.stringify({
      schemaVersion: 1,
      producer: 'dsh-agent-rsi/eval',
      action: 'compare',
      task: 't-base-err',
      baseline: 'baseline',
      verdict: { status: 'error', score: null, explain: 'baseline errored' },
      arms: [
        { name: 'baseline', group: 'baseline', repeat: 1, resultId: 'b1', verdict: { status: 'error', score: null } },
        { name: 'cand', group: 'cand', repeat: 1, resultId: 'c1', verdict: { status: 'pass', score: 1 } }
      ],
      comparisons: [
        { name: 'cand', baseline: 'baseline', repeat: 1, verdict: { status: 'pass', score: 1 }, admissionVerdict: { status: 'pass', score: 1 } }
      ]
    }), 'utf8')
    const aggBaseDefault = spawnSync(process.execPath, [cliPath, 'aggregate', '--result', baseErrAggFile], { encoding: 'utf8' })
    assert.equal(aggBaseDefault.status, 0, aggBaseDefault.stderr)
    const aggBaseFailOnErr = spawnSync(process.execPath, [cliPath, 'aggregate', '--result', baseErrAggFile, '--fail-on-error'], { encoding: 'utf8' })
    assert.equal(aggBaseFailOnErr.status, 2, aggBaseFailOnErr.stderr)
    const aggBaseJson = JSON.parse(aggBaseFailOnErr.stdout)
    assert.equal(aggBaseJson.groups.baseline.binary.error, 1)
    assert.equal(aggBaseJson.verdict.status, 'pass')
  })
})

test('Batch 1: aggregate separates single-arm status from opponent-relative pairwise rejection and emits denominators', () => {
  const compareInput = {
    tasks: [
      {
        taskId: 't1',
        baseline: 'baseline',
        arms: [
          { name: 'baseline-1', group: 'baseline', repeat: 1, resultId: 'b-1', verdict: { status: 'pass', score: 1 } },
          { name: 'cand-1', group: 'cand', repeat: 1, resultId: 'c-1', verdict: { status: 'pass', score: 1 } }
        ],
        comparisons: [
          {
            name: 'cand-1',
            singleVerdict: { status: 'pass', score: 1 },
            pairwiseVerdict: { status: 'fail', score: 0 },
            admissionVerdict: { status: 'fail', score: 0 },
            pairwise: [{ id: 'blind-judge', type: 'external', required: true, verdict: { status: 'fail', score: 0 } }]
          }
        ]
      }
    ]
  }
  const agg = aggregateResults(compareInput, loadAggregateConfig({ version: 1 }))
  const baseGroup = agg.groups.baseline
  const candGroup = agg.groups.cand

  // Admission-effective status keeps v0.4.1 behavior (cand rejected by pairwise judge).
  assert.equal(baseGroup.binary.passRate, 1)
  assert.equal(candGroup.binary.passRate, 0)
  // Opponent-independent single-arm status stays 100% for both arms.
  assert.equal(baseGroup.singleBinary.passRate, 1)
  assert.equal(candGroup.singleBinary.passRate, 1)
  assert.equal(candGroup.singleTaskBinary.passRate, 1)
  assert.equal(candGroup.perTask[0].runs[0].status, 'fail')
  assert.equal(candGroup.perTask[0].runs[0].singleStatus, 'pass')
  assert.equal(candGroup.perTask[0].runs[0].pairwiseStatus, 'fail')
  assert.deepEqual(candGroup.denominators, {
    configuredTasks: 1,
    evaluatedTasks: 1,
    decisiveTasks: 1,
    excludedInconclusiveTasks: 0,
    totalRuns: 1,
    decisiveRuns: 1,
    errorRuns: 0,
    inconclusiveRuns: 0
  })
})

test('Batch 3: reliability_gates support run, task_rule, and task_mean units with min_tasks and configHash stability', () => {
  // 1. configHash stability when unit and min_tasks are omitted
  const cfgOmitted = loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'floor', min_wilson_low: 0.85, required: true }]
  })
  assert.equal(Object.hasOwn(cfgOmitted.config.reliability_gates[0], 'unit'), false)
  assert.equal(Object.hasOwn(cfgOmitted.config.reliability_gates[0], 'min_tasks'), false)

  // Reject min_wilson_low with unit: 'task_mean'
  assert.throws(
    () => loadAggregateConfig({
      version: 1,
      reliability_gates: [{ id: 'bad', unit: 'task_mean', min_wilson_low: 0.8 }]
    }),
    /task_mean/i
  )

  const makeTasks = (taskSpec, repeats) => taskSpec.map((passCount, i) => {
    const taskId = `t${i + 1}`
    const arms = []
    for (let r = 1; r <= repeats; r++) {
      const ok = r <= passCount
      arms.push({
        name: `cand-${r}`,
        group: 'cand',
        repeat: r,
        resultId: `${taskId}-c-${r}`,
        verdict: { status: ok ? 'pass' : 'fail', score: ok ? 1 : 0 },
        evaluators: [],
        resources: {}
      })
    }
    return { taskId, arms }
  })

  // 2. Fixed 9/10 tasks always pass (wilson-probe Case 1):
  //    unit='run' flips fail -> pass between R=19 and R=20 at threshold 0.85,
  //    while unit='task_rule' keeps wilson95.low ≈ 0.59585 (fail) across R=1,19,20,100.
  const cfgRun = loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'floor', unit: 'run', min_wilson_low: 0.85, required: true }]
  })
  const cfgTask = loadAggregateConfig({
    version: 1,
    task_pass_rule: 'all',
    reliability_gates: [{ id: 'floor', unit: 'task_rule', min_wilson_low: 0.85, required: true }]
  })
  for (const [R, expectedRunStatus] of [[19, 'fail'], [20, 'pass']]) {
    const tasks = makeTasks([R, R, R, R, R, R, R, R, R, 0], R)
    const aggRun = aggregateResults({ tasks }, cfgRun)
    const aggTask = aggregateResults({ tasks }, cfgTask)
    assert.equal(aggRun.verdict.status, expectedRunStatus)
    assert.equal(aggRun.groups.cand.binary.wilson95.low < 0.85, R === 19)
    assert.equal(aggTask.verdict.status, 'fail')
    assert.ok(Math.abs(aggTask.groups.cand.taskBinary.wilson95.low - 0.59585) < 0.0005)
    assert.equal(aggTask.groups.cand.taskMean.equalWeightedPassRate, 0.9)
  }
  for (const R of [1, 100]) {
    const aggTask = aggregateResults({ tasks: makeTasks([R, R, R, R, R, R, R, R, R, 0], R) }, cfgTask)
    assert.equal(aggTask.verdict.status, 'fail')
    assert.ok(Math.abs(aggTask.groups.cand.taskBinary.wilson95.low - 0.59585) < 0.0005)
  }

  // 3. Rotating 10 tasks each passing 18/20 (wilson-probe Case 2):
  const rotatingTasks = makeTasks(Array(10).fill(18), 20)
  for (const [rule, expectedTaskPass] of [['all', 0], ['majority', 1], ['any', 1]]) {
    const cfg = loadAggregateConfig({ version: 1, task_pass_rule: rule })
    const agg = aggregateResults({ tasks: rotatingTasks }, cfg)
    assert.equal(agg.groups.cand.binary.passRate, 0.9)
    assert.equal(agg.groups.cand.taskBinary.passRate, expectedTaskPass)
    assert.ok(Math.abs(agg.groups.cand.taskMean.equalWeightedPassRate - 0.9) < 1e-12)
    assert.ok(agg.groups.cand.taskMean.passRateDispersion.sd < 1e-12)
    assert.ok(agg.groups.cand.taskMean.passRateDispersion.se < 1e-12)
  }

  // 4. min_tasks returns inconclusive when evaluatedTasks or decisiveTasks < min_tasks
  const cfgMinTasks = loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'tm', unit: 'task_mean', min_tasks: 5, min_repeats: 2, min_pass_rate: 0.8, required: true }]
  })
  const aggSmall = aggregateResults({ tasks: makeTasks([2, 2, 2], 2) }, cfgMinTasks)
  assert.equal(aggSmall.verdict.status, 'inconclusive')
  assert.match(aggSmall.verdict.explain, /tm/i)

  const cfgMinRepeats = loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'tm', unit: 'task_mean', min_tasks: 2, min_repeats: 3, min_pass_rate: 0.8, required: true }]
  })
  const aggFewReps = aggregateResults({ tasks: makeTasks([2, 2], 2) }, cfgMinRepeats)
  assert.equal(aggFewReps.verdict.status, 'inconclusive')
  assert.match(aggFewReps.verdict.explain, /tm/i)

  // Verify evidence.unit and detailed explanations on treatment comparisons
  const cmpTasks = makeTasks([2, 2, 2], 2).map(t => ({
    ...t,
    arms: [
      { name: 'base-1', group: 'base', repeat: 1, resultId: `${t.taskId}-b-1`, verdict: { status: 'pass', score: 1 }, evaluators: [], resources: {} },
      { name: 'base-2', group: 'base', repeat: 2, resultId: `${t.taskId}-b-2`, verdict: { status: 'pass', score: 1 }, evaluators: [], resources: {} },
      ...t.arms
    ]
  }))
  const cmpSmall = aggregateResults({ tasks: cmpTasks, baseline: 'base' }, cfgMinTasks)
  assert.equal(cmpSmall.comparisons[0].gates[0].verdict.status, 'inconclusive')
  assert.match(cmpSmall.comparisons[0].gates[0].verdict.explain, /min_tasks/i)
  const cmpFewReps = aggregateResults({ tasks: cmpTasks, baseline: 'base' }, cfgMinRepeats)
  assert.equal(cmpFewReps.comparisons[0].gates[0].verdict.status, 'inconclusive')
  assert.match(cmpFewReps.comparisons[0].gates[0].verdict.explain, /minRepeatsPerTask/i)

  const cmpAgg = aggregateResults({ tasks: cmpTasks, baseline: 'base' }, loadAggregateConfig({
    version: 1,
    reliability_gates: [{ id: 'tm', unit: 'task_mean', min_tasks: 3, min_repeats: 2, min_pass_rate: 0.9, required: true }]
  }))
  assert.equal(cmpAgg.comparisons[0].gates[0].evidence.unit, 'task_mean')
  assert.equal(cmpAgg.comparisons[0].gates[0].verdict.status, 'pass')
})

test('Increment C (C1-C5): paired_task_delta noise gates, weighting, exclusions, zero-dispersion, and legacy configHash stability', () => {
  // Helper to build tasks from [baseVal, treatVal, repeats] tuples
  const makePairTasks = (spec, { statusOverride } = {}) => spec.map(([bVal, tVal, reps], idx) => {
    const taskId = `t-${idx + 1}`
    const arms = []
    for (let r = 1; r <= reps; r++) {
      const bStatus = statusOverride?.(idx, 'base', r) ?? 'pass'
      const tStatus = statusOverride?.(idx, 'treat', r) ?? 'pass'
      arms.push({
        name: `base-${r}`, group: 'base', repeat: r, resultId: `${taskId}-b-${r}`,
        verdict: { status: bStatus, score: bStatus === 'pass' ? 1 : 0 }, evaluators: [],
        resources: bVal === null ? {} : { steps: bVal }
      })
      arms.push({
        name: `treat-${r}`, group: 'treat', repeat: r, resultId: `${taskId}-t-${r}`,
        verdict: { status: tStatus, score: tStatus === 'pass' ? 1 : 0 }, evaluators: [],
        resources: tVal === null ? {} : { steps: tVal }
      })
    }
    return { taskId, arms }
  })

  // C1 & C2: identical per-task deltas (+5 steps saved) across wide vs narrow baselines
  const c1Tasks = makePairTasks([[10, 5, 1], [50, 45, 1], [90, 85, 1]])
  const c2Tasks = makePairTasks([[49, 44, 1], [50, 45, 1], [51, 46, 1]])

  const cfgLegacy = loadAggregateConfig({
    version: 1,
    baseline: 'base',
    noise_gates: [{ id: 'steps-down', metric: 'resources.steps', direction: 'lower', estimator: 'mad', multiplier: 2, min_repeats: 3, required: true }]
  })
  const cfgLegacyExplicit = loadAggregateConfig({
    version: 1,
    baseline: 'base',
    noise_gates: [{ id: 'steps-down', metric: 'resources.steps', direction: 'lower', estimator: 'mad', multiplier: 2, min_repeats: 3, required: true, mode: 'pooled_legacy' }]
  })
  assert.notEqual(cfgLegacy.configHash, cfgLegacyExplicit.configHash)
  assert.equal('mode' in cfgLegacy.config.noise_gates[0], false)

  // Legacy pooled C1 fails (threshold ~118.608) while C2 passes (threshold ~2.9652)
  const c1Legacy = aggregateResults({ tasks: c1Tasks }, cfgLegacy)
  const c2Legacy = aggregateResults({ tasks: c2Tasks }, cfgLegacy)
  assert.equal(c1Legacy.comparisons[0].gates[0].verdict.status, 'fail')
  assert.equal(c1Legacy.comparisons[0].gates[0].evidence.mode, 'pooled_legacy')
  assert.ok(Math.abs(c1Legacy.comparisons[0].gates[0].evidence.threshold - 118.608) < 0.01)
  assert.equal(c2Legacy.comparisons[0].gates[0].verdict.status, 'pass')
  assert.ok(Math.abs(c2Legacy.comparisons[0].gates[0].evidence.threshold - 2.9652) < 0.01)

  // Paired C1 & C2 give identical center, noise=0, verdict=pass, and zeroDispersionWarning=true
  const cfgPaired = loadAggregateConfig({
    version: 1,
    baseline: 'base',
    noise_gates: [{ id: 'steps-down', metric: 'resources.steps', direction: 'lower', estimator: 'mad', multiplier: 2, min_repeats: 3, mode: 'paired_task_delta', required: true }]
  })
  const c1Paired = aggregateResults({ tasks: c1Tasks }, cfgPaired)
  const c2Paired = aggregateResults({ tasks: c2Tasks }, cfgPaired)
  const g1 = c1Paired.comparisons[0].gates[0]
  const g2 = c2Paired.comparisons[0].gates[0]
  assert.equal(g1.verdict.status, 'pass')
  assert.equal(g2.verdict.status, 'pass')
  assert.equal(g1.evidence.improvement, 5)
  assert.equal(g2.evidence.improvement, 5)
  assert.equal(g1.evidence.noise, 0)
  assert.equal(g2.evidence.noise, 0)
  assert.equal(g1.evidence.zeroDispersionWarning, true)
  assert.equal(g2.evidence.zeroDispersionWarning, true)
  assert.equal(g1.evidence.pairingLevel, 'repeat_paired')
  assert.match(g1.evidence.inferenceNote, /zero dispersion/i)

  // C3: Simpson's / repeat imbalance [[10,5,1],[10,12,4],[10,10,1]]
  const c3Tasks = makePairTasks([[10, 5, 1], [10, 12, 4], [10, 10, 1]])
  const cfgTaskEqual = loadAggregateConfig({
    version: 1,
    baseline: 'base',
    noise_gates: [{ id: 'steps-down', metric: 'resources.steps', direction: 'lower', estimator: 'se', multiplier: 0.1, min_tasks: 3, mode: 'paired_task_delta', weighting: 'task_equal', required: true }]
  })
  const cfgRunWeighted = loadAggregateConfig({
    version: 1,
    baseline: 'base',
    noise_gates: [{ id: 'steps-down', metric: 'resources.steps', direction: 'lower', estimator: 'se', multiplier: 0.1, min_tasks: 3, mode: 'paired_task_delta', weighting: 'run_weighted', required: true }]
  })
  const c3Eq = aggregateResults({ tasks: c3Tasks }, cfgTaskEqual).comparisons[0].gates[0]
  const c3Rw = aggregateResults({ tasks: c3Tasks }, cfgRunWeighted).comparisons[0].gates[0]
  assert.equal(c3Eq.evidence.taskEqualImprovement, 1)
  assert.equal(c3Eq.evidence.runWeightedImprovement, -0.5)
  assert.equal(c3Eq.evidence.improvement, 1)
  assert.equal(c3Rw.evidence.improvement, -0.5)
  assert.equal(c3Eq.evidence.noise, c3Rw.evidence.noise)
  assert.equal(c3Rw.verdict.status, 'fail')

  // C4: exclusions (missing/non-finite/unpaired) & quality hard gate dominates cheaper resource delta
  const c4Tasks = [
    ...makePairTasks([[10, 5, 1], [20, 10, 1], [30, 15, 1]], {
      statusOverride: (idx, side) => (idx === 0 && side === 'treat' ? 'fail' : 'pass')
    }),
    {
      taskId: 't-missing-base',
      arms: [
        { name: 'base-1', group: 'base', repeat: 1, resultId: 'mb-b', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: {} },
        { name: 'treat-1', group: 'treat', repeat: 1, resultId: 'mb-t', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: 5 } }
      ]
    },
    {
      taskId: 't-missing-treat',
      arms: [
        { name: 'base-1', group: 'base', repeat: 1, resultId: 'mt-b', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: 10 } },
        { name: 'treat-1', group: 'treat', repeat: 1, resultId: 'mt-t', verdict: { status: 'error', score: null }, evaluators: [], resources: {} }
      ]
    },
    {
      taskId: 't-non-finite',
      arms: [
        { name: 'base-1', group: 'base', repeat: 1, resultId: 'nf-b', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: Number.NaN } },
        { name: 'treat-1', group: 'treat', repeat: 1, resultId: 'nf-t', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: 5 } }
      ]
    },
    {
      taskId: 't-unpaired',
      arms: [
        { name: 'treat-1', group: 'treat', repeat: 1, resultId: 'up-t', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: 1 } }
      ]
    }
  ]
  const cfgC4 = loadAggregateConfig({
    version: 1,
    baseline: 'base',
    regression_gate: { max_count: 0, required: true },
    noise_gates: [{ id: 'steps-down', metric: 'resources.steps', direction: 'lower', min_tasks: 3, mode: 'paired_task_delta', required: false }]
  })
  const c4Agg = aggregateResults({ tasks: c4Tasks }, cfgC4)
  const c4Noise = c4Agg.comparisons[0].gates.find(g => g.id === 'steps-down')
  assert.equal(c4Noise.evidence.excludedReasons.missing_baseline_metric, 1)
  assert.equal(c4Noise.evidence.excludedReasons.missing_treatment_metric, 1)
  assert.equal(c4Noise.evidence.excludedReasons.non_finite_metric, 1)
  assert.equal(c4Noise.evidence.excludedReasons.unpaired_task, 1)
  assert.equal(c4Noise.evidence.denominators.includedTasks, 3)
  assert.equal(c4Noise.evidence.denominators.excludedTasks, 4)
  // Quality regression + error still dominates even though noise gate passes
  assert.equal(c4Agg.comparisons[0].gates.find(g => g.id === 'regression_gate').verdict.status, 'fail')
  assert.equal(c4Agg.comparisons[0].verdict.status, 'error')

  // C5: min_tasks -> inconclusive, 0 paired tasks -> inconclusive, validation rejects invalid enums
  const cfgMinTasks4 = loadAggregateConfig({
    version: 1,
    baseline: 'base',
    noise_gates: [{ id: 'steps-down', metric: 'resources.steps', direction: 'lower', min_tasks: 4, mode: 'paired_task_delta', required: true }]
  })
  const c5Small = aggregateResults({ tasks: c1Tasks }, cfgMinTasks4)
  assert.equal(c5Small.comparisons[0].gates[0].verdict.status, 'inconclusive')
  assert.match(c5Small.comparisons[0].gates[0].verdict.explain, /required=4/)

  const c5Zero = aggregateResults({
    tasks: [
      { taskId: 'a', arms: [{ name: 'b1', group: 'base', repeat: 1, resultId: 'z1', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: 10 } }] },
      { taskId: 'b', arms: [{ name: 't1', group: 'treat', repeat: 1, resultId: 'z2', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: 5 } }] }
    ]
  }, cfgPaired)
  assert.equal(c5Zero.comparisons[0].gates[0].verdict.status, 'inconclusive')
  assert.match(c5Zero.comparisons[0].gates[0].verdict.explain, /pairedTasks=0/)

  // A/A single-group preserves mode/weighting metadata
  const aaAgg = aggregateResults({ tasks: [{ taskId: 'a', arms: [{ name: 'b1', group: 'base', repeat: 1, resultId: 'aa1', verdict: { status: 'pass', score: 1 }, evaluators: [], resources: { steps: 10 } }] }] }, cfgRunWeighted)
  assert.equal(aaAgg.verdict.status, 'inconclusive')

  assert.throws(() => loadAggregateConfig({
    version: 1,
    noise_gates: [{ id: 'n', metric: 'resources.steps', direction: 'lower', mode: 'bogus' }]
  }), /Invalid noise_gates\[0\]\.mode/)
  assert.throws(() => loadAggregateConfig({
    version: 1,
    noise_gates: [{ id: 'n', metric: 'resources.steps', direction: 'lower', mode: 'paired_task_delta', weighting: 'bogus' }]
  }), /Invalid noise_gates\[0\]\.weighting/)
  assert.throws(() => loadAggregateConfig({
    version: 1,
    noise_gates: [{ id: 'n', metric: 'resources.steps', direction: 'lower', mode: 'paired_task_delta', min_tasks: 0 }]
  }), /Invalid noise_gates\[0\]\.min_tasks/)
  assert.throws(() => loadAggregateConfig({
    version: 1,
    noise_gates: [{ id: 'n', metric: 'resources.steps', direction: 'lower', mode: 'paired_task_delta', min_tasks: 1 }]
  }), /Invalid noise_gates\[0\]\.min_tasks/)
  assert.throws(() => loadAggregateConfig({
    version: 1,
    noise_gates: [{ id: 'n', metric: 'resources.steps', direction: 'lower', weighting: 'run' }]
  }), /requires mode "paired_task_delta"/)
  assert.throws(() => loadAggregateConfig({
    version: 1,
    noise_gates: [{ id: 'n', metric: 'resources.steps', direction: 'lower', mode: 'pooled_legacy', min_tasks: 2 }]
  }), /requires mode "paired_task_delta"/)
})



