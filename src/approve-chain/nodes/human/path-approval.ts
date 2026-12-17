import { PathNormalizer } from "#approve-chain/services/path/path-normalizer";
import type { SessionPathApproval, SessionPathApprovalRequest } from "./selection";
import type { SessionRuleStore } from "../../services/policy/session-rules";

export interface PathSession {
  readonly normalizer: PathNormalizer;
  readonly workspaceDir: string;
  readonly sessionRules: Pick<SessionRuleStore, "set">;
}

export function sessionPathApproval(
  runtime: PathSession,
  { toolName, arguments: args, selectedFilePath, cwd }: SessionPathApprovalRequest,
): SessionPathApproval | undefined {
  const normalizer = cwd === runtime.normalizer.cwd
    ? runtime.normalizer
    : new PathNormalizer(runtime.normalizer.flavor, cwd, {
      home: runtime.normalizer.home,
      additionalLocalPaths: [runtime.workspaceDir],
    });
  // `edit` proves both directions; write is write-only, read/grep read-only.
  const surfaces: readonly ("path_read" | "path_write")[] =
    toolName === "edit" ? ["path_read", "path_write"]
      : toolName === "write" ? ["path_write"]
        : toolName === "read" || toolName === "grep" ? ["path_read"]
          : [];
  if (surfaces.length === 0) return undefined;
  const path = selectedFilePath ?? (typeof args.path === "string" && args.path.length > 0
    ? args.path
    : toolName === "read" || toolName === "grep" ? "." : "");
  if (path === "" || /[*?]/u.test(path)) return undefined;
  try {
    const target = normalizer.nativeToolPath(toolName, path);
    const paths = [target.display];
    const canonical = normalizer.canonicalize(target.display);
    if (canonical.length > 0 && canonical !== target.display) paths.push(canonical);
    const patterns = [...new Set(paths.flatMap((value) =>
      normalizer.approvalPatterns(
        value,
        (directory) => normalizer.isDirectory(directory),
      )))];
    if (patterns.length === 0) return undefined;
    return {
      surfaces,
      scope: patterns.join("  "),
      remember: (decision) => {
        for (const surface of surfaces) {
          for (const pattern of patterns) runtime.sessionRules.set(surface, pattern, decision);
        }
      },
    };
  } catch {
    return undefined;
  }
}
