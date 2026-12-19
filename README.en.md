# pi-sandbox

[简体中文](README.md) | **English**

> A configurable permission approval pipeline and controlled-execution extension for the Pi coding agent.

## Overview

A Pi agent tool call can read or modify files, run shell commands, start child processes, access the network, or call external tools through MCP. Allowing or denying a call by tool name alone does not show its actual targets or guarantee that execution still matches what was reviewed.

`pi-sandbox` runs a configurable approval pipeline before a Pi tool call, then binds the approved scope to execution. Approval answers “may this operation continue?” The sandbox executor answers “what can the approved process actually access?” They work together so a model judgment or user confirmation is not treated as an operating-system boundary.

## Main features

### Configurable approval pipeline

The pipeline evaluates each tool call through ordered stages with distinct roles. Built-in stages cover structural analysis and the policy node, which runs the responsibility chain over the call's facts. Bash, PowerShell, and external-command analysis can be enabled by configuration. LLM and classifier review can be enabled by configuration. The human node runs last for calls still awaiting review.

Approval is per call: one tool call has at most one decision and one review, and the parsed fragments, access facts, and matched rules are analysis metadata only.

Classifier reviews use one request per step, with a verdict question `v_cN` and a reason question `r_cN` for each pending call. The default allow and deny confidence thresholds are `0.80` and `0.70`; `approver.judge.allowThreshold` and `denyThreshold` can override them. Custom classifier endpoints must return an `answers` object containing a `type: "choice"`, `choice`, and `confidence` for every question. The former `answers.verdict` and top-level `verdict` formats are no longer accepted. Reason choices are `prohibited`, `inspection`, `unauthorized`, `security`, `unrelated`, `other`, and `none`.

```text
Tool call
  → Structure and target analysis
  → Identity and rule checks
  → Filesystem, network, process, and other access assessment
  → Optional shell analysis and model review
  → Human review for requests that still need confirmation
  → allow / ask / escalate / deny result
```

#### Why the pipeline is needed

For example, one `bash` call can read a file, change configuration, start a process, and access the network. A single allow/deny decision based only on the tool name cannot describe each target or apply separate rules to file writes and network access.

The pipeline handles these questions in stages: it identifies the caller and tool, analyzes targets and applies policy, then sends only unresolved requests to a model or a person. Every node works from evidence captured for the same call. A later allow cannot override a denial, and a node error or timeout does not automatically allow execution.

#### Approval results

A call starts `unknown` and ends in one of the following states:

- `unknown`: No node has an opinion yet. Publishing maps it to `allow`, or to `escalate` when the call carries a host-execution request.
- `allow`: Continue to controlled execution within the approved scope.
- `ask`: Request additional review; in Pi, the human approval stage handles unresolved requests. An unresolved `ask` is never published.
- `escalate`: An unresolved escalation request. Host execution happens only for a final `allow` on a call that carries a host-execution request; an unresolved `escalate` is blocked.
- `deny`: Block the operation; later nodes cannot change it to allow.

`deny` is terminal. `allow`, `ask`, and `escalate` can overwrite each other, except that `escalate` is never downgraded to `ask`. `llm-approver`, `classifier-approver`, and `human` may approve an escalation; `session-memory` may only deny one.

In `auto-review` mode, the LLM may suggest remembering an allow or deny for the current session. The decision is remembered only if the final approval agrees, and may be reused for an exact match of tool, arguments, target, and execution configuration. It is cleared when the session ends. Persistent project-rule learning has been removed; the legacy `learning.enabled` setting is accepted but does not control session memory.

#### Pipeline design goals

- **Handle different evidence separately.** Rule nodes apply explicit policy; analysis nodes identify paths, commands, and access targets; a model or person reviews requests that still need judgment.
- **Make decisions traceable.** Each node evaluates evidence for a specific call, making it possible to track which rule or review step affected the result.
- **Keep denials authoritative.** Later nodes cannot change an existing denial into an allow. A node failure or timeout does not automatically allow the call; unresolved requests remain pending or are denied.
- **Choose a mode for the task.** Use `/permission` to inspect or change the approval mode, and `/permission settings` to configure approval nodes and models.

### Sandbox-controlled execution

Approval does not grant unrestricted execution. `pi-sandbox` takes control of Pi built-in tools, managed MCP tools, and configured sandbox tools, then checks that the actual invocation still matches the reviewed identity, arguments, policy revision, and approved access scope. If the call changes or its authorization evidence becomes stale, the old approval is not reused.

Controlled execution can restrict:

