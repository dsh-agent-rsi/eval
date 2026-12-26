# Eval CLI · JSON v1

[简体中文](PROTOCOL.zh-CN.md) · [README](README.md)

Pass one UTF-8 JSON object to `dsh-eval --json` (or `dsh-rsi-eval --json`) on stdin. The Node CLI writes one JSON object on stdout. On invalid input or invocation failure, the CLI exits `1` and writes `{"schemaVersion":1,"producer":"dsh-agent-rsi/eval","error":{"message":"..."}}` to stdout. When `--fail-on-error` (or JSON `"failOnError": true`) is passed to `evaluate`, `compare`, or `aggregate` and the output contains an evaluation error status, the CLI still writes the full JSON result to stdout and exits `2` (`0` otherwise, including `pass`, `fail`, and `inconclusive`).

```bash
printf '{"action":"evaluate","result":"replay-run.json","spec":"evaluation.yaml"}\n' | dsh-eval --json
```

## CLI Actions

| action | Required fields | Optional fields | Notes |
| --- | --- | --- | --- |
| `validate` | `spec` | — | Validates an evaluation spec (YAML or JSON) without executing evaluators |
| `evaluate` | `result`, `spec` | `failOnError` | Evaluates one replay `run` result against all single-scope evaluators |
| `compare` | `result`, `spec` | `failOnError` | Evaluates every arm in a replay `compare` result, computes deltas/Pareto, and runs pairwise evaluators |
| `aggregate` | `result` | `config`, `failOnError` | Offline statistical aggregation across repeats and tasks: Wilson 95% CI, dispersion (`sd`, scaled `MAD`, `IQR`), exact one-sided McNemar, and noise/reliability gates |

- CLI flags:
  - `dsh-eval validate --spec <FILE>`
  - `dsh-eval evaluate --result (<FILE> | -) --spec <FILE> [--fail-on-error]`
  - `dsh-eval compare --result (<FILE> | -) --spec <FILE> [--fail-on-error]`
  - `dsh-eval aggregate --result (<FILE> | -) [--config <FILE>] [--fail-on-error]`
  - `dsh-eval --json` (reads one JSON request from stdin; `result`, `spec`, and `config` may be file paths or inline objects; accepts boolean `failOnError` on `evaluate`/`compare`/`aggregate`)
  - `dsh-eval --version` / `-v`
  - `dsh-eval --help` / `-h`
- `--fail-on-error` / `failOnError: true`: exits with code `2` when `verdict.status === "error"`, any arm/comparison has `status: "error"`, or a multi-group `aggregate` baseline has `binary.error > 0` (full JSON stdout is always emitted).
- `--result -` reads the result JSON from stdin (`aggregate` accepts either an object or a JSON array of `compare` results).

## Spec Schema (v1)

Specs are UTF-8 YAML or JSON objects. Unknown keys are rejected.

| Field | Required | Description |
| --- | --- | --- |
| `version` | yes | Must be `1` |
| `task` | no | Task identifier string |
| `description` | no | Free-form spec description |
| `score_from` | no | Evaluator `id` whose finite numeric `verdict.score` populates the top-level `verdict.score` |
| `evaluators` | yes | Non-empty array of evaluator definitions |

### Common evaluator fields

