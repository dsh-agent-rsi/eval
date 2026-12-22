# Eval CLI · JSON 协议 v1

[English](PROTOCOL.md) · [README](README.zh-CN.md)

向 `dsh-eval --json`（或 `dsh-rsi-eval --json`）的标准输入传入一个 UTF-8 JSON 对象。CLI 在标准输出返回一个 JSON 对象。输入非法或执行失败时，进程以非零状态码（`1`）退出，并向标准输出写入 `{"schemaVersion":1,"producer":"dsh-agent-rsi/eval","error":{"message":"..."}}`。

```bash
printf '{"action":"evaluate","result":"replay-run.json","spec":"evaluation.yaml"}\n' | dsh-eval --json
```

## CLI 动作

| action | 必填字段 | 说明 |
| --- | --- | --- |
| `validate` | `spec` | 仅校验评测配置（YAML 或 JSON），不执行任何评测器 |
| `evaluate` | `result`, `spec` | 用所有单臂（single）评测器评测一条 replay `run` 结果 |
| `compare` | `result`, `spec` | 评测 replay `compare` 中的每个分支，计算差值、帕累托关系及 pairwise 评测 |

- CLI 参数：
  - `dsh-eval validate --spec <FILE>`
  - `dsh-eval evaluate --result (<FILE> | -) --spec <FILE>`
  - `dsh-eval compare --result (<FILE> | -) --spec <FILE>`
  - `dsh-eval --json`（从 stdin 读取 JSON 请求；`result` 与 `spec` 既可以是文件路径，也可以是内联对象）
  - `dsh-eval --version` / `-v`
  - `dsh-eval --help` / `-h`
- `--result -` 表示从 stdin 读取结果 JSON。

## 评测配置 Schema（v1）

配置为 UTF-8 YAML 或 JSON 对象，未知字段会被直接拒绝。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `version` | 是 | 必须为 `1` |
| `task` | 否 | 任务标识字符串 |
| `description` | 否 | 可选说明 |
| `score_from` | 否 | 指定某个 evaluator 的 `id`，将其有限数值 `verdict.score` 透传到顶层 `verdict.score` |
| `evaluators` | 是 | 非空评测器数组 |

### 通用字段

