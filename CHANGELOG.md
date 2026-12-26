# Changelog

All notable changes to `@dsh-agent-rsi/eval` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-26

### Added
- Single-arm vs. opponent-relative pairwise verdict separation on `aggregate` outputs: `perTask[].runs[]` now emits `singleStatus`, `singleScore`, and optional `pairwiseStatus`; `perTask[]` adds `singleBinary` and `singleTaskOutcome`; `groups[g]` adds `singleBinary`, `singleTaskBinary`, and explicit `denominators` (`configuredTasks`, `evaluatedTasks`, `decisiveTasks`, `excludedInconclusiveTasks`, `totalRuns`, `decisiveRuns`, `errorRuns`, `inconclusiveRuns`).
- Multi-unit `reliability_gates` (`RELIABILITY_UNITS`: `"run" | "task_rule" | "task_mean"`) and separate `min_tasks` sample-size guard alongside `min_repeats`. Omitting `unit` and `min_tasks` preserves existing `configHash` values and defaults to `"run"`. Rejects `min_wilson_low` when `unit: "task_mean"`.
- Equal-weighted task summary `groups[g].taskMean` (`configuredTaskCount`, `evaluatedTaskCount`, `decisiveTaskCount`, `missingTaskCount`, `minRepeatsPerTask`, `maxRepeatsPerTask`, `minDecisiveRepeatsPerTask`, `equalWeightedPassRate`, `passRateDispersion`, `equalWeightedStrictPassRate`, `strictPassRateDispersion`, `independenceNote`).
- Explicit `evidence.unit`, `evidence.unitNote`, `evaluatedTasks`, `decisiveTasks`, `minRepeatsPerTask`, and `maxRepeatsPerTask` on every `reliability_gate` evaluation.
- Paired task-level `noise_gates` (`NOISE_MODES`: `"pooled_legacy" | "paired_task_delta"`, `NOISE_WEIGHTINGS`: `"task_equal" | "run_weighted"`, and `min_tasks >= 2`) via `evaluatePairedTaskNoiseGate`, reporting direction-aware per-task deltas, `pairingLevel` (`repeat_paired | task_mean_diff | mixed`), `excludedReasons`, `denominators`, `taskEqualImprovement`, `runWeightedImprovement` (weighted by `min(baselineN, treatmentN)`), `zeroDispersionWarning`, and `inferenceNote`. Omitting `mode`/`weighting`/`min_tasks` preserves legacy `pooled_legacy` behavior and `configHash`; `pooled_legacy` and A/A noise gates now stamp `evidence.mode`.

## [0.4.1] - 2026-12-24

### Added
- Opt-in `--fail-on-error` CLI flag (and boolean JSON `failOnError` field) for `evaluate`, `compare`, and `aggregate`, plus exported `hasEvaluationError(output)` helper in `cli.mjs`. When enabled and the output contains an evaluation error status (including multi-group `aggregate` baseline errors), the CLI still prints the full JSON payload to stdout and exits with code `2` (`0` by default and for `pass`/`fail`/`inconclusive`; `1` for CLI/schema errors).

## [0.4.0] - 2026-12-24

### Added
- Multi-batch run coalescing in `aggregate` (`merge_task_batches: true`), disambiguating per-batch arms across repeated evaluations while preserving strict `resultId` uniqueness.
- Per-task evidence index on `groups[group].perTask[]`, exposing `failedEvaluators` and per-run `runs[]` records (`resultId`, `repeat`, `status`, `score`, `failedEvaluators`).
- Four-bucket, three-state cost accounting and `judgeResources` aggregation (`cost.mjs`), supporting `pricing`, `untracked_sources`, `observedFloorUsd`, and honest `null` totals when usage or pricing is incomplete.
- `command` evaluator execution isolation (`sandbox: "none" | "clean_env" | "bwrap"`, `allow_network`, and controller `DSH_EVAL_COMMAND_SANDBOX` override).

### Changed
- Aligned `README.md` and `README.zh-CN.md` positioning with AI-first RSI infrastructure.

## [0.3.0] - 2026-12-23

### Added
- Paired `regression` summary on every `aggregate` comparison (`pairedTasks`, `excludedTasks`, `unpairedBaselineTasks`, `unpairedTreatmentTasks`, `completePairs`, `baselinePassCount`, `strictBaselinePassCount`, `regressedCount`, `nonPassFromPassCount`, `fixedCount`, `regressionRate`, `strictRegressionRate`, `regressedTaskIds`, `nonPassFromPassTaskIds`, `fixedTaskIds`).
- Optional `regression_gate` in `aggregateConfig` (`max_rate`, `max_strict_rate`, `max_count`, `max_non_pass_from_pass`, `require_complete_pairs`, `required`) and integrity fields in `reliability_gates` (`min_strict_pass_rate`, `max_errors`, `max_inconclusive_rate`); omitting them preserves existing `configHash` values.

