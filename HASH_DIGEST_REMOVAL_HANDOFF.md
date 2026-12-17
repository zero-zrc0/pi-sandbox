# 删除 hash/digest：设计交接

## 交接目的

这份文件把当前问题、用户已表达的方向和待讨论设计交给下一位开发者。
下一位开发者应先和用户对齐需求与影响，再确定设计；本交接不授权直接修改业务代码。

## 用户目前表达的方向

- 用户希望删除仓库范围内的 hash/digest，包括项目规则、学习和存储相关用途。
- 用户的原因是暂时不理解这些机制的必要性，认为其中一些可能属于过度防御；用户希望开发者提出建议。
- 目前保留 `CAPTURES` 和 `STATES` 两个 `WeakSet` 身份登记。它们与 hash/digest 是分开的机制。
- 用户希望与下一位开发者继续讨论需求和设计；当前助手继续帮助用户理解代码。
- 当前没有决定删除 hash/digest 后是否必须保留所有原有行为。不要把任何一种替代方案当成已批准的设计。

## 关键设计问题

删除摘要计算，与删除依赖摘要的功能，是两件不同的事。

推荐的起点是按用途逐项处理：普通数据身份和相等判断可以考虑直接比较字段、显式 revision 或随机 ID；项目规则格式和缓存需要评估迁移；运行包完整性校验要单独讨论，因为它能发现下载文件被损坏或被修改。

如果用户仍要求删除仓库内所有 hash/digest，就需要明确接受每一种用途失去摘要后带来的行为变化，或为它选择替代机制。

## 已知影响面

此列表来自初步只读扫描，不是完整实现清单。实施前需要重新搜索 hash、digest、SHA 和 crypto 的计算与消费点；很多匹配只是字段名或协议引用，不是实际 hash 计算。

### 审批 capture、调用和状态

- `argumentsDigest` 在
  `src/approve-chain/services/tool-analysis/tool-access/invocation-snapshot.ts`
  生成，并在 `src/approve-chain/contracts/capture.ts` 对照参数校验。
- `CapturedDirectCall.digest` 在 `capture.ts` 生成。分析 units 的
  `actionDigest` 使用这个值；分析、Shell/PowerShell 事实和审批协议也用它把数据关联到具体调用。
- `StepCapture.digest` 标识整个 step 快照；它流入 state、审计和 step 生命周期处理。
- `StepState.digest` 在 `prepare.ts` 和 `apply.ts` 生成，并由 identity node 重算校验。
- identity node 还检查普通字段和关系，包括调用 ID、工具名、父调用 ID、revision、history、review、units 和 host step facts。移除 hash 不必一并删除这些检查。
- 可讨论的替代方式：用 `toolCallId`/`unitId` 关联调用和 unit；直接比较冻结后的调用或 capture 字段；从 host 和 model 协议中移除摘要字段。

### 项目规则、学习和存储

- 精确动作规则持久化 `argumentsDigest`，并在当前参数匹配、载入和学习时校验它。相关代码包括
  `src/approve-chain/services/policy/project-rules/match.ts`、`schema.ts`、`learning.ts`，以及对应 service/context 代码。
- `exactMatchDigest` 和 learning 的 `actionDigestOf` 用 hash 生成稳定的规则/动作标识。如果保留相同功能，需要替代规则 ID 和学习请求 ID 的生成方式。
- `src/approve-chain/services/policy/project-rules/identity.ts` 对规范化后的 root/name/slug 求 hash，用于区分项目规则目录和 parse cache key。替代方式可考虑持久化项目 UUID 或直接编码路径；两者都有迁移和隐私取舍。
- `src/approve-chain/services/policy/project-rules/storage.ts` 对文件内容求 hash，以判断 parse cache 是否过期。可直接比较内容或每次重新解析；只依赖文件元数据更快，但可能漏掉同大小、同时间戳的改写。
- 可讨论的精确动作替代：直接保存并比较规范化后的参数对象。这不需要 digest，但仍需定义相等语义，并迁移持久化 schema。

### 上下文、模型协议和配置

- `src/approve-chain/services/context/projection.ts` 对 transcript、evidence 和参数求 hash；transcript-prefix/revision digest 用于判断历史是否变化，以及旧 cursor 能否继续使用。
- `src/approve-chain/services/context/learning.ts` 比较调用身份和摘要，拒绝已变化的最终调用。
- LLM/classifier profile、effective-node 配置和 host 配置也使用 hash 作为兼容标识、cache key 或 revision 输入，涉及 `nodes/llm-approver/profile.ts`、`nodes/effective-nodes.ts`、`src/config/owner.ts` 和 `src/host/publication.ts` 等位置。
- 可讨论的替代方式：显式 revision、不可变值的直接比较、调用本地 ID。协议/schema 变更时，要一起更新请求构造和回复验证。

### 执行凭据、缓存和路径

- `src/approve-chain/nodes/policy/evaluation/receipt.ts` 对 backend、session、workspace、时间和网络策略等事实求 hash，用于绑定执行 receipt。这个 digest 不是签名或 MAC，但其一致性检查仍然有行为效果。
- Sandbox plan、Seatbelt profile、runtime config 和 MCP snapshot 使用 hash 作为 cache key、过期检查或 revision 输入。
- Session workspace 代码会 hash session ID 以生成不暴露原值的路径。
- 可讨论的替代方式：直接比较计划/配置字段、显式 revision、随机 opaque ID，或安全编码路径 ID。

### 下载运行包和文件完整性

- Runtime 下载/归档流程会校验 manifest、archive、executable 和 runtime file 的预期 SHA-256。Windows QuickJS runtime 也会 hash WASM/worker 输入作为 cache identity，并校验缓存文件。
- 删除这些 hash 校验会失去对下载文件损坏或修改的检测能力。hash 本身不是签名；若要保留信任保证，需要讨论受信签名、平台包验证等替代来源。
- 用户表达的是仓库全局删除方向，但尚未逐项讨论这一类完整性检查。下一位开发者应先解释具体后果，并确认用户仍希望删除它们，不能把这项变化描述成普通清理。

## 下一轮需要和用户对齐

1. 删除摘要计算后，要保留哪些行为：精确动作规则匹配、学习去重、旧上下文失效、缓存更新、执行 receipt 绑定、运行包完整性检查？
2. 对每项保留行为，定义不使用 hash 的相等规则、ID、revision 或信任来源。
3. 决定项目规则、learning record、cache 和 runtime metadata 如何迁移或失效。
4. 若使用直接参数比较，定义 canonical/equality 语义，并确认旧规则可以迁移。
5. 按用户目前的决定保留 `CAPTURES`/`STATES` 身份登记，除非用户之后改变决定。
6. 先达成设计和验收标准，再改代码。

## 工作区备注

- `src/approve-chain/runtime/run-step-chain.ts` 有一个早先请求的未提交重构。讨论本设计时应保留它，不要覆盖。
- 之前尝试过 `npm run check`，但当前 workspace 缺少 `jiti` 和 `acorn`，因此检查未完成；TypeScript 还在
  `src/approve-chain/services/node-loader/loader.ts` 报了一个 implicit-any 后续错误。
- 本次交接只新增本文件，没有修改业务实现。
