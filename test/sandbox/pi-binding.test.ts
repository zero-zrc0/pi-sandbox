import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CONTROLLED_TOOLS,
  operationMatchesCurrentCall,
  prepareExecutionOperation,
  UNCONTROLLED_BUILTIN_TOOLS,
  validateOperationPermissions,
} from "#sandbox/adapters/pi/execution-adapter";
import type { ExecutionOperation } from "#sandbox/execution/types";
import { resolveHostPathIdentity } from "#sandbox/filesystem/path";
import { freezeJson, type JsonObject } from "../../src/json";

const CWD = process.platform === "win32" ? "C:\\work\\project" : "/work/project";

function executionCall(toolName: string, args: Record<string, unknown>, cwd = CWD) {
  return { toolName, arguments: freezeJson(args) as JsonObject, cwd };
}

describe("Pi SDK 1.0.0 tool inventory", () => {
  it("keeps controlled and host-executed tool definitions disjoint", () => {
    expect(DEFAULT_CONTROLLED_TOOLS).toEqual(["bash", "powershell", "read", "write", "edit", "grep", "find", "ls"]);
    expect(UNCONTROLLED_BUILTIN_TOOLS).toEqual([]);
    expect(
      new Set([...DEFAULT_CONTROLLED_TOOLS, ...UNCONTROLLED_BUILTIN_TOOLS]).size,
    ).toBe(8);
  });
});

