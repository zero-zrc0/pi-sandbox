import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureSessionWorkspace, sessionWorkspacePath } from "#sandbox/filesystem/session-workspace";

describe("session workspace paths", () => {
  it("isolates arbitrary session IDs and keeps path components portable", () => {
    const root = mkdtempSync(join(tmpdir(), "session-workspace-"));
    try {
      const ids = ["", "A", "a", "../tmp", "\ud800", "\ud801", "x".repeat(30), "x".repeat(31), "x".repeat(90)];
      const paths = ids.map(id => ensureSessionWorkspace(root, id));
      expect(new Set(paths.map(path => path.toLowerCase())).size).toBe(ids.length);
      ids.forEach((id, index) => {
        expect(paths[index]).toBe(sessionWorkspacePath(root, id));
        expect(relative(root, paths[index]).split(sep).every(part => part.length <= 121)).toBe(true);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
