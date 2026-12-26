<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <img alt="DSH Eval — 声明式评测配置、硬门禁与盲测 Pairwise 裁决引擎" src="./assets/banner-light.svg">
</picture>

<div align="center">
  <p>
    <a href="README.md">English</a> |
    <strong>简体中文</strong> |
    <a href="PROTOCOL.zh-CN.md">JSON 协议 (v1)</a> |
    <a href="CHANGELOG.md">更新日志</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@dsh-agent-rsi/eval"><img src="https://img.shields.io/npm/v/%40dsh-agent-rsi%2Feval?style=flat&logo=npm&color=cb3837" alt="npm 版本"></a>
    <a href="https://github.com/dsh-agent-rsi/eval/actions/workflows/ci.yml"><img src="https://github.com/dsh-agent-rsi/eval/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI 状态"></a>
    <a href="https://github.com/dsh-agent-rsi/eval"><img src="https://img.shields.io/github/stars/dsh-agent-rsi/eval?style=flat&logo=github" alt="GitHub stars"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22+"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/dsh-agent-rsi/eval" alt="MIT 许可"></a>
  </p>
</div>

# DSH Eval

[DSH Agent RSI](https://github.com/dsh-agent-rsi)（AI-first、Agent-native 递归自我改进实验基础设施）的**客观实验反馈与独立验证工具**（详见[设计理念](https://dsh-agent-rsi.github.io/zh-CN/introduction/design-philosophy.html)）。

用声明式 YAML/JSON 评测配置与统一的 `verdict` 结构，对 [DeepSeek Harness Replay](https://github.com/dsh-agent-rsi/replay) 的运行结果进行评测与多臂对比。Replay 回答「发生了什么、花了多少资源」，Eval 回答「修改是否真的有效」——区分质量提升、成本变化、退化、随机波动与证据不足，防止奖励投机，并默认不强行揉出综合总分。

> 内置评测器（`metric`、`diff`、`command`）完全确定性且零模型 SDK 依赖；轨迹检查、LLM-as-Judge、Pairwise 对比通过标准的 `external` stdin/stdout JSON 协议无侵入扩展。

## 安装

需要 Node.js 22+（仅在结果缺少 `workspaceDiff` 且需现场计算 Git diff 时依赖 Git）。

```bash
npm install -g @dsh-agent-rsi/eval
dsh-eval --help
```

也可以从源码目录直接运行：

```bash
npm install
node cli.mjs --help
```

## 快速开始

创建 `evaluation.yaml`：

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

校验配置、评测单次 `dsh-replay run` 或对比 `dsh-replay compare` 结果：

```bash
dsh-eval validate --spec evaluation.yaml
dsh-eval evaluate --result replay-run.json --spec evaluation.yaml
dsh-eval compare --result comparison.json --spec evaluation.yaml

# 也可以直接与 dsh-replay 管道串联：
dsh-replay compare --id "$ID" --event "$CUT" --inject "Answer concisely." \
  | dsh-eval compare --result - --spec evaluation.yaml

# 重复采样波动（Wilson 95% CI、sd/MAD）、跨任务精确单侧 McNemar 与 noise 门控：
dsh-replay compare --id "$ID" --event "$CUT" --name concise --inject "Answer concisely." --repeats 5 \
  | dsh-eval compare --result - --spec evaluation.yaml \
  | dsh-eval aggregate --result - --config aggregate.yaml
```

## Verdict 统一结构

顶层结论与单个评测器复用相同的 `verdict` 对象：

```json
{
  "status": "pass",
  "score": null,
  "explain": "All 2 required gates passed."
}
```

- `status`：`pass` | `fail` | `inconclusive` | `error`（单个评测器还可能返回 `skipped`）。
- `score`：默认 `null`（如需要可配置 `score_from: <id>` 透传指定评测器的分数）。
- `explain`：一句话摘要，方便人类和下游 RSI 优化器直接消费。

## 内置与扩展评测器

| 类型 | 用途 |
| --- | --- |
| `metric` | 对数值、相等性、集合或字符串字段做断言（如 `status`、`usage.outputTokens`）。缺失或 `null` 数值返回 `inconclusive`，绝不当作 `0`。 |
| `diff` | 校验 `forbidden_paths`、`allowed_paths`、`required_paths`、`max_files`、`require_changes`。优先消费 `workspaceDiff`，否则执行隔离 Git diff（可捕获已提交改动）。 |
| `command` | 运行测试或校验脚本，支持超时、退出码、stdout 断言、可选 `isolate: true` 隔离副本及 `overlay` 注入不可篡改的隐藏测试。 |
| `external` | 通过 stdin/stdout JSON（含 `specDir` 与 `workspaceDiff.patch`）调用任意外部可执行程序，实现 `trajectory`、LLM-as-Judge（支持 `min_score`）或盲测 `pairwise` 对比（中性 `candidateA`/`candidateB` 槽位与 `swap_order: true` 去位置偏置）。 |

完整协议见 [PROTOCOL.zh-CN.md](PROTOCOL.zh-CN.md)（英文版：[PROTOCOL.md](PROTOCOL.md)）。

> **多代理、项目隔离、完整性护栏与 v0.4.0 实验原语（`v0.2.0`–`v0.4.0`）**：
> - `evaluate`、`compare` 与 `aggregate` 支持透传可选的 `resources.tree.*` 与 `resources.subagents.*` 摘要、输出 `resourceDeltas.tree` / `resourceDeltas.subagentCount`，并支持针对树级与子代理指标配置 `noise_gates`（缺失或 `null` 指标严格保持 `inconclusive`）。
> - **`project` 标签透传与隔离（`v0.2.1+`）**：在 `evaluate`、`compare`、`aggregate` 中透传 `project`，默认 `allow_mixed_projects: false` 拒绝跨项目或部分缺标混用。
> - **配对退化门禁与完整性护栏（`v0.3.0+`）**：`aggregate` 输出配对 `regression` 统计（`regressedCount`、`regressedTaskIds`、`rate`、`strictRegressionRate`），支持 `regression_gate`（`max_rate`、`max_strict_rate`、`max_count`、`max_strict_count`）以及 `reliability` 完整性阈值（`min_strict_pass_rate`、`max_errors`、`max_inconclusive_rate`），并无条件拦截 `binary.error > 0`，防止评测报错伪装成通过。
> - **多批次归并、成本账本与命令沙箱（`v0.4.0+`）**：`aggregate` 支持 `merge_task_batches: true` 并保持 `resultId` 唯一；`groups[group].perTask[]` 暴露 `failedEvaluators` 与 `runs[]`；`cost.mjs` 汇总 `judgeResources` 与四桶三态成本（`pricing`、`untracked_sources`、`observedFloorUsd`，不完整时保持 `null`）；`command` 评测器支持 `sandbox: "none" | "clean_env" | "bwrap"`、`allow_network` 与 `DSH_EVAL_COMMAND_SANDBOX`。
> - **面向自动化的错误退出码（`v0.4.1+`）**：在 `evaluate`、`compare` 或 `aggregate` 上传入 `--fail-on-error`（或 JSON `"failOnError": true`）时，若结果存在评测错误状态（含多组 `aggregate` 的 baseline 错误），将在完整输出标准 JSON 的同时返回退出码 `2`（默认及 `pass`/`fail`/`inconclusive` 仍为 `0`；CLI/schema 错误为 `1`）。
> - **多统计单位与单臂/Pairwise 状态分离（`Unreleased`）**：`aggregate` 分离单臂状态（`singleStatus`/`singleBinary`/`singleTaskBinary`）与相对对手的 pairwise 否决（`pairwiseStatus`）并输出显式 `denominators`；新增等权任务汇总 `groups[g].taskMean`，以及 `reliability_gates[].unit`（`"run" | "task_rule" | "task_mean"`）与 `min_tasks`（省略时保持历史 `configHash` 并默认按 `"run"` 计算；`task_mean` 下拒绝 `min_wilson_low`）。

## 本地测试

```bash
npm test
```

`noise_gates` 支持可选 `mode: "paired_task_delta"`（`weighting: "task_equal" | "run_weighted"`、`min_tasks >= 2`，由 `evaluatePairedTaskNoiseGate` 实现），默认保持 `"pooled_legacy"`，省略新字段时历史 `configHash` 不变。

## 许可

[MIT](./LICENSE)
