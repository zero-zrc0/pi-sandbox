import { statSync } from "node:fs";
import { join } from "node:path";
import { createPolicyLoader, type PolicyScopeFiles } from "./policy-loader";
import { createApprovalChainConfigOwner, type ApprovalChainConfigOwner, type ApprovalChainConfigSnapshot } from "./owner";
import { resolveConfigPaths } from "./config-paths";

function stamp(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "unreadable";
  }
}

function configFiles(paths: PolicyScopeFiles) {
  return {
    permissions: JSON.stringify([
      stamp(paths.globalConfigFile), stamp(paths.projectConfigFile),
      paths.agentFile, stamp(paths.agentFile), paths.projectAgentFile, stamp(paths.projectAgentFile),
    ]),
    mcp: JSON.stringify([stamp(paths.mcpGlobalFile), stamp(paths.mcpProjectFile)]),
  };
}

export function createSessionConfig(input: {
  sessionId: string;
  cwd: string;
  agentDir: string;
  tempDir: string;
  projectTrusted: boolean;
  agent?: string;
}) {
  const { sessionId, cwd, agentDir, tempDir, projectTrusted } = input;
  const paths = resolveConfigPaths({ agentDir, cwd });
  const owner = createApprovalChainConfigOwner({
    paths, cwd, projectTrusted, platform: process.platform,
    shellPathVariables: { workspace: cwd, tempDir },
  });
  const policyLoader = createPolicyLoader({
    paths, cwd, projectTrusted,
    globalAgentsDir: join(agentDir, "agents"),
    mcpConfigFile: join(agentDir, "mcp.json"),
    projectMcpConfigFile: join(cwd, ".pi", "mcp.json"),
  });
  const snapshot = () => owner.snapshot({ sessionId });
  const policy = (agent?: string, config = snapshot()) => policyLoader.load(agent, config);
  let agent = input.agent;
  let sources = policy(agent).paths;
  let files = configFiles(sources);

  function filesFor(name: string | undefined) {
    return name === agent ? sources : policy(name).paths;
  }

  return {
    snapshot,
    policy,
    saveChanges: (mutate: Parameters<ApprovalChainConfigOwner["saveChanges"]>[0]) =>
      owner.saveChanges(mutate, { sessionId }),
    setMode: (mode: ApprovalChainConfigSnapshot["config"]["mode"] | null) => owner.setSessionMode(sessionId, mode),
    changes(name: string | undefined) {
      const current = configFiles(filesFor(name));
      if (current.mcp !== files.mcp) return "mcp" as const;
      if (name !== agent || current.permissions !== files.permissions) return "permissions" as const;
      return undefined;
    },
    prepareReload(name: string | undefined) {
      const nextSources = filesFor(name);
      const next = configFiles(nextSources);
      const candidate = owner.update({ sessionId });
      let committed = false;
      return {
        get configuration() { return committed ? snapshot() : candidate.snapshot; },
        commit() {
          if (!candidate.commit()) return false;
          committed = true;
          files = next;
          sources = nextSources;
          agent = name;
          return true;
        },
      };
    },
  };
}