- `id` (required, unique): `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
- `type` (required): `"metric" | "diff" | "command" | "external"`
- `required` (optional boolean, default `false`): marks a hard gate
- `description` (optional string)
- `run_if_status` (optional non-empty string array): skip evaluator when `result.status` is not listed

### `metric`

Asserts on a dot-path field in `result` (e.g. `status`, `usage.outputTokens`, `toolErrors`). Prototype segments (`__proto__`, `constructor`, `prototype`) are rejected.

- `field` (required)
- At least one operator:
  - Numeric: `min` (`>=`), `max` (`<=`), `gt` (`>`), `lt` (`<`). Non-finite, `null`, or missing values return `inconclusive` (never coerced to `0`).
  - Equality / set: `equals`, `not_equals`, `in` (non-empty array of primitives). Missing paths return `inconclusive`; explicit `null` is compared as `null`.
  - String: `contains`, `matches` (regex string). Non-string or missing values return `inconclusive`.

### `diff`

Checks touched files (`changedFiles`, `addedFiles`, `deletedFiles`). Prefers `result.workspaceDiff` when present; otherwise computes an isolated Git diff of tracked and non-ignored untracked files in `result.cwd` against `result.snapshot.tree || result.snapshot.commit || "HEAD"` (using `result.store/snapshots.git/objects` as an alternate object dir when available). Returns `inconclusive` if neither is available.

- At least one rule:
  - `forbidden_paths`: POSIX glob array — no touched file may match
  - `allowed_paths`: POSIX glob array — every touched file must match at least one
  - `required_paths`: POSIX glob array — each pattern must match at least one touched file
  - `max_files`: non-negative integer
  - `require_changes`: boolean

Glob rules: `**` matches zero or more path segments (`**/x`, `dir/**`), `*` matches within one segment, `?` matches one non-`/` character.

### `command`

Runs a deterministic test or check command.

- `command` (required): non-empty string (run via shell) or non-empty string array (exec directly without shell)
- `expected_exit_code` (optional integer, default `0`)
- `timeout_ms` (optional integer `1..3600000`, default `60000`)
- `cwd` (optional string): defaults to `result.cwd`; `"spec_dir"` resolves to the spec file's directory; other relative paths resolve against `spec_dir`
- `isolate` (optional boolean, default `false`): copies `cwd` into a temporary directory before executing and deletes it afterward
- `overlay` (optional array of `{ from, to }`): requires `isolate: true`. Copies `from` (resolved against `spec_dir`) into relative `to` inside the isolated directory (no absolute paths or `..` traversal)
- `sandbox` (optional `"none" | "clean_env" | "bwrap"`, default `"none"` unless `DSH_EVAL_COMMAND_SANDBOX` is set): `"clean_env"` strips host secret/vault environment variables and points `HOME`/`TMPDIR` at a disposable scratch directory; `"bwrap"` (Linux only, requires `isolate: true`) executes inside a Bubblewrap mount/PID/IPC/network namespace with `--clearenv`, mounting only system read-only runtimes and `/work` (zero access to host `/home`, `spec_dir`, or vault files)
- `allow_network` (optional boolean, default `false`): only valid when `sandbox: "bwrap"`; shares host network when `true`
- `env` (optional object of string values)
- `stdout_contains` (optional string)
- `stdout_matches` (optional regex string)

Timeouts, sandbox launch failures, and spawn errors produce `status: "error"`. `evidence` includes `stdoutTail` and `stderrTail` (up to the last 4096 UTF-8 bytes each).

### `external`

Delegates evaluation (e.g. trajectory inspection, LLM-as-judge, pairwise preference) to an external executable using a stdin/stdout JSON contract.

- `command` (required): non-empty string or non-empty string array
- `timeout_ms` (optional integer `1..3600000`, default `120000`)
- `scope` (optional): `"single"` (default) or `"pairwise"`
- `swap_order` (optional boolean, default `false`): only valid when `scope: "pairwise"`. Runs `(baseline, treatment)` and `(treatment, baseline)` in neutral `candidateA`/`candidateB` slots; requires both winner and verdict status agreement (and rejects `inconclusive`/`skipped` runs), otherwise returns `status: "inconclusive"`, `winner: "tie"`. Records `evidence.winnerConsistent`, `evidence.statusConsistent`, and `evidence.scoreDelta`.
- `min_score` (optional finite number): only valid when `scope: "single"`. Allows the executable to omit `status` and enforces `score >= min_score` (`pass`) vs `score < min_score` (`fail`), or `inconclusive` when `score` is `null`. Explicit `"error"`, `"inconclusive"`, or `"skipped"` statuses are preserved.
- `expose_fields` (optional non-empty array of dot-paths): only valid when `scope: "pairwise"`. Explicitly exposes additional fields from each arm's `result` under `candidateA.extra` / `candidateB.extra` (prototype segments rejected).
- `expose_evaluator_explain` (optional boolean, default `false`): only valid when `scope: "pairwise"`. When `false`, blind `evaluators[].verdict` omits `explain` and exposes only `{ status, score }`.
- `run_if_status`: for `scope: "pairwise"`, both `baseline.status` and `treatment.status` must be in `run_if_status`; otherwise the evaluator is skipped without invoking the external executable.
- `config` (optional plain object, default `{}`)
- `env` (optional object of string values)

#### Stdin payload (`single`)

```json
{
  "schemaVersion": 1,
  "scope": "single",
  "task": "fix-login-bug",
  "specDir": "/path/to/spec",
  "evaluator": { "id": "judge", "config": {} },
  "result": { "...": "replay run result" },
  "workspaceDiff": {
    "source": "result",
    "hasChanges": true,
    "changedFiles": [],
    "addedFiles": [],
    "deletedFiles": [],
    "stat": "",
    "patch": "",
    "patchTruncated": false
  }
}
```

#### Stdin payload (`pairwise`)

Candidates are passed in neutral `candidateA` and `candidateB` slots using an explicit whitelist (`finalText`, `status`, sanitized `workspaceDiff`, sanitized `evaluators` with `id`/`type`/`required`/minimal `verdict: { status, score }`, plus optional `extra` from `expose_fields`). Fields such as `name`, `variant`, `cwd`, `id`, `parent`, `model`, `replay`, `store`, `provenance`, evaluator `evidence`, and (unless `expose_evaluator_explain: true`) `verdict.explain` are omitted by default to prevent identity leakage during blind judging:

```json
{
  "schemaVersion": 1,
  "scope": "pairwise",
  "task": "fix-login-bug",
  "specDir": "/path/to/spec",
  "evaluator": { "id": "ab-judge", "config": {} },
  "candidateA": {
    "finalText": "...",
    "status": "completed",
    "workspaceDiff": null,
    "evaluators": [{ "id": "unit-tests", "type": "command", "required": true, "verdict": { "status": "pass", "score": 1 } }]
  },
  "candidateB": {
    "finalText": "...",
    "status": "completed",
    "workspaceDiff": null,
    "evaluators": [{ "id": "unit-tests", "type": "command", "required": true, "verdict": { "status": "pass", "score": 1 } }]
  }
}
```

#### Stdout response

The executable must exit `0` and write one UTF-8 JSON object to stdout:

```json
{
  "status": "pass",
  "score": 0.92,
  "explain": "Meets all stated requirements without side effects.",
  "winner": "B",
  "evidence": {
    "notes": "...",
    "judge": {
      "model": "gpt-4.1",
      "promptHash": "sha256:...",
      "usage": { "inputTokens": 800, "outputTokens": 120 },
      "temperature": 0,
      "samples": 1
    }
  }
}
```

- `status` (required unless `min_score` is set): `"pass" | "fail" | "inconclusive" | "error" | "skipped"`
- `explain` (required): non-empty string
- `score` (optional): finite number or `null`
- `winner` (optional, pairwise only): `"A" | "B" | "tie"` (mapped internally to `"baseline" | "treatment" | "tie"`)
- `evidence` (optional object). For LLM judges, putting metadata under `evidence.judge` (`{ model?, promptHash?, usage?, temperature?, samples? }`) is recommended for cost tracking and reproducibility.

Nonzero exit codes, timeouts, malformed JSON, or invalid fields produce `verdict.status: "error"`.

## Verdict Structure & Aggregation

Both top-level results and individual evaluators use the same object shape:

```json
{
  "status": "pass",
  "score": null,
  "explain": "All 2 required gates passed."
}
```

- Individual evaluator `status`: `"pass" | "fail" | "inconclusive" | "error" | "skipped"`
- Top-level `status`: `"pass" | "fail" | "inconclusive" | "error"`
- `score` defaults to `null` (no forced composite score). If `score_from` names an evaluator with a finite numeric `verdict.score`, that value is surfaced.
- Precedence across `required: true` gates (or across all evaluators when none are marked `required: true`):
  1. any `error` → `"error"`
  2. any `fail` → `"fail"`
  3. any `inconclusive` (or `skipped` gate; or all evaluators `skipped` when no gates exist) → `"inconclusive"`
  4. otherwise → `"pass"` (appending a brief note when advisory checks failed/errored)

## Responses

### `validate`

Returns `schemaVersion: 1`, `producer: "dsh-agent-rsi/eval"`, `action: "validate"`, `task`, `valid: true`, `evaluatorCount`, `evaluators` (summary list), and `provenance` (`specHash`, `specPath`).

### `evaluate`

Returns `schemaVersion: 1`, `producer: "dsh-agent-rsi/eval"`, `action: "evaluate"`, optional `project` (propagated when `result.project` is a valid non-empty string), `task`, `verdict`, `evaluators` (each with `id`, `type`, `required`, `durationMs`, `verdict`, `evidence`), `resources` (normalized numeric resource/usage snapshot, non-finite values as `null`), and `provenance` (`specHash`, `specPath`, `resultId`, `resultStatus`, `durationMs`).

### `compare`

Accepts flat arm objects produced by `dsh-replay compare` (as well as `{ name, result, workspaceDiff? }` objects). Uses `comparison.baseline` when specified (throwing an error if the named arm does not exist), otherwise `arms[0]`.

Returns `schemaVersion: 1`, `producer: "dsh-agent-rsi/eval"`, `action: "compare"`, optional `project` (reduced from top-level and arm `project` labels; throws if two distinct non-null project labels conflict or if arms are partially tagged without a top-level `project`), `task`, `baseline`, `verdict`, `arms` (per-arm `name`, optional `group`/`repeat` preserved from `dsh-replay compare --repeats`, `verdict`, `evaluators`, `resources`, `resultStatus`, `resultId`), `comparisons` (per treatment arm: `name`, `singleVerdict`, `pairwiseVerdict`, `admissionVerdict`, `gateChange`, `evaluatorDeltas`, `resourceDeltas`, `pareto`, and optional `pairwise`), and `provenance` (`specHash`, `specPath`, `parent`, `armCount`, `durationMs`).

- `admissionVerdict`: aggregates both single-arm evaluators and pairwise evaluators for that treatment arm. Top-level `verdict` follows `baseline` and `admissionVerdict` (and `gateChange` is derived from `admissionVerdict`), so a failing `required: true` pairwise check always blocks admission while an advisory (`required: false`) pairwise error does not override an admitted `pass`.
- `gateChange`: `"maintained_pass" | "improved_to_pass" | "regressed_from_pass" | "still_failing" | "error_or_inconclusive"`
- `pareto`: computed strictly over evaluated dimensions (`verdict.status`, each evaluator's status and numeric score, and `pairwise:<id>` winners). Raw resource metrics remain in `resourceDeltas` without assumed directionality.
  - `relation`: `"dominates" | "dominated" | "tradeoff" | "equal" | "incomparable"`. Returns `"incomparable"` whenever unknown dimensions exist without a confirmed tradeoff (so missing metrics never produce a false `"dominates"`).
  - `observedRelation`: comparison across only the observed dimensions.
- `resourceDeltas`: numeric diffs (`treatment - baseline`, or `null` if either side is non-finite) for `steps`, `modelCalls`, `toolCalls`, `toolErrors`, `durationMs`, and `usage.{inputTokens,cacheReadTokens,cacheWriteTokens,outputTokens,reasoningTokens}`. When either arm carries `tree` or `subagents`, `resourceDeltas.tree` (same shape minus `durationMs`) and `resourceDeltas.subagentCount` are also attached, and `arms[].resources` preserves compact `tree` and `subagents` (`count`, `activations`, `maxDepth`, `failed`, `accountingComplete`, `concurrentWriters`) summaries.

### `aggregate`

Offline statistical aggregation across repeated samples and/or multiple tasks. Accepts:

1. A single `eval compare` JSON object (e.g. from `dsh-replay compare --repeats 5`)
2. An array of `eval compare` JSON objects (`N` tasks)
3. `{ tasks: [...], baseline? }` where each entry is an `eval compare` object (optional `taskId`)
4. `{ runs: [...], baseline? }` where each entry is an `eval evaluate` object (grouped by `task` → `group`)

Optional YAML/JSON config (`version: 1`, unknown keys rejected):

```yaml
version: 1
baseline: baseline
task_pass_rule: all   # all | majority | any
allow_mixed_projects: false   # optional boolean; default false fails closed on mixed or partially tagged projects
merge_task_batches: false     # optional boolean; when true, coalesces multiple incremental compare batches for the same taskId while preserving batch-local pairwise admissionVerdicts and still rejecting duplicate resultId

pricing:                      # optional per-1M USD pricing table for cost estimation
  deepseek-flash:
    input_miss: 0.30
    input_hit: 0.006
    output: 1.20
untracked_sources: []         # optional string[] marking external unmonitored cost sources (forces cost.accountingComplete = false)

mcnemar:
  alpha: 0.05
  required: true

regression_gate:
  max_rate: 0               # max regressedCount / baselinePassCount (pass -> fail)
  max_strict_rate: 0        # max nonPassFromPassCount / strictBaselinePassCount (pass -> fail | inconclusive)
  max_count: 0              # max pass -> fail task count
  max_non_pass_from_pass: 0 # max pass -> fail | inconclusive task count
  require_complete_pairs: true
  required: true

noise_gates:
  - id: quality-gain
    metric: verdict.score   # passRate | verdict.score | evaluator:<id>.score | resources.<field> | resources.usage.<field> | resources.tree.<field> | resources.tree.usage.<field> | resources.subagents.<field>
    direction: higher       # higher | lower
    estimator: mad          # mad | sd | se
    multiplier: 2
    min_delta: 0.05         # zero-variance floor
    min_repeats: 3
    required: true

reliability_gates:
  - id: stability
    unit: run               # run (default, omitted when unset for configHash stability) | task_rule | task_mean
    min_tasks: 1            # optional min distinct evaluated/decisive tasks
    min_pass_rate: 0.8
    min_strict_pass_rate: 0.8
    min_wilson_low: 0.5     # supported for unit: run | task_rule (rejected for task_mean)
    max_errors: 0
    max_inconclusive_rate: 0.1
    require_no_flaky: false
    min_repeats: 3          # total runs for unit: run; min repeats per task for task_rule | task_mean
    required: false
```

Returns `schemaVersion: 1`, `producer: "dsh-agent-rsi/eval"`, `action: "aggregate"`, optional `project` (when all tasks/runs share one project) or `projects` + `untaggedTaskCount` (when `allow_mixed_projects: true` and multiple or partially tagged projects are combined), `baseline`, `taskCount`, `taskPassRule`, `verdict`, `groups` (per-group `flakyTasks`, `binary` and `singleBinary` with `passRate`, `strictPassRate`, `passAll`, `flaky`, `wilson95`; `taskBinary` and `singleTaskBinary`; `taskMean` with equal-weighted `equalWeightedPassRate`, `passRateDispersion`, `equalWeightedStrictPassRate`, `strictPassRateDispersion`, `configuredTaskCount`, `evaluatedTaskCount`, `decisiveTaskCount`, `missingTaskCount`, `minRepeatsPerTask`, `maxRepeatsPerTask`, `minDecisiveRepeatsPerTask`, and `independenceNote`; explicit `denominators` (`configuredTasks`, `evaluatedTasks`, `decisiveTasks`, `excludedInconclusiveTasks`, `totalRuns`, `decisiveRuns`, `errorRuns`, `inconclusiveRuns`); `scores`; `resources`; and `perTask` breakdown including `singleBinary`, `singleTaskOutcome`, and per-run `singleStatus`/`singleScore`/`pairwiseStatus`), `comparisons` (per treatment group vs baseline: `verdict`, task-level `mcnemar` with exact one-sided `pValue`, `underpowered`, `significant`, `status`, paired `regression` summary with `completePairs`, `baselinePassCount`, `strictBaselinePassCount`, `regressedCount`, `nonPassFromPassCount`, `fixedCount`, `regressionRate`, `strictRegressionRate`, `regressedTaskIds`, `nonPassFromPassTaskIds`, `fixedTaskIds`, and evaluated `gates`), and `provenance` (`configHash`, `configPath`, `durationMs`).

- **Project isolation guard**: By default (`allow_mixed_projects: false`), mixing 2+ distinct projects or mixing tagged and untagged entries across tasks (or within `{ runs }`) throws an error; wrapper-level `project` on `{ tasks }` / `{ runs }` is rejected. Setting `allow_mixed_projects: true` omits top-level `project` and emits sorted `projects[]` and `untaggedTaskCount`.
- **Admission integrity & single vs. pairwise separation**: Treatment arms from `compare` inputs use `comparisons[].admissionVerdict` (combining single-arm + required pairwise judges) for effective `binary`/`taskBinary` outcomes, while preserving `singleStatus`, `singleScore`, optional `pairwiseStatus`, `singleBinary`, and `singleTaskBinary` separately so opponent-relative pairwise rejections never erase single-arm pass evidence. Baseline repeats keep their single-arm `verdict`. Configured gates cannot mask evaluation `error` runs as `pass`: unless a required `reliability_gate` explicitly allows the observed count via `max_errors`, any treatment (or A/A) `binary.error > 0` yields `verdict.status: "error"`.
- **Multi-unit reliability gates**: Omitting `unit` and `min_tasks` defaults to `unit: "run"` (and omits those keys from the normalized config so legacy `configHash` values remain stable). Every `reliability_gate` stamps `evidence.unit`, `evidence.unitNote`, `evaluatedTasks`, `decisiveTasks`, `minRepeatsPerTask`, and `maxRepeatsPerTask`. `min_wilson_low` is rejected when `unit: "task_mean"` because per-task pass rates are continuous proportions rather than pooled Bernoulli trials.
- **Anti-duplication**: Multi-task inputs (`taskEntries.length > 1`) require an explicit, unique, non-empty `taskId` or `task` on every entry, and duplicate non-empty `resultId` values across arms/runs are rejected.
- **Exact one-sided McNemar** operates strictly on **task-level paired outcomes** (`b` = fail→pass, `c` = pass→fail), using exact `BigInt` binomial summation for `nd <= 1022` (no floating-point drift at exact boundaries such as `alpha = 0.0625`). Evaluator `error` runs are never counted as task `fail` under `majority`.
- **Noise gates** evaluate strictly on **paired tasks shared by baseline and treatment** (`pairedTasks === 0` yields `"inconclusive"`), using decisive run-level samples consistently across `passRate`, `verdict.score`, `evaluator:<id>.score`, `pairwise:<id>.score`, and `resources.*`.
  - Optional `mode: "paired_task_delta"` (default `"pooled_legacy"`, omitted when unset to preserve legacy `configHash`) computes direction-aware per-task deltas via `evaluatePairedTaskNoiseGate`, supporting `weighting: "task_equal" | "run_weighted"` (point improvement weighted by `min(baselineN, treatmentN)`, dispersion always from task-equal deltas) and `min_tasks >= 2`. Emits `pairingLevel` (`"repeat_paired" | "task_mean_diff" | "mixed"`), `excludedReasons`, `denominators`, `taskEqualImprovement`, `runWeightedImprovement`, `zeroDispersionWarning`, and `inferenceNote`. Quality hard gates always dominate resource deltas. `pooled_legacy` and A/A noise gates stamp `evidence.mode`.
- **Group flakiness & single-group A/A**: Group-level `binary.flaky` reflects whether at least one task had inconsistent repeats (`flakyTasks > 0`), never cross-task difficulty differences. Single-group inputs return `comparisons: []` and still evaluate `reliability_gates`, while never silently passing if a required `mcnemar`, `regression_gate`, or `noise_gates` check cannot run (`"inconclusive"`).