- **Filesystem:** Grant read and write access to specific files or directories. A read grant cannot be widened into write access.
- **Processes:** Apply policy to child-process creation and enforce the corresponding isolation through the platform backend.
- **Network:** Built-in tools use the top-level network scope. `none` blocks network access; `allowlist` allows only entries in `allow` through a controlled egress proxy; `all` permits all network destinations. An omitted destination port allows HTTP 80 and HTTPS 443; use `port: "any"` for every port.
- **MCP:** Stdio and HTTP MCP use host transports. Tool calls still use approval, identity binding, and lifecycle management. The built-in tools' `execution.network` and sandbox restrictions do not apply to MCP services.
- **Codemode:** Nested tools inherit the outer call's approval without repeated review, but every nested execution still passes through controlled bindings and the sandbox.

Capabilities vary by platform and transport. If a backend is missing, cannot enforce a requested restriction, or cannot verify the execution scope, the operation is rejected instead of silently running without controls.

### Authorization policy

All authorization rules live under one `policy` object in the global or trusted project configuration. The path and tool surfaces keep their existing rule syntax. Use `read` and `write` as aliases for `path_read` and `path_write`; use `path` when one rule should cover both directions. `policy.shell` contains structured command rules and per-mode handling for commands that cannot be analyzed.

```json
{
  "policy": {
    "read": { "/path/to/project/**": "allow" },
    "write": { "/path/to/project/fixtures/seed.json": { "action": "deny", "reason": "Keep the fixture unchanged." } },
    "bash": { "git push*": "deny" },
    "shell": {
      "modes": { "default": { "uncertain": "ask" } }
    }
  },
  "execution": {
    "denyPaths": ["/path/to/project/secrets"]
  }
}
```

`policy` decides whether a known operation is approved. `execution.denyPaths` remains a sandbox restriction: it prevents the controlled process from accessing a path, including through a Codemode sub-call.
### Execution boundary

The sandbox applies to controlled built-in tool execution, configured sandbox tools, and the existing Codemode sandbox path; it does not isolate the entire Pi process. MCP services use host transports and are outside the built-in tool sandbox. Other extensions and processes outside these controlled paths are not automatically sandboxed.

Updates from `/permission` and file changes take effect between Pi turns. The current turn keeps its prompt, approval mode, and execution configuration through the end of its tool work. Explicit session approvals remain available after the update.

Custom nodes extend `ApprovalNode` from `@sirzero/pi-sandbox/sdk`. In `evaluate(step: ApprovalStepView)`, read `step.calls` for each call's arguments, units, and shell analysis. Return decisions and reviews by `toolCallId`.

## Installation and configuration

After publication, install in Pi:

```sh
pi install npm:@sirzero/pi-sandbox
```

- Node.js `>=22.19.0`
- The Pi host dependencies must satisfy this package's declared `peerDependencies`
- Use `/permission` to change modes and `/permission settings` to configure approval nodes and models

MCP servers use host stdio and HTTP transports. Their tool calls remain under approval and identity binding, but they do not inherit built-in filesystem or network restrictions.

## OS sandbox runtime

The OS sandbox is disabled by default. Installing or loading the extension and opening Settings do not download or start a native sandbox. Open `/permission settings` → `Experiments` and enable **OS Sandbox**. macOS uses the system `/usr/bin/sandbox-exec` (Seatbelt) directly and downloads no runtime package. The extension checks the fixed runtime directory and selects the newest compatible entry in its bundled catalog. It asks before downloading a missing runtime. It updates an installed runtime in the background after validating and probing the staged files. Resources are checked for archive size, fixed paths, file layout, platform, architecture, protocol, and system capabilities; these checks cannot detect every file modification or corruption.

```json
{
  "experimental": {
    "sandboxEnabled": true
  }
}
```

Linux and Windows runtime files share the global approval-chain configuration directory: `<agentDir>/extensions/pi-sandbox/runtimes/<platform>-<arch>/`; macOS has no runtime package directory. Only one runtime directory is kept per platform and architecture; `runtime.json` records its semantic version. The default `agentDir` is `~/.pi/agent`; set `PI_CODING_AGENT_DIR` to use a custom agent directory. Place manually downloaded runtime files here, outside the npm package and project configuration directory. When Sandbox is enabled, the extension checks its bundled trusted catalog for a compatible target. A missing runtime still requires download confirmation. An installed runtime update is staged, validated, and probed before replacement. If no compatible runtime is installed and the catalog has no compatible entry, the status is unavailable. Linux x64 and ARM64 runtime packages use musl static native files and include `bwrap` as a fallback. The Linux backend prefers a compatible system `bwrap` found on `PATH` outside the workspace and falls back to the packaged binary when needed. The kernel must still allow user namespaces and provide the required Landlock and seccomp capabilities.


## License

MIT. See [LICENSE](LICENSE).