### Fixed
- Prevented configured `aggregate` gates (e.g., `reliability_gates` checking decisive `passRate`) from masking treatment/A-A evaluation `error` runs as `pass`: unless a required `reliability_gate` explicitly permits the observed error count via `max_errors`, any `error` run now produces `status: "error"`.

## [0.2.1] - 2026-12-23

### Added
- Stateless `project` label validation and pass-through in `evaluate` and `compare` (reducing matching labels to one task-level `project` and rejecting conflicting labels).
- Fail-closed cross-project isolation guard in `aggregate` across all four input shapes (single compare, array, `{ tasks }`, `{ runs }`): rejects mixed or partially tagged projects by default and rejects wrapper-level `project` keys; supports opt-in `allow_mixed_projects: true` in `aggregateConfig` to emit sorted `projects[]` and `untaggedTaskCount` (preserving existing `configHash` when omitted).

## [0.2.0] - 2026-12-22

### Added
- Pass-through extraction of optional compact `resources.tree` and `resources.subagents` scalar summaries (`count`, `activations`, `maxDepth`, `failed`, `accountingComplete`, `concurrentWriters`) in `evaluate` and `compare`.
- Optional `resourceDeltas.tree` and `resourceDeltas.subagentCount` in `compare` when either arm reports multi-agent tree/subagent metrics.
- `aggregate` resource series and `noise_gates` support for `resources.tree.*`, `resources.tree.usage.*`, and `resources.subagents.*` (`count`, `activations`, `maxDepth`, `failed`), preserving `null` values as `inconclusive`.

## [0.1.0] - 2026-12-22

### Added
- Pure-Node cross-platform CLI (`dsh-eval` and `dsh-rsi-eval`) and ESM library (`index.mjs`) with JSON v1 protocol (`schemaVersion: 1`, `producer: "dsh-agent-rsi/eval"`), supporting `validate`, `evaluate`, `compare`, `aggregate`, `--result -` piping, and `--json` stdin mode.
- Declarative YAML/JSON v1 spec validator (`spec.mjs`) with strict schema/key checks, deterministic `specHash`, glob matching, and cross-platform POSIX path validation for command overlays.
- Uniform `{ status, score, explain }` verdicts with strict gate precedence (`error > fail > inconclusive > pass > skipped`) without forcing a composite score across quality, cost, and latency.
- Deterministic built-in evaluators with zero model SDK dependencies:
  - `metric`: prototype-safe dotted path checks (`equals`, `min`, `max`, `exists`) treating missing/null numeric fields as `inconclusive`.
  - `diff`: workspace path constraints (`forbidden_paths`, `allowed_paths`, `required_paths`, `max_files`, `require_changes`) using precomputed `workspaceDiff` or an isolated Git fallback.
  - `command`: test/script runner with optional temporary workspace isolation (`isolate`), file `overlay`, stdout regex checks, and timeouts.
- Extensible `external` stdin/stdout evaluator contract supporting trajectory checks, LLM-as-judge (`specDir`, `workspaceDiff.patch`/`stat`, `min_score`), and blind pairwise comparison:
  - Strict candidate whitelist isolating blind judges from arm identity metadata and stripping evaluator `verdict.explain` by default (opt-in via `expose_evaluator_explain` and `expose_fields`).
  - `swap_order` verification checking winner consistency, verdict status agreement, and `scoreDelta`.
  - `run_if_status` gating and `admissionVerdict` aggregation so required pairwise failures block admission while advisory pairwise errors stay non-blocking.
- Multi-arm comparison (`compare`) with strict explicit `baseline` validation, `gateChange`, `evaluatorDeltas`, `resourceDeltas`, Pareto `relation` + `observedRelation` (returning `incomparable` when missing dimensions prevent dominance claims), and `group`/`repeat`/`resources` pass-through compatible with `@dsh-agent-rsi/replay` v0.1.4+.
- Offline statistical aggregation (`aggregate` + zero-dependency `stats.mjs`) supporting repeat pass-rate & Wilson 95% confidence intervals, numeric dispersion (`mean`, `median`, `sd`, `se`, consistency-scaled `MAD`, `IQR`), task-level paired exact one-sided McNemar tests (preventing repeat pseudo-replication), noise gates (`mad`/`sd`/`se` with `min_delta` floor), reliability gates, and single-group A/A summaries.
- Automated GitHub Actions CI (`ci.yml`) and tag-driven release workflow (`release.yml`) with Ubuntu + Windows verification, `CHANGELOG.md`-driven GitHub Release notes, tarball checksums, and npm OIDC Trusted Publishing with provenance.
- Adaptive light/dark SVG banners (`assets/banner-light.svg`, `assets/banner-dark.svg`) and bilingual documentation (`README.md`, `README.zh-CN.md`, `PROTOCOL.md`, `PROTOCOL.zh-CN.md`).
