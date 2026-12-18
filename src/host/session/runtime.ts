import { createSessionAnalysis } from "#approve-chain/services/tool-analysis/session-analysis";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSessionConfig } from "#config/session-config";
import { getActiveAgentName } from "./active-agent";
import { notify } from "../ui/permission-ui";
import type { PermissionCheckResult, PermissionsService } from "../../service";
import { publishPermissionsService } from "../../service";
import { createApprovalNodeHost } from "#approve-chain/services/node-loader/manager";
import { PermissionManager } from "#approve-chain/services/permission-query/permission-manager";
import { PermissionResolver } from "#approve-chain/services/permission-query/permission-resolver";
import { PermissionService } from "#approve-chain/services/permission-query/permissions-service";
import { SessionRuleStore } from "#approve-chain/services/policy/session-rules";
import { pathFlavorForPlatform, type PathFlavor } from "#approve-chain/services/path/path-flavor";
import { PathNormalizer } from "#approve-chain/services/path/path-normalizer";
import { isMcpAdapterTool, isMcpDiscoveryCall } from "#approve-chain/services/tool-analysis/access-intent/mcp-targets";
import type { ApprovalChainConfigSnapshot } from "#config/owner";
import type { PolicyLoaderView } from "#config/policy-loader";
import { createConfigIssueReporter } from "#config/config-issue-reporter";
import { createPolicyIssueReporter } from "#config/policy-issue-reporter";
import { sessionWorkspacePath } from "#sandbox/filesystem/session-workspace";

export interface SessionRuntime {
  readonly id: string;
  readonly analysis: ReturnType<typeof createSessionAnalysis>;
  readonly config: ReturnType<typeof createSessionConfig>;
  readonly snapshot: ApprovalChainConfigSnapshot;
  bindPolicy(snapshot: ApprovalChainConfigSnapshot, agent: string | undefined, policy: PolicyLoaderView): {
    manager: PermissionManager;
    permissions: PermissionsService;
  };
  readonly nodeHost: ReturnType<typeof createApprovalNodeHost>;
  readonly sessionRules: SessionRuleStore;
  readonly normalizer: PathNormalizer;
  /** Persistent per-session workspace; granted as a local path while sandboxed. */
  readonly workspaceDir: string;
  /** Session temporary directory used by the shell policy `${tempDir}`. */
  readonly tempDir: string;
  readonly flavor: PathFlavor;
  readonly home: string;
  readonly reportConfig: ReturnType<typeof createConfigIssueReporter>;
  readonly reportPolicy: ReturnType<typeof createPolicyIssueReporter>;
  readonly ctx: ExtensionContext;
}

export interface SessionRuntimeDeps {
  readonly agentDir: string;
  /** The Pi tool registry the SDK permission surface reports against. */
  readonly getAllTools: () => ReturnType<ExtensionAPI["getAllTools"]>;
}

export function createSessionRuntime(
  session: { readonly id: string; readonly ctx: ExtensionContext },
  deps: SessionRuntimeDeps,
): SessionRuntime {
  const { id, ctx } = session;
  const workspaceDir = sessionWorkspacePath(deps.agentDir, id);
  const tempDir = join(workspaceDir, "tmp");
  const initialAgent = getActiveAgentName(ctx);
  const config = createSessionConfig({
    sessionId: id, agentDir: deps.agentDir, cwd: ctx.cwd, tempDir,
    projectTrusted: ctx.isProjectTrusted(), agent: initialAgent,
  });
  const snapshot = config.snapshot();
  const flavor = pathFlavorForPlatform(process.platform);
  const sessionRules = new SessionRuleStore({ flavor });
  function createPermissions(snapshot: ApprovalChainConfigSnapshot, agent: string | undefined, policy: PolicyLoaderView) {
    const manager = new PermissionManager({
      flavor,
      session: sessionRules,
      loadPolicy: () => policy,
      shellTools: snapshot.config.shellTools,
    });
    const normalizer = new PathNormalizer(flavor, snapshot.cwd, {
      infrastructureReadPaths: snapshot.config.piInfrastructureReadPaths,
      additionalLocalPaths: snapshot.config.experimental.sandboxEnabled ? [workspaceDir] : [],
    });
    const resolver = new PermissionResolver({
      manager,
      normalizer,
      shellTools: snapshot.config.shellTools,
    });
    const permissionService = new PermissionService({
      manager, resolver, normalizer, session: sessionRules,
      commandEffects: () => ({ project: snapshot.config.commandEffects ?? {} }),
    });
    const permissions: PermissionsService = Object.freeze({
      checkPermission: (toolName: string, input?: unknown): PermissionCheckResult => {
        if (isMcpDiscoveryCall(toolName, input ?? {}) &&
          isMcpAdapterTool(deps.getAllTools().find((tool) => tool.name === toolName))) {
          return { toolName, state: "allow", source: "mcp", origin: "builtin" };
        }
        if ((toolName === "bash" || toolName === "shell") && typeof input === "string") {
          return permissionService.checkBash(input, agent);
        }
        if (toolName.startsWith("mcp__")) return permissionService.checkMcp(toolName, agent);
        return permissionService.checkTool(toolName, input ?? {}, agent);
      },
      getToolPermission: (toolName: string) => permissionService.toolState(toolName, agent),
    });
    return { manager, permissions, normalizer };
  }

  let active = createPermissions(snapshot, initialAgent, config.policy(initialAgent));

  // An idle SDK query can preview edits without changing the active execution plan.
  function query(): PermissionsService {
    if (!session.ctx.isIdle()) return active.permissions;
    const agent = getActiveAgentName(session.ctx);
    if (!config.changes(agent)) return active.permissions;
    let candidate: ApprovalChainConfigSnapshot;
    try {
      candidate = config.prepareReload(agent).configuration;
    } catch {
      // Turn preparation reports incompatible edits and retains the previous policy.
      return active.permissions;
    }
    return createPermissions(candidate, agent, config.policy(agent, candidate)).permissions;
  }

  const nodeHost = createApprovalNodeHost({
    onWarning: (warning) => notify(session.ctx, warning.message),
  });
  const reportConfig = createConfigIssueReporter({
    readIssues: () => config.snapshot().issues,
    notify: (message) => notify(session.ctx, message),
  });
  const reportPolicy = createPolicyIssueReporter({
    readIssues: (agentName) => config.policy(agentName || undefined).messages,
    notify: (message) => notify(session.ctx, message),
  });
  const runtime: SessionRuntime = {
    id,
    config,
    analysis: createSessionAnalysis({ id, flavor, home: active.normalizer.home, workspaceDir, sessionRules }),
    get snapshot() { return config.snapshot(); },
    bindPolicy(config, agent, policy) {
      active = createPermissions(config, agent, policy);
      return active;
    },
    nodeHost,
    sessionRules,
    get normalizer() { return active.normalizer; },
    workspaceDir,
    tempDir,
    flavor,
    home: active.normalizer.home,
    reportConfig,
    reportPolicy,
    get ctx() { return session.ctx; },
  };
  publishPermissionsService(id, {
    checkPermission: (tool, input) => query().checkPermission(tool, input),
    getToolPermission: tool => query().getToolPermission(tool),
  });
  return runtime;
}
