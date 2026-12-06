---
status: accepted
date: 2026-12-06
---

# 审批粒度从 unit 改为 call

审批对象是一次工具调用（call），不是调用内部的解析单元（unit）。每个 call 只有一个决定和一个评审；unit 只保留分析元数据。这次改动同时删除分块机制、节点 `kind` 和 `session-review` 的 ask 覆盖，并把三个内置节点改为新名字。

## 决定的取值与状态机

一个 call 的决定有五个取值：

```text
unknown | allow | ask | escalate | deny
```

`unknown` 只出现在初始状态：分析只证明调用结构，不决定调用。节点只能写 `allow`、`ask`、`escalate`、`deny`。

| 从 | 到 | 允许 |
| --- | --- | --- |
| `unknown` | `allow` / `ask` / `escalate` / `deny` | 是 |
| `allow` | `ask` / `escalate` / `deny` | 是 |
| `ask` | `allow` / `escalate` / `deny` | 是 |
| `escalate` | `allow` / `deny` | 是 |
| `escalate` | `ask` | 否（不降级） |
| `deny` | 任意 | 否（终态） |
| 任意 | `unknown` | 否 |

只有 `deny` 是硬终态。`allow`、`ask`、`escalate` 之间按后写覆盖，唯一的例外是 `escalate` 不能降回 `ask`：已经提出的升级请求必须由具备资格的评审者批准或拒绝。

## `escalate` 与 host 执行

`escalate` 是一等决定，取代旧状态里的 `askFor: escalate`。

- host 执行请求（`hostExecutionRequest`）留在 call 上，不再拆成单独字段。
- 最终 `escalate` 表示未解决的升级请求，宿主必须阻止这次调用。
- host 执行只由「最终 `allow` + `hostExecutionRequest`」触发。
- 带有 host 执行请求的 call，节点写 `ask` 会被自动升级为 `escalate`；最终状态只能是 `allow`、`escalate`、`deny`。
- `llm-approver`、`classifier-approver`、`human` 可以批准 `escalate`；`session-memory` 可以拒绝 `escalate`，不能批准。

## 发布结果

| 最终状态 | 发布结果 |
| --- | --- |
| `deny` | `deny` |
| `allow` | `allow` |
| `escalate` | `escalate` |
| `ask` | 不发布，仍未解决 |
| `unknown`，call 带 host 执行请求 | `escalate` |
| `unknown`，无 host 执行请求 | `allow` |

## 责任链

判断仍然由 `builtin/policy` 内部的责任链完成，但合成规则改为「后写覆盖」：

```text
deny > escalate > ask > allow > unknown
```

这条规则用于把一个 call 内多个 unit 的分析结论合成为一个 call 决定；unit 是相互独立的事实，一个 unit 不能悄悄覆盖另一个 unit 的拒绝。节点之间的覆盖只遵循上面的状态机。`deny` 仍然短路链路。没有任何 link 有意见时 call 保持 `unknown`，由发布映射为 `allow`。

解析失败、部分解析和路径解析失败都按解析失败处理：`policy` 节点写 `ask` 并给出原因。没有命中任何规则不是解析失败：call 保持 `unknown`，最终发布为 `allow`。

## 名字

硬改名，不保留别名。旧内置 id 在配置里会得到明确的配置错误。

| 旧 | 新 |
| --- | --- |
| `builtin/decision` | `builtin/policy` |
| `builtin/decision-approver` | `builtin/classifier-approver` |
| `builtin/session-review` | `builtin/session-memory` |

`builtin/structure-analysis`、`builtin/identity`、`builtin/llm-approver`、`builtin/human`、`builtin/review-debug` 不变。

## 限额与审计

- `MAX_STEP_CALLS = 1024`：捕获阶段超过上限即失败，不再分块。
- `MAX_NODE_DECISIONS = 1024`，每个 call 一个决定。
- 删除 `batched`、`processedByNode`、`nodeIndex -= 1` 和故障分块。
- 审计事件改为 `call-change`（每个被采纳的 call 决定）和 `review-change`（每个被采纳的评审），两者都带 `toolCallId`、`nodeId`、`revision`、`decision`；`unit-change` 删除。
- 故障回退按 call 处理：`policy` / `session-memory` 故障 → 拒绝；其他节点故障 → `ask`；带 host 执行请求的 call → 拒绝。

## 用户扩展

只保留链级 `ApprovalNode`。删除 `kind` 和 `extraHandlers`：

- 节点声明只有 `path`、`enabled`、`priority`、`options`、`description`；声明里的 `kind` 是未知字段。
- 用户节点可以按 call 写 `allow`、`ask`、`escalate`、`deny`，不能提交评审。
- 归属检查、revision CAS、超时、审计和 `dispose` 保持不变。

## 验收

| 场景 | 预期结果 |
| --- | --- |
| 状态机 | `escalate → ask` 得到 `invalid-transition`；`deny` 之后任何写入都被拒绝；节点写 `unknown` 被拒绝。 |
| host 执行 | 最终 `allow` + 请求 → 宿主执行；未解决的 `escalate` → 阻止；普通调用得到 `ORDINARY_HOST_FORBIDDEN`。 |
| 规则与解析 | 解析失败 → `ask`；无规则命中 → `unknown` → `allow`。 |
| 限额 | 第 1025 个 call 在捕获阶段失败；单个节点提交超过 1024 个决定被拒绝。 |
| 会话记忆 | 不能批准 `escalate`；可以拒绝 `escalate`；不再写 ask 原因。 |
| 配置 | 旧内置 id 得到 `unknown-builtin-node` 并指出替代 id；声明里的 `kind` 被拒绝。 |

本次决策取代 `docs/adr/0001-separate-approval-and-sandbox-permissions.md` 里按 unit 描述审批粒度的部分；审批链与沙箱的分工本身不变。
