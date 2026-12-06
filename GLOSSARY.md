# pi-sandbox 术语表

pi-sandbox 为 Pi 工具调用提供审批，并用沙箱约束受控进程的实际访问。

## 术语

**审批链**

根据调用事实、会话模式和适用规则决定放行、询问、升级或拒绝的流程。审批粒度是一次工具调用。

**工具调用（call）**

审批的基本单位：宿主捕获到的一次工具调用，带工具名、参数、摘要和可选的 host 执行请求。每个 call 最多有一个决定和一个评审。

**解析单元（unit）**

分析阶段的元数据：Shell 片段、访问事实、危险家族、命中的规则和敏感路径。unit 不再有决定、评审或历史。

**决定（decision）**

call 的审批状态，取值 `unknown`、`allow`、`ask`、`escalate`、`deny`。`unknown` 只出现在初始状态；`deny` 是终态；`escalate` 不能降回 `ask`。

**评审（review）**

评审者对 call 的批准或拒绝。评审只解决待决的 `ask` 或 `escalate`，不改变规则裁决；`deny` 评审终结该 call。

**升级（escalate）**

未解决的升级请求。最终 `escalate` 必须被宿主阻止；host 执行只由「最终 `allow` + host 执行请求」触发。

**host 执行请求**

call 上随参数携带的显式提权请求，包含理由、档位和原始参数。它不改变审批粒度，由审批链决定是否可以执行。

**审批规则**

用来判断已识别操作是否获准的规则。路径规则分别判断读取和写入。

**会话模式**

普通调用使用的审批和执行策略，例如 `read-only` 或 Default。

**提权档位**

一次显式提权请求选择的执行权限。`default` 采用普通 Default 的有效权限，`host` 使用宿主账户权限。

**单次授权**

针对一项已选定的工具操作和执行档位给出的批准。

**有效配置**

按来源、项目可信状态和权限上限合并后，对当前调用生效的配置。

**内置节点**

随扩展发布的审批节点：`builtin/structure-analysis`、`builtin/identity`、`builtin/policy`、`builtin/session-memory`、`builtin/llm-approver`、`builtin/classifier-approver`、`builtin/human`、`builtin/review-debug`。

**策略节点（policy）**

运行责任链并提交每个 call 的决定的内置节点。它把解析失败写成 `ask`，把带 host 执行请求的 `ask` 升级为 `escalate`。

**会话记忆节点（session-memory）**

应用会话内已记住的批准和拒绝的内置节点。它不能批准 `escalate`，可以拒绝 `escalate`。

**执行权限计划（ExecutionPlan）**

沙箱启动时使用的权限清单，规定进程可以实际访问的文件和网络资源。

**CodeMode 外层调用**

以一段脚本为单位的审批对象。获准后，脚本可以发起受其批准覆盖的子工具调用。

**CodeMode 子调用**

CodeMode 脚本发起并交回宿主执行的工具调用。