describe("operation matches the current Pi call", () => {
  it("prepares relative builtin paths from the execute parameters", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-bound-target-"));
    const storedName = join(cwd, "cafe\u0301.txt");
    writeFileSync(storedName, "contents");
    try {
      const call = executionCall("read", { path: "@café.txt" }, cwd);
      const operation: ExecutionOperation = { kind: "builtin-tool", name: "read", arguments: { path: "@café.txt" } };
      expect(operationMatchesCurrentCall(call, operation)).toBeNull();
      const prepared = prepareExecutionOperation(operation, call, resolveHostPathIdentity);
      expect(prepared.ok).toBe(true);
      if (!prepared.ok || prepared.operation.kind !== "builtin-tool") return;
      expect(prepared.operation.arguments.path).toBe(resolveHostPathIdentity(storedName));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("checks target grants and explicit control-file access in the host", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-target-scope-"));
    const controlFile = join(root, ".git", "config");
    mkdirSync(dirname(controlFile), { recursive: true });
    writeFileSync(controlFile, "fixture");
    const canonicalRoot = `${root}-canonical`;
    const resolvePath = (path: string) => path.startsWith(root)
      ? `${canonicalRoot}${path.slice(root.length)}`
      : resolveHostPathIdentity(path);
    try {
      const operation: ExecutionOperation = { kind: "read-file", path: controlFile };
      const baseline = { filesystem: [{ path: root, access: "read" as const, granularity: "directory" as const }], network: { kind: "none" as const } };
      const denied = validateOperationPermissions({ operation, baseline, runtime: [], resolvePath });
      expect(denied).toMatchObject({ ok: false, code: "protected-path" });
      const approved = validateOperationPermissions({ operation,
        baseline: { ...baseline, filesystem: [
          ...baseline.filesystem,
          { path: controlFile, access: "read" as const, granularity: "file" as const },
        ] }, runtime: [],
        resolvePath });
      expect(approved).toEqual({ ok: true, additionalProtectedPaths: [] });
      const outside = validateOperationPermissions({ operation: { kind: "read-file", path: join(root, "..", "outside.txt") },
        baseline, runtime: [], resolvePath });
      expect(outside).toMatchObject({ ok: false, code: "scope-expansion" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows a protected read under .agents while keeping its write protected", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-agents-read-"));
    const skill = join(root, ".agents", "skills", "deploy", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, "skill");
    const baseline = { filesystem: [
      { path: root, access: "read" as const, granularity: "directory" as const },
      { path: root, access: "write" as const, granularity: "directory" as const },
    ], network: { kind: "none" as const } };
    try {
      const read = validateOperationPermissions({ operation: { kind: "read-file", path: skill },
        baseline, runtime: [], resolvePath: resolveHostPathIdentity });
      expect(read).toEqual({ ok: true, additionalProtectedPaths: [] });
      const write = validateOperationPermissions({ operation: { kind: "write-file", path: skill, content: "changed" },
        baseline, runtime: [], resolvePath: resolveHostPathIdentity });
      expect(write).toMatchObject({ ok: false, code: "protected-path" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("limits a parent-directory check to its exact writable file", () => {
    const parent = process.platform === "win32" ? "D:\\data" : "/data";
    const file = join(parent, "report.txt");
    const operation: ExecutionOperation = { kind: "access-dir", path: parent, forFile: file };
    const result = validateOperationPermissions({ operation,
      baseline: { filesystem: [{ path: file, access: "write", granularity: "file" }], network: { kind: "none" } },
      runtime: [], resolvePath: path => path,
    });
    expect(result).toMatchObject({ ok: true });
    const denied = validateOperationPermissions({ operation,
      baseline: { filesystem: [{ path: file, access: "read", granularity: "file" }], network: { kind: "none" } },
      runtime: [], resolvePath: path => path,
    });
    expect(denied).toMatchObject({ ok: false, code: "scope-expansion" });
  });

  it("checks the shell operation against Pi's execute parameters", () => {
    const call = executionCall("bash", { command: "echo ok" });
    expect(
      operationMatchesCurrentCall(call, {
        kind: "shell",
        command: "echo ok",
      }),
    ).toBeNull();
    expect(
      operationMatchesCurrentCall(call, {
        kind: "shell",
        command: "echo changed",
      }),
    ).toContain("command differs");
  });

  it("checks write paths, directory creation and content against Pi's parameters", () => {
    const call = executionCall("write", { path: "out.txt", content: "data" });
    expect(
      operationMatchesCurrentCall(call, {
        kind: "write-file",
        path: join(CWD, "out.txt"),
        content: "data",
      }),
    ).toBeNull();
    expect(
      operationMatchesCurrentCall(call, {
        kind: "mkdir",
        path: CWD,
      }),
    ).toBeNull();
    expect(
      operationMatchesCurrentCall(call, {
        kind: "write-file",
        path: join(CWD, "out.txt"),
        content: "other",
      }),
    ).toContain("content differs");
    expect(
      operationMatchesCurrentCall(call, {
        kind: "write-file",
        path: join(CWD, "other.txt"),
        content: "data",
      }),
    ).toContain("path differs");
    expect(
      operationMatchesCurrentCall(call, {
        kind: "mkdir",
        path: join(CWD, "sub"),
      }),
    ).toContain("mkdir path differs");
  });

  it("limits a parent-directory check to Pi's current write file", () => {
    const call = executionCall("write", { path: "out.txt", content: "data" });
    expect(
      operationMatchesCurrentCall(call, {
        kind: "access-dir",
        path: CWD,
        forFile: join(CWD, "out.txt"),
      }),
    ).toBeNull();
    expect(
      operationMatchesCurrentCall(call, {
        kind: "access-dir",
        path: dirname(CWD),
        forFile: join(dirname(CWD), "out.txt"),
      }),
    ).toContain("access-dir");
    expect(
      operationMatchesCurrentCall(call, {
        kind: "access-dir",
        path: join(CWD, "sub"),
        forFile: join(CWD, "sub", "other.txt"),
      }),
    ).toContain("access-dir");
  });

  it("checks read and edit operations against Pi's current file parameters", () => {
    const read = executionCall("read", { path: "notes.txt" });
    expect(
      operationMatchesCurrentCall(read, {
        kind: "read-file",
        path: join(CWD, "notes.txt"),
      }),
    ).toBeNull();
    expect(
      operationMatchesCurrentCall(read, {
        kind: "write-file",
        path: join(CWD, "notes.txt"),
        content: "x",
      } satisfies ExecutionOperation),
    ).toContain("file read operation");
    expect(
      operationMatchesCurrentCall(read, {
        kind: "read-file",
        path: join(CWD, "other.txt"),
      }),
    ).toContain("path differs");

    const edit = executionCall("edit", {
      path: "notes.txt",
      edits: [{ oldText: "a", newText: "b" }],
    });
    expect(
      operationMatchesCurrentCall(edit, {
        kind: "write-file",
        path: join(CWD, "notes.txt"),
        content: "b",
      }),
    ).toBeNull();
  });
});
