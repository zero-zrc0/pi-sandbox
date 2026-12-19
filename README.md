# pi-sandbox
拦截 Pi coding agent 的工具调用，按策略审批，并把批准范围绑定到受控执行。

`pi install npm:@sirzero/pi-sandbox`

## 它解决什么问题

Pi 工具调用可能同时读写文件、启动进程或联网，按工具名审批无法区分具体目标。pi-sandbox 在执行前分析调用并运行审批链，把批准范围绑定到实际执行。

## 审批粒度与结果

审批对象是一次工具调用（call）。命令解析出的片段、访问事实和命中的规则只是分析元数据；每个 call 最多有一个决定和一个评审。

一个 call 的决定依次是：

| 决定 | 含义 |
| --- | --- |
| `unknown` | 初始状态，尚未有节点表态。发布时映射为 `allow`；带 host 执行请求时映射为 `escalate`。 |
| `allow` | 获准，在批准范围内执行。 |
| `ask` | 仍需确认，交给模型或人工评审；没有评审结果时不发布。 |
| `escalate` | 未解决的升级请求。最终 `escalate` 会被阻止。 |
| `deny` | 拒绝，终态。 |

`deny` 之后不能再写入；`allow`、`ask`、`escalate` 之间按后写覆盖，但 `escalate` 不能降回 `ask`。host 执行只由「最终 `allow` + host 执行请求」触发；`llm-approver`、`classifier-approver` 和 `human` 可以批准升级请求，`session-memory` 只能拒绝升级请求。

内置节点是 `builtin/structure-analysis`、`builtin/policy`、`builtin/session-memory`、`builtin/llm-approver`、`builtin/classifier-approver` 和 `builtin/human`；`builtin/policy` 内部按优先级运行责任链，`builtin/session-memory` 应用会话内已记住的批准和拒绝。旧内置 id 不再接受。

在 `auto-review` 模式下，LLM 可以建议在当前会话记住一次允许或拒绝；仅当最终审批结果一致时才会记住。后续完全匹配的工具、参数、目标和执行配置可以复用该决定，会话结束后清除。项目规则学习及其持久化已移除；旧的 `learning.enabled` 配置仍可读取，但不影响会话记忆。

每次 Pi turn 开始时，扩展检查权限配置和 MCP 文件的变化，未变化时复用已准备的配置。当前 turn 的提示、审批和工具执行共用一份快照。期间通过 `/permission` 保存的设置和外部文件改动从下一个 turn 生效，无需手动重载。同一会话中明确记住的授权在切换后仍可使用。

自定义节点继承 `@sirzero/pi-sandbox/sdk` 的 `ApprovalNode`。在 `evaluate(step: ApprovalStepView)` 中通过 `step.calls` 读取调用参数、分析单元和 Shell 事实，并按 `toolCallId` 返回决定或复核。

## Quick start

运行环境：Node.js `>=22.19.0`；Pi 宿主需满足 `@earendil-works/pi-ai >=1.4.0`、`@earendil-works/pi-coding-agent >=1.5.0`、`@earendil-works/pi-tui >=1.0.0`。

在已运行的 Pi 宿主中执行：

~~~sh
pi install npm:@sirzero/pi-sandbox
~~~

Pi TUI 中输入 `/permission`；没有浏览器访问地址，也无需数据库、Redis 或初始化数据。

### 执行边界

受控执行支持 Linux 和 Windows，以及使用系统 `/usr/bin/sandbox-exec` 的 macOS（无需下载运行包）；其他平台为 `unsupported-platform`。沙箱只约束被接管工具和规则声明工具，不隔离整个 Pi 进程；MCP 经宿主 transport 运行，不受内置工具沙箱的文件系统和网络约束。

## 最小示例

在 Pi 输入：

~~~text
/permission
~~~

选择 `default` 后，Pi 预期提示：`Approval mode set to "default" for the current session only.`；该选择只作用于当前会话。

## 配置项