- `id`（必填且唯一）：`/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
- `type`（必填）：`"metric" | "diff" | "command" | "external"`
- `required`（可选布尔值，默认 `false`）：是否为硬门禁（Hard Gate）
- `description`（可选字符串）
- `run_if_status`（可选非空字符串数组）：当 `result.status` 不在该列表中时跳过

### `metric`

对 `result` 中点分路径字段进行断言（如 `status`、`usage.outputTokens`、`toolErrors`）。禁止 `__proto__`、`constructor`、`prototype` 路径段。

- `field`（必填）
- 至少一个操作符：
  - 数值比较：`min`（`>=`）、`max`（`<=`）、`gt`（`>`）、`lt`（`<`）。缺失、`null` 或非有限数值返回 `inconclusive`（不会把 `null` 当作 `0`）。
  - 相等 / 集合：`equals`、`not_equals`、`in`（非空基础类型数组）。路径缺失返回 `inconclusive`，显式 `null` 按 `null` 比较。
  - 字符串：`contains`、`matches`（正则字符串）。缺失或非字符串返回 `inconclusive`。

### `diff`

检查变更文件集合（`changedFiles`、`addedFiles`、`deletedFiles`）。优先使用 `result.workspaceDiff`；缺失时在 `result.cwd` 中使用隔离的 Git index（含 tracked 与非忽略 untracked 文件）相对于 `result.snapshot.tree || result.snapshot.commit || "HEAD"` 计算差异（若存在 `result.store/snapshots.git/objects` 会自动加入 alternate objects）。两者都不可用时返回 `inconclusive`。

- 至少一条规则：
  - `forbidden_paths`：POSIX glob 数组，任意改动文件命中即失败
  - `allowed_paths`：POSIX glob 数组，所有改动文件都必须至少命中一项
  - `required_paths`：POSIX glob 数组，每条规则都必须至少命中一个改动文件
  - `max_files`：非负整数
  - `require_changes`：布尔值

Glob 规则：`**` 匹配零或多级目录（如 `**/x`、`dir/**`），`*` 匹配单层内任意字符，`?` 匹配单个非 `/` 字符。

### `command`

运行确定性测试或校验命令。

- `command`（必填）：非空字符串（通过 shell 执行）或非空字符串数组（直接 exec，不经过 shell）
- `expected_exit_code`（可选整数，默认 `0`）
- `timeout_ms`（可选整数 `1..3600000`，默认 `60000`）
- `cwd`（可选字符串）：默认为 `result.cwd`；`"spec_dir"` 表示 spec 文件所在目录；其他相对路径相对于 `spec_dir` 解析
- `isolate`（可选布尔值，默认 `false`）：先将 `cwd` 复制到临时目录再执行，结束后自动清理
- `overlay`（可选 `{ from, to }[]`）：必须同时开启 `isolate: true`。将 `from`（相对于 `spec_dir`）覆盖复制到隔离目录中的相对路径 `to`（禁止绝对路径与 `..` 越界）
- `env`（可选字符串键值对象）
- `stdout_contains`（可选字符串）
- `stdout_matches`（可选正则字符串）

超时或启动失败返回 `status: "error"`。`evidence` 包含 `stdoutTail` 与 `stderrTail`（各最多保留末尾 4096 字节 UTF-8）。

### `external`

通过标准 stdin/stdout JSON 协议接入外部评测器（如 trajectory 检查、LLM-as-judge、pairwise 比较）。

- `command`（必填）：非空字符串或非空字符串数组
- `timeout_ms`（可选整数 `1..3600000`，默认 `120000`）
- `scope`（可选）：`"single"`（默认）或 `"pairwise"`
- `swap_order`（可选布尔值，默认 `false`）：仅在 `scope: "pairwise"` 时有效。会用中性的 `candidateA` / `candidateB` 槽位先后执行 `(baseline, treatment)` 与 `(treatment, baseline)`；要求胜负与 `verdict.status` 同时一致（任一次为 `inconclusive`/`skipped` 也判为 `inconclusive`、`winner: "tie"`），并在 `evidence` 记录 `winnerConsistent`、`statusConsistent` 与 `scoreDelta`。
- `min_score`（可选有限数值）：仅在 `scope: "single"` 时有效。允许外部程序省略 `status`，由内核按 `score >= min_score`（`pass`）与 `score < min_score`（`fail`）判定，`score` 为 `null` 时返回 `inconclusive`；显式返回的 `"error"`、`"inconclusive"`、`"skipped"` 会被保留。
- `expose_fields`（可选非空点分路径数组）：仅在 `scope: "pairwise"` 时有效。用于显式放行 `result` 中的额外字段，挂载到 `candidateA.extra` / `candidateB.extra`（禁止原型链路径段）。
- `expose_evaluator_explain`（可选布尔值，默认 `false`）：仅在 `scope: "pairwise"` 时有效。默认 `false` 时，盲测 `evaluators[].verdict` 剥离 `explain`，仅保留 `{ status, score }`。
- `run_if_status`：在 `scope: "pairwise"` 下要求 `baseline.status` 与 `treatment.status` **均**在列表中，否则直接跳过且不调用外部程序。
- `config`（可选对象，默认 `{}`）
- `env`（可选字符串键值对象）

#### Stdin 载荷（`single`）

```json
{
  "schemaVersion": 1,
  "scope": "single",
  "task": "fix-login-bug",
  "specDir": "/path/to/spec",
  "evaluator": { "id": "judge", "config": {} },
  "result": { "...": "replay run 结果" },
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

#### Stdin 载荷（`pairwise`）

为防止身份泄露，盲测候选方案采用显式白名单结构传入中性的 `candidateA` / `candidateB` 槽位（仅包含 `finalText`、`status`、脱敏后的 `workspaceDiff`、仅含 `id`/`type`/`required`/精简 `verdict: { status, score }` 的 `evaluators`，以及通过 `expose_fields` 显式放行的 `extra`）。默认不透传 `name`、`variant`、`cwd`、`id`、`parent`、`model`、`replay`、`store`、`provenance`、评测器 `evidence` 以及 `verdict.explain`（除非显式设置 `expose_evaluator_explain: true`）：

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

#### Stdout 输出

外部程序须以退出码 `0` 结束，并在 stdout 输出一个 UTF-8 JSON 对象：

```json
{
  "status": "pass",
  "score": 0.92,
  "explain": "满足全部需求且无额外副作用。",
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

- `status`（未配置 `min_score` 时必填）：`"pass" | "fail" | "inconclusive" | "error" | "skipped"`
- `explain`（必填）：非空一句话说明
- `score`（可选）：有限数值或 `null`
- `winner`（可选，仅 pairwise）：`"A" | "B" | "tie"`（由内核映射为 `"baseline" | "treatment" | "tie"`）
- `evidence`（可选对象）。对于 LLM Judge，建议将裁判元数据放在 `evidence.judge`（`{ model?, promptHash?, usage?, temperature?, samples? }`），便于成本追踪与复现。

非零退出码、超时、非法 JSON 或非法字段均会返回 `verdict.status: "error"`。

## Verdict 统一结构与聚合规则

顶层结论与单个评测器复用相同的对象结构：

```json
{
  "status": "pass",
  "score": null,
  "explain": "All 2 required gates passed."
}
```

- 单个评测器 `status`：`"pass" | "fail" | "inconclusive" | "error" | "skipped"`
- 顶层 `status`：`"pass" | "fail" | "inconclusive" | "error"`
- `score` 默认为 `null`（不强制综合打分）。若配置了 `score_from` 且对应评测器返回了有限数值 `verdict.score`，则透传该分数。
- 聚合优先级（存在 `required: true` 时仅按门禁聚合，否则按全部评测器聚合）：
  1. 任意 `error` → `"error"`
  2. 任意 `fail` → `"fail"`
  3. 任意 `inconclusive`（或门禁被 `skipped`；无门禁时全部被 `skipped`）→ `"inconclusive"`
  4. 其余 → `"pass"`（若存在非门禁失败项，会在 `explain` 中附注）

## 响应格式

### `validate`

返回 `schemaVersion: 1`、`producer: "dsh-agent-rsi/eval"`、`action: "validate"`、`task`、`valid: true`、`evaluatorCount`、`evaluators`（摘要）与 `provenance`（`specHash`、`specPath`）。

### `evaluate`

返回 `schemaVersion: 1`、`producer: "dsh-agent-rsi/eval"`、`action: "evaluate"`、`task`、`verdict`、`evaluators`（含 `id`、`type`、`required`、`durationMs`、`verdict`、`evidence`）与 `provenance`（`specHash`、`specPath`、`resultId`、`resultStatus`、`durationMs`）。

### `compare`

直接兼容 `dsh-replay compare` 输出的扁平 arm 结构，也兼容 `{ name, result, workspaceDiff? }` 结构。若显式传入 `comparison.baseline` 则严格校验该名称存在（不存在时直接报错）；未传时默认以 `arms[0]` 为基线。

返回 `schemaVersion: 1`、`producer: "dsh-agent-rsi/eval"`、`action: "compare"`、`task`、`baseline`、`verdict`、`arms`（每臂的 `name`、`verdict`、`evaluators`、`resultStatus`、`resultId`）、`comparisons`（每个候选臂的 `name`、`singleVerdict`、`pairwiseVerdict`、`admissionVerdict`、`gateChange`、`evaluatorDeltas`、`resourceDeltas`、`pareto` 及可选 `pairwise`）与 `provenance`（`specHash`、`specPath`、`parent`、`armCount`、`durationMs`）。

- `admissionVerdict`：综合聚合该候选臂的 single-arm 与 pairwise 评测器。顶层 `verdict` 统一按 `baseline` 与 `admissionVerdict` 聚合（`gateChange` 也基于 `admissionVerdict`），确保 `required: true` 的 pairwise 失败会可靠拦截准入，而非强制（`required: false`）的 pairwise 报错不会把已通过准入的结果拉成 `error`。
- `gateChange`：`"maintained_pass" | "improved_to_pass" | "regressed_from_pass" | "still_failing" | "error_or_inconclusive"`
- `pareto`：仅基于评测维度（`verdict.status`、各评测器的状态与数值分数，以及 `pairwise:<id>` 的胜负）计算，不对原始资源指标擅自假设优劣方向。
  - `relation`：`"dominates" | "dominated" | "tradeoff" | "equal" | "incomparable"`。当存在未知维度且未出现明确权衡时返回 `"incomparable"`，避免将缺失指标误判为 `"dominates"`。
  - `observedRelation`：仅基于已知维度的支配关系。
- `resourceDeltas`：`steps`、`modelCalls`、`toolCalls`、`toolErrors`、`durationMs` 及 `usage.{inputTokens,cacheReadTokens,cacheWriteTokens,outputTokens,reasoningTokens}` 的差值（`treatment - baseline`，任一侧非有限值时为 `null`）。
