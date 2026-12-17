/**
 * Per-session host runtime.
 *
 * One Pi session owns one configuration owner, policy loader, permission manager
 * and permission service, plus the directories and path language its steps
 * resolve against. The directories are computed once here so a later step never
 * re-derives them, and the normalizer keeps the creation-time configuration that
 * the SDK permission surface answers from.
 */
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
import {
  createApprovalChainConfigOwner,
  type ApprovalChainConfigOwner,
} from "#config/owner";
import { createPolicyLoader, type PolicyLoader } from "#config/policy-loader";
import { resolveConfigPaths } from "#config/config-paths";
import { createConfigIssueReporter } from "#config/config-issue-reporter";
import { createPolicyIssueReporter } from "#config/policy-issue-reporter";
import { sessionWorkspacePath } from "#sandbox/filesystem/session-workspace";

export interface SessionRuntime {
  readonly id: string;
  readonly owner: ApprovalChainConfigOwner;
  readonly policyLoader: PolicyLoader;
  readonly manager: PermissionManager;
  readonly permissions: PermissionsService;
  readonly nodeHost: ReturnType<typeof createApprovalNodeHost>;
  readonly permissionService: PermissionService;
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
  ctx: ExtensionContext;
  disposed: boolean;
}

export interface SessionRuntimeDeps {
  readonly agentDir: string;
  /** The Pi tool registry the SDK permission surface reports against. */
  readonly getAllTools: () => ReturnType<ExtensionAPI["getAllTools"]>;
}

export function runtimeFor(
  runtimes: Map<string, SessionRuntime>,
  ctx: ExtensionContext,
  deps: SessionRuntimeDeps,
): SessionRuntime {
  const id = ctx.sessionManager.getSessionId();
  const existing = runtimes.get(id);
  if (existing !== undefined) {
    existing.ctx = ctx;
    return existing;
  }

  const workspaceDir = sessionWorkspacePath(deps.agentDir, id);
  const tempDir = join(workspaceDir, "tmp");
  const paths = resolveConfigPaths({
    agentDir: deps.agentDir,
    cwd: ctx.cwd,
  });
  const owner = createApprovalChainConfigOwner({
    paths,
    cwd: ctx.cwd,
    projectTrusted: ctx.isProjectTrusted(),
    platform: process.platform,
    shellPathVariables: { workspace: ctx.cwd, tempDir },
  });
  const snapshot = owner.snapshot({ sessionId: id });
  const policyLoader = createPolicyLoader({
    paths,
    cwd: ctx.cwd,
    projectTrusted: snapshot.projectTrusted,
    globalAgentsDir: join(deps.agentDir, "agents"),
    mcpConfigFile: join(deps.agentDir, "mcp.json"),
    projectMcpConfigFile: join(ctx.cwd, ".pi", "mcp.json"),
  });
  const flavor = pathFlavorForPlatform(process.platform);
  const sessionRules = new SessionRuleStore({ flavor });
  let runtime!: SessionRuntime;
  const manager = new PermissionManager({
    flavor,
    session: sessionRules,
    loadPolicy: agent => policyLoader.load(agent, owner.snapshot({ sessionId: id })),
    shellTools: snapshot.config.shellTools,
  });
  const normalizer = new PathNormalizer(flavor, ctx.cwd, {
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
    commandEffects: () => ({ project: owner.snapshot({ sessionId: id }).config.commandEffects ?? {} }),
  });
  const permissions: PermissionsService = Object.freeze({
    checkPermission: (toolName: string, input?: unknown): PermissionCheckResult => {
      const agent = getActiveAgentName(runtime.ctx);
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
    getToolPermission: (toolName: string) => permissionService.toolState(toolName, getActiveAgentName(runtime.ctx)),
  });
  const nodeHost = createApprovalNodeHost({
    onWarning: (warning) => notify(runtime.ctx, warning.message),
  });
  const reportConfig = createConfigIssueReporter({
    readIssues: () => owner.snapshot({ sessionId: id }).issues,
    notify: (message) => notify(runtime.ctx, message),
  });
  const reportPolicy = createPolicyIssueReporter({
    readIssues: (agentName) => policyLoader.load(agentName || undefined, owner.snapshot({ sessionId: id })).messages,
    notify: (message) => notify(runtime.ctx, message),
  });
  runtime = {
    id,
    owner,
    policyLoader,
    manager,
    permissions,
    nodeHost,
    permissionService,
    sessionRules,
    normalizer,
    workspaceDir,
    tempDir,
    flavor,
    home: normalizer.home,
    reportConfig,
    reportPolicy,
    ctx,
    disposed: false,
  };
  runtimes.set(id, runtime);
  publishPermissionsService(id, permissions);
  return runtime;
}
