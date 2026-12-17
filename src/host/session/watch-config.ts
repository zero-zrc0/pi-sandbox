import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PermissionExtension } from "../pi/extension-ports";
import { notify } from "../ui/permission-ui";
import type { SessionRuntime } from "./runtime";

export function watchConfig(
  runtime: SessionRuntime,
  agentDir: string,
  cwd: string,
  host: Pick<PermissionExtension, "reload">,
): () => void {
  const snapshot = runtime.owner.snapshot({ sessionId: runtime.id });
  const files = [
    { path: snapshot.paths.globalConfigFile, mcp: false },
    { path: join(agentDir, "mcp.json"), mcp: true },
    ...(snapshot.projectTrusted ? [
      { path: snapshot.paths.projectConfigFile, mcp: false },
      { path: join(cwd, ".pi", "mcp.json"), mcp: true },
    ] : []),
  ];
  // Establish a baseline synchronously so an immediate replacement is visible.
  const stamp = (path: string) => {
    try {
      const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
      return stat === undefined ? "missing" : `${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code ?? "unreadable";
    }
  };
  const contents = (path: string) => {
    try { return readFileSync(path, "utf8"); }
    catch (error) { return (error as NodeJS.ErrnoException).code ?? null; }
  };
  const tracked = files.map(file => ({ ...file, stamp: stamp(file.path), contents: contents(file.path) }));
  const watcher = setInterval(() => {
    let changed = false;
    let refreshMcp = false;
    for (const file of tracked) {
      const current = stamp(file.path);
      if (current === file.stamp) continue;
      file.stamp = current;
      const updated = contents(file.path);
      if (file.contents === updated) continue;
      file.contents = updated;
      changed = true;
      refreshMcp ||= file.mcp;
    }
    if (changed) void host.reload(runtime.ctx, refreshMcp).catch(error => {
      notify(runtime.ctx, error instanceof Error ? error.message : String(error), "warning");
    });
  }, 250);
  watcher.unref();
  return () => clearInterval(watcher);
}