JSON 配置存放在项目级 `.pi/extensions/pi-sandbox/config.json` 或全局 `<agentDir>/extensions/pi-sandbox/config.json`。默认 `agentDir` 为 `~/.pi/agent`。

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `PI_CODEMODE_MAX_WORKERS` | 否 | `2` | 正整数；大于 `8` 时按 `8` 处理；未设置或值无效时使用 `2`。 |

完整配置字段和默认值见 [JSON Schema](schemas/permissions.schema.json)。

Classifier 默认允许阈值为 `0.80`、拒绝阈值为 `0.70`，可以通过 `approver.judge.allowThreshold` 和 `denyThreshold` 显式覆盖。同一轮待审批调用使用一次请求，每个调用对应 `v_cN` 决定题和 `r_cN` 原因题。自定义 Classifier 接口必须返回 `answers`，其中每个题目均包含 `type: "choice"`、`choice` 和 `confidence`；不再接受旧的 `answers.verdict` 或顶层 `verdict`。原因选项为 `prohibited`、`inspection`、`unauthorized`、`security`、`unrelated`、`other` 和 `none`。

## OS 沙箱运行文件

OS 沙箱默认关闭。安装、加载扩展和打开设置不会下载或启动原生沙箱。使用 `/permission settings` → `Experiments` 开启 **OS Sandbox** 后，扩展才会检查固定运行目录并选择扩展包内可信目录中的最新兼容 Release。macOS 直接使用系统 `/usr/bin/sandbox-exec`（Seatbelt），不检查和下载运行包。缺少运行时会先询问是否下载；已有运行时的更新会在验证和探测暂存文件后替换。手动放入的资源仍检查固定目录、文件结构、平台、架构、协议和系统能力；可信目录有兼容目标时，还须匹配目标文件哈希才会复用。

```json
{
  "experimental": {
    "sandboxEnabled": true
  }
}
```

Linux 和 Windows 的运行文件与全局审批链配置共用目录：`<agentDir>/extensions/pi-sandbox/runtimes/<platform>-<arch>/`（macOS 没有运行包目录）。每个平台架构只保留一个运行目录，运行时版本记录在 `runtime.json`。默认 `agentDir` 为 `~/.pi/agent`；设置 `PI_CODING_AGENT_DIR` 后使用自定义 agent 目录。手动下载的运行包也放在此处，不放进 npm 包目录或项目配置目录。Sandbox 启用时会按扩展随附的可信目录检查兼容版本；缺少运行时仍需确认下载，已安装运行时的更新会在暂存目录验证并探测后替换。若本地没有兼容运行时，且可信目录也没有兼容条目，状态会显示 unavailable。Linux x64 和 ARM64 运行包使用 musl 静态原生文件，并自带 `bwrap` 作为回退；Linux 后端优先使用 `PATH` 中位于工作区外、通过所需参数和 user namespace 探测的系统 `bwrap`，不兼容时再用随包版本。内核仍须允许 user namespace，并满足 Landlock、seccomp 能力。


## 从哪个文件开始读

- `package.json`：包入口、运行要求和 Pi 扩展声明。
- `src/index.ts`：注册 Pi 扩展与 `/permission` 命令。
- `src/approve-chain/runtime/run-step-chain.ts`：运行审批链。
- `src/sandbox/adapters/pi/controlled-execution.ts`：接管工具并绑定受控执行。

## 贡献方式与 License

在开发仓库运行 `npm ci` 安装依赖并启用 Git 钩子。普通 `git commit` 会先运行 `npm run check`，再运行 `npm test`，任一失败都会中止提交。钩子检查当前工作树；部分暂存时，未暂存的修改也会参与测试。

`npm run test:regression` 运行主要功能回归，覆盖 Pi 会话、审批与重载、受控工具执行、MCP、CodeMode、运行包管理及公开 SDK。`npm run test:integration` 可单独运行真实 Pi 会话，用离线模型检查只读模式、允许写入、显式拒绝和会话清理。

Windows 开发机运行 `npm run build:windows-mxc` 可从当前源码准备原生运行文件。全量测试会标记因平台或运行文件条件而跳过的用例。

欢迎一起开发：先提 issue，维护者同意后再提 PR。MIT License 见 [LICENSE](LICENSE)。
