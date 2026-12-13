/**
 * `/permission` command.
 *
 * The command reads the current session snapshot, edits the configuration
 * through the owner, and drives the reload so only a successful publication
 * changes what later steps see. Everything it shows comes from the host
 * interaction surface.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  notify,
  prepareSandboxRuntime,
  runApprovalNodes,
  selectDecisionJudge,
  selectExperiments,
  selectPermissionOption,
  showStatusView,
  addProvider,
  ADD_PROVIDER,
  type PermissionOption,
} from "./permission-ui";
import type { PermissionExtension } from "./extension-ports";
import { runtimeFor, type SessionRuntime } from "./session/runtime";
import { formatPermissionStatus, handlePermissionCommand, permissionArgumentCompletions } from "#config/command";
import { applyExperiments, type ExperimentJudge } from "#config/experiments";
import type { ApprovalChainConfigOwner } from "#config/owner";
import type { SandboxRuntimeManager } from "#sandbox/services/runtime/runtime-manager";
import type { createSandboxBypass } from "#sandbox/adapters/pi/tool-elevation";
import type { createControlledExecution } from "#sandbox/adapters/pi/controlled-execution";

export interface PermissionCommandDeps {
  readonly runtimes: Map<string, SessionRuntime>;
  readonly agentDir: string;
  readonly getAllTools: () => ReturnType<ExtensionAPI["getAllTools"]>;
  readonly host: PermissionExtension;
  readonly bypass: ReturnType<typeof createSandboxBypass>;
  readonly sandboxRuntime: SandboxRuntimeManager;
  readonly execution: ReturnType<typeof createControlledExecution>;
}

export function registerPermissionCommand(api: ExtensionAPI, deps: PermissionCommandDeps): void {
  const { runtimes, host, bypass, sandboxRuntime, execution } = deps;
  const sessionDeps = { agentDir: deps.agentDir, getAllTools: deps.getAllTools };
  const runtimeForCtx = (ctx: ExtensionContext) => runtimeFor(runtimes, ctx, sessionDeps);

  api.registerCommand("permission", {
    description: "Inspect permission settings and change the current approval mode.",
    getArgumentCompletions: permissionArgumentCompletions,
    handler: async (args, ctx) => {
      const runtime = runtimeForCtx(ctx);
      const trimmed = args.trim();
      if (trimmed === "settings") {
        if (!ctx.hasUI) {
          notify(ctx, "Permission settings require an interactive UI.");
          return;
        }
        while (true) {
          const snapshot = runtime.owner.snapshot({ sessionId: runtime.id });
          const decision = snapshot.nodeConfig.nodes.some(
            (node) => node.id === "builtin/classifier-approver" && node.enabled,
          );
          const config = snapshot.config.approver;
          const sandboxEnabled = snapshot.config.experimental.sandboxEnabled;
          const sandboxState = sandboxRuntime.state();
          const sandboxDescription = sandboxState.status === "ready"
            ? `Ready: runtime ${sandboxState.runtime.manifest.version}.`
            : sandboxState.status === "preparing"
              ? `Preparing runtime${sandboxState.progress ? ` (${Math.floor(sandboxState.progress.receivedBytes * 100 / sandboxState.progress.totalBytes)}%)` : ""}.`
              : sandboxState.status === "unavailable"
                ? `Unavailable: ${sandboxState.reason}. Apply again to retry.`
                : "Downloads and starts no OS sandbox until enabled.";
          const approvalMode = snapshot.config.mode;
          const strictApprovalMode = approvalMode === "default" || approvalMode === "auto-review";
          const strictApproval = (approvalMode === "default" || approvalMode === "auto-review") &&
            snapshot.config.policy?.shell?.modes?.[approvalMode]?.defaultPolicy === "ask";
          const projectRequiresStrictApproval = (approvalMode === "default" || approvalMode === "auto-review") &&
            snapshot.config.policy?.shell?.modes?.[approvalMode]?.defaultPolicy === "ask" &&
            snapshot.globalConfig.policy?.shell?.modes?.[approvalMode]?.defaultPolicy !== "ask";
          const sandboxStatus = sandboxEnabled ? sandboxState.status : "off";
          const mainOptions: PermissionOption[] = [
            { value: "approver-model", label: "Select approver model", description: decision ? "Choose a classifier" : "Choose an LLM reviewer" },
            { value: "view-nodes", label: "Approval nodes", description: "Inspect the approval chain" },
            { value: "view-status", label: "Status", description: "Mode source and configuration file" },
            { value: "experiments", label: "Experiments", description: "Sandbox and review options" },
          ];
          const action = await selectPermissionOption(
            ctx,
            `Permission settings\nMode  ${approvalMode}    ·    OS Sandbox  ${sandboxStatus}`,
            mainOptions, [], false, "↑↓ move  Enter select  Esc close",
          );
          if (action === undefined) return;

          try {
            if (action === "view-nodes") {
              await runApprovalNodes(ctx, snapshot.nodeConfig.nodes);
              continue;
            }
            if (action === "view-status") {
              await showStatusView(ctx, formatPermissionStatus(snapshot));
              continue;
            }

            let result: ReturnType<ApprovalChainConfigOwner["update"]>;
            let strictApprovalChangedForSettings = false;
            let requestedStrictApproval: boolean | undefined;
            if (action === "experiments") {
              const selection = await selectExperiments(ctx, "Experiments", [
                { id: "sandbox", label: "OS Sandbox", description: sandboxDescription },
                { id: "decision", label: "Decision reviewer", description: "Reviews requests with a local decision classifier instead of an LLM." },
                ...(strictApprovalMode ? [{
                  id: "strict-approval",
                  label: "Strict approval",
                  description: projectRequiresStrictApproval
                    ? "Required by the project shell policy."
                    : "Ask for review when no explicit allow rule matches.",
                }] : []),
              ], new Set([
                ...(sandboxEnabled ? ["sandbox"] : []),
                ...(decision ? ["decision"] : []),
                ...(strictApproval ? ["strict-approval"] : []),
              ]));
              if (selection === undefined) continue;
              const wantSandbox = selection.has("sandbox");
              const wantStrictApproval = strictApprovalMode && selection.has("strict-approval");
              strictApprovalChangedForSettings = strictApprovalMode && wantStrictApproval !== strictApproval;
              requestedStrictApproval = wantStrictApproval;
              let appliedDecision = selection.has("decision");
              let judge: ExperimentJudge | undefined;
              if (appliedDecision && !decision && config.judge?.type !== "pi-classifier" && config.judge?.type !== "custom") {
                judge = await selectDecisionJudge(ctx, config.judge);
                if (judge === undefined) {
                  notify(ctx, "No classifier chosen; the Decision reviewer stays disabled.", "warning");
                  appliedDecision = false;
                }
              }
              if (appliedDecision === decision && wantSandbox === sandboxEnabled &&
                  !strictApprovalChangedForSettings && judge === undefined) {
                if (wantSandbox && sandboxRuntime.state().status !== "ready") await prepareSandboxRuntime(sandboxRuntime, ctx);
                continue;
              }
              result = runtime.owner.update(
                (current) => applyExperiments(current, {
                  decision: appliedDecision,
                  sandboxEnabled: wantSandbox,
                  ...(strictApprovalMode ? {
                    strictApproval: wantStrictApproval,
                    mode: approvalMode,
                  } : {}),
                }, judge),
                { sessionId: runtime.id },
              );
            } else if (decision) {
              // Approver model with the Decision reviewer active: pick the classifier (judge).
              const chosen = await selectDecisionJudge(ctx, config.judge);
              if (chosen === undefined) continue;
              result = runtime.owner.update(
                (current) => applyExperiments(
                  current,
                  { decision: true },
                  chosen,
                ),
                { sessionId: runtime.id },
              );
            } else {
              const models = ctx.modelRegistry.getAvailable();
              const options = [
                { value: ADD_PROVIDER, label: "Add provider", color: "accent" as const },
                { value: "session", label: "Current session model" },
                ...models.map((item, index) => ({
                  value: String(index),
                  label: `${item.provider}/${item.id}`,
                })),
              ];
              const selected = await selectPermissionOption(
                ctx,
                "LLM approval model",
                options,
                [],
                true,
              );
              if (selected === undefined) continue;
              if (selected === ADD_PROVIDER) {
                await addProvider(ctx);
                continue;
              }
              const chosen = selected === "session" ? undefined : models[Number(selected)];
              if (selected !== "session" && chosen === undefined) continue;
              result = runtime.owner.update((current) => {
                const { provider: _provider, model: _model, judge: _judge, ...rest } = current.approver;
                return {
                  ...current,
                  approver: {
                    ...rest,
                    ...(chosen ? { provider: chosen.provider, model: chosen.id } : {}),
                  },
                  approval: {
                    ...current.approval,
                    nodes: {
                      ...current.approval.nodes,
                      "builtin/llm-approver": { enabled: true },
                      "builtin/classifier-approver": { enabled: false },
                    },
                  },
                };
              }, { sessionId: runtime.id });
            }

            if (!result.ok) {
              notify(ctx, `Permission settings could not be saved: ${result.messages.map((entry) => entry.message).join("\n")}`);
              continue;
            }
            if (!(await host.reload(ctx))) {
              // The candidate was not committed; resync the snapshot from
              // disk so later menu iterations read the persisted state
              // instead of stale pre-update state (which a later approver
              // model save would write back as decision disabled).
              runtime.owner.reload({ sessionId: runtime.id });
              const persistedConfig = runtime.owner.snapshot({ sessionId: runtime.id }).config;
              bypass.syncMode(persistedConfig.mode, runtime.id, persistedConfig.experimental.sandboxEnabled);
              notify(ctx, "Settings saved, but approval chain reload failed.", "warning");
            } else {
              const effectiveConfig = runtime.owner.snapshot({ sessionId: runtime.id }).config;
              bypass.syncMode(effectiveConfig.mode, runtime.id, effectiveConfig.experimental.sandboxEnabled);
              if (effectiveConfig.experimental.sandboxEnabled) {
                if (!sandboxEnabled || sandboxRuntime.state().status !== "ready") {
                  await prepareSandboxRuntime(sandboxRuntime, ctx);
                }
              } else if (sandboxEnabled || sandboxRuntime.state().status !== "disabled") {
                await sandboxRuntime.disable();
                await execution.disableRuntime();
              }
              const effectiveStrictApproval = (approvalMode === "default" || approvalMode === "auto-review") &&
                effectiveConfig.policy?.shell?.modes?.[approvalMode]?.defaultPolicy === "ask";
              if (strictApprovalChangedForSettings && effectiveStrictApproval !== requestedStrictApproval) {
                notify(ctx, "Project shell policy still requires strict approval.", "warning");
              } else {
                notify(ctx, "Permission settings saved.", "info");
              }
            }
          } catch (error) {
            notify(ctx, `Permission settings failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
          }
        }
      }

      if (!trimmed && ctx.hasUI) {
        const current = runtime.owner.snapshot({ sessionId: runtime.id }).config.mode;
        const modes = [
          ["read-only", "Deny writes and network access"],
          ["default", "Ask about external writes and network access"],
          ["auto-review", "Use configured model reviewers for requests"],
          ["full-access", "Allow remaining requests without prompts"],
        ] as const;
        const choices = modes.map(([mode, description]) =>
          `${mode}${mode === current ? " (current)" : ""} - ${description}`);
        const selected = await ctx.ui.select("Permission mode", choices);
        if (selected === undefined) return;
        const index = choices.indexOf(selected);
        const mode = modes[index]?.[0];
        if (mode === undefined) return;
        runtime.owner.setSessionMode(runtime.id, mode);
        host.setSessionMode(runtime.id, mode);
        bypass.syncMode(mode, runtime.id, runtime.owner.snapshot({ sessionId: runtime.id }).config.experimental.sandboxEnabled);
        notify(ctx, `Approval mode set to "${mode}" for the current session only.`, "info");
        return;
      }

      handlePermissionCommand(args, {
        sessionId: runtime.id,
        snapshot: (sessionId) => runtime.owner.snapshot({ sessionId }),
        notify: (message) => notify(ctx, message, "info"),
      });
    },
  });
}
