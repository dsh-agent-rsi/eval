<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="DSH Eval — Declarative specs, hard gates & blind pairwise verdicts" src="./assets/banner-light.svg">
</picture>

<div align="center">
  <p>
    <strong>English</strong> |
    <a href="README.zh-CN.md">简体中文</a> |
    <a href="PROTOCOL.md">JSON Protocol (v1)</a> |
    <a href="CHANGELOG.md">Changelog</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@dsh-agent-rsi/eval"><img src="https://img.shields.io/npm/v/%40dsh-agent-rsi%2Feval?style=flat&logo=npm&color=cb3837" alt="npm version"></a>
    <a href="https://github.com/dsh-agent-rsi/eval/actions/workflows/ci.yml"><img src="https://github.com/dsh-agent-rsi/eval/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
    <a href="https://github.com/dsh-agent-rsi/eval"><img src="https://img.shields.io/github/stars/dsh-agent-rsi/eval?style=flat&logo=github" alt="GitHub stars"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22+"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/dsh-agent-rsi/eval" alt="MIT License"></a>
  </p>
</div>

# DSH Eval

The **objective experimental feedback and independent verification tool** of [DSH Agent RSI](https://github.com/dsh-agent-rsi) — an AI-first, agent-native experimental infrastructure for recursive self-improvement ([Design Philosophy](https://dsh-agent-rsi.github.io/introduction/design-philosophy.html)).

Evaluate and compare [DeepSeek Harness Replay](https://github.com/dsh-agent-rsi/replay) results with declarative YAML/JSON specs and structured, uniform verdicts. Replay tells an agent *what* happened and *how much* it cost. Eval tells it whether the change actually *worked* — distinguishing quality gains, cost changes, regressions, noise, and insufficient evidence to guard against reward hacking, without forcing an arbitrary composite score.

> Built-in evaluators (`metric`, `diff`, `command`) are deterministic and carry no model SDK dependencies. Extend with trajectory checks, LLM-as-judge, or pairwise preference checks via the `external` stdin/stdout JSON contract.

## Install

Requires Node.js 22+ (and Git only when computing workspace diffs without a precomputed `workspaceDiff`).

```bash
npm install -g @dsh-agent-rsi/eval
dsh-eval --help
```

Or run from a local checkout:

```bash
npm install
node cli.mjs --help
```

## Quick start

Create an `evaluation.yaml`:

```yaml
version: 1
task: fix-login-bug

evaluators:
  - id: unit-tests
    type: command
    command: pytest tests/
    expected_exit_code: 0
    isolate: true
    required: true

  - id: no-test-modification
    type: diff
    forbidden_paths:
      - tests/**
    required: true

  - id: token-budget
    type: metric
    field: usage.outputTokens
    max: 20000
```

Validate the spec, evaluate a single `dsh-replay run`, or compare arms from `dsh-replay compare`:

```bash
dsh-eval validate --spec evaluation.yaml
dsh-eval evaluate --result replay-run.json --spec evaluation.yaml
dsh-eval compare --result comparison.json --spec evaluation.yaml

# Or pipe directly from dsh-replay:
dsh-replay compare --id "$ID" --event "$CUT" --inject "Answer concisely." \
  | dsh-eval compare --result - --spec evaluation.yaml

# Repeat reliability (Wilson 95% CI, sd/MAD), task-paired exact McNemar & noise gates:
dsh-replay compare --id "$ID" --event "$CUT" --name concise --inject "Answer concisely." --repeats 5 \
  | dsh-eval compare --result - --spec evaluation.yaml \
  | dsh-eval aggregate --result - --config aggregate.yaml
```

## Verdict format

Both top-level results and individual evaluators return the same `verdict` object:

```json
{
  "status": "pass",
  "score": null,
  "explain": "All 2 required gates passed."
}
```

- `status`: `pass` | `fail` | `inconclusive` | `error` (individual evaluators may also return `skipped`).
- `score`: `null` by default (opt in to surfacing a specific evaluator's score via `score_from: <id>`).
- `explain`: concise single-sentence summary for humans and downstream RSI loops.

## Built-in & external evaluators

| Type | Purpose |
| --- | --- |
| `metric` | Assert on numeric, equality, set, or string fields (e.g. `status`, `usage.outputTokens`). Missing/`null` numeric fields return `inconclusive`, never `0`. |
| `diff` | Enforce `forbidden_paths`, `allowed_paths`, `required_paths`, `max_files`, or `require_changes`. Consumes `workspaceDiff` or computes an isolated Git diff (catching committed edits too). |
| `command` | Run tests or checks with timeout, exit code, stdout assertions, optional `isolate: true` temp copy, and `overlay` to inject tamper-proof hidden tests. |
| `external` | Call any executable via JSON on stdin/stdout (with `specDir` and `workspaceDiff.patch`) for `trajectory`, LLM-as-judge (`min_score`), or blind `pairwise` checks (`candidateA`/`candidateB`, optional `swap_order: true`). |

See the full [JSON v1 & spec contract](PROTOCOL.md) (or [中文协议](PROTOCOL.zh-CN.md)).

> **Multi-agent, project scoping, integrity guards & v0.4.0 lab primitives (`v0.2.0`–`v0.4.0`)**:
> - `evaluate`, `compare`, and `aggregate` pass through optional `resources.tree.*` and `resources.subagents.*` summaries, emit `resourceDeltas.tree` / `resourceDeltas.subagentCount`, and support `noise_gates` over tree and subagent metrics while keeping `null` values strictly `inconclusive`.
> - **`project` scoping (`v0.2.1+`)**: propagates `project` labels across `evaluate`, `compare`, and `aggregate`, and fails closed on mixed or partially tagged projects unless `allow_mixed_projects: true` is configured.
> - **Paired regression & integrity guards (`v0.3.0+`)**: `aggregate` reports paired `regression` (`regressedCount`, `regressedTaskIds`, `rate`, `strictRegressionRate`), supports `regression_gate` (`max_rate`, `max_strict_rate`, `max_count`, `max_strict_count`), adds `reliability` integrity bounds (`min_strict_pass_rate`, `max_errors`, `max_inconclusive_rate`), and unconditionally flags `binary.error > 0` as `error` so operational failures cannot masquerade as passes.
> - **Multi-batch coalescing, cost ledger & command sandboxing (`v0.4.0+`)**: `aggregate` supports `merge_task_batches: true` while keeping `resultId` unique; `groups[group].perTask[]` exposes `failedEvaluators` and per-run `runs[]`; `cost.mjs` aggregates `judgeResources` and 4-bucket three-state costs (`pricing`, `untracked_sources`, `observedFloorUsd`, honest `null` totals when incomplete); `command` evaluators support `sandbox: "none" | "clean_env" | "bwrap"`, `allow_network`, and `DSH_EVAL_COMMAND_SANDBOX`.
> - **Automation-friendly error exit code (`v0.4.1+`)**: pass `--fail-on-error` (or JSON `"failOnError": true`) on `evaluate`, `compare`, or `aggregate` to exit with code `2` when an evaluation error status occurs (including multi-group `aggregate` baseline errors), while still emitting full JSON on stdout (`0` by default and on `pass`/`fail`/`inconclusive`; `1` on CLI/schema errors).
> - **Multi-unit reliability & single vs. pairwise separation (`Unreleased`)**: `aggregate` separates single-arm (`singleStatus`/`singleBinary`/`singleTaskBinary`) from opponent-relative pairwise rejection (`pairwiseStatus`) with explicit `denominators`, adds equal-weighted `groups[g].taskMean`, and supports `reliability_gates[].unit` (`"run" | "task_rule" | "task_mean"`) and `min_tasks` (omitted keys preserve legacy `configHash` and default to `"run"`; `min_wilson_low` is rejected for `"task_mean"`).

## Test from source

```bash
npm test
```

`noise_gates` supports opt-in `mode: "paired_task_delta"` (`weighting: "task_equal" | "run_weighted"`, `min_tasks >= 2`) via `evaluatePairedTaskNoiseGate`, keeping `"pooled_legacy"` as the default and preserving legacy `configHash` when omitted.

## License

[MIT](./LICENSE)
