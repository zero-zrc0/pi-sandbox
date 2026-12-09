import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import {
  captureExecutionRequest,
  compileExecutionPlan,
  filterExecutionEnvironment,
  selectExecutionEnvironment,
} from "#sandbox/execution/plan";
import {
  CONFIG_REVISION,
  POLICY_REVISION,
  compileTestPlan,
  compileTestRequest,
  makeExecutionCall,
} from "./fixtures/harness";

const workspace = process.platform === "win32" ? "C:\\work\\project" : "/work/project";

function executionCall() {
  return makeExecutionCall({
    cwd: workspace,
    toolName: "write",
    args: { path: "out.txt", content: "data" },
  });
}

describe("execution plan compilation", () => {
  it("keeps the selected system bubblewrap binary in the protected paths", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-protected-runtime-"));
    const systemBubblewrapPath = join(root, "bwrap");
    writeFileSync(systemBubblewrapPath, "runtime");
    try {
      const result = compileExecutionPlan({
        baseline: { filesystem: [{ path: root, access: "write", granularity: "directory" }], network: { kind: "none" } },
        protectedPaths: [systemBubblewrapPath],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reason);
      expect(result.plan.filesystem).toContainEqual(expect.objectContaining({ path: systemBubblewrapPath, access: "deny-write" }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not let the baseline network destination cross the configured network ceiling", () => {
    const input = {
      baseline: {
        filesystem: [{ path: workspace, access: "write" as const, granularity: "directory" as const }],
        network: {
          kind: "destinations" as const,
          destinations: [{ host: "api.example.com", port: 443 }],
        },
      },

    };
    const denied = compileExecutionPlan({ ...input, networkCeiling: { kind: "none" } });
    expect(denied.ok && denied.plan.network).toEqual({ kind: "none" });
    const allowed = compileExecutionPlan({ ...input, networkCeiling: { kind: "destinations", destinations: [{ host: "api.example.com", port: 443 }] } });
    expect(allowed.ok && allowed.plan.network).toEqual({ kind: "destinations", destinations: [{ host: "api.example.com", port: 443, source: "baseline" }] });
  });
  it("preserves action, revisions, granularity, source, cwd, environment and deadline", () => {
    const facts = executionCall();
    const request = compileTestRequest({
      call: facts,
      operation: { kind: "write-file", path: join(workspace, "out.txt"), content: "data" },
      workspace,
      baselineFilesystem: [
        { path: workspace, access: "write", granularity: "directory" },
        {
          path: join(workspace, "out.txt"),
          access: "write",
          granularity: "file",
        },
      ],
      environment: { PATH: "C:\\Windows\\System32" },
      deadlineMs: 60_000,
    });

    const plan = request.plan;
    expect(plan.version).toBe(3);
    expect(request.requestId).toBe(facts.requestId);
    expect(request.toolCallId).toBe(facts.toolCallId);
    expect(request.actionDigest).toBe(facts.actionDigest);
    expect(request.sessionId).toBe(facts.sessionId);
    expect(request.toolName).toBe("write");
    expect(request.mode).toBe("default");
    expect(request.policyRevision).toBe(POLICY_REVISION);
    expect(request.configRevision).toBe(CONFIG_REVISION);
    expect(request.backendId).toBe("fixture-direct");
    expect(request.start.cwd).toBe(workspace);
    expect(request.start.environment).toEqual({ PATH: "C:\\Windows\\System32" });
    expect(plan.filesystem).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: workspace,
          access: "write",
          granularity: "directory",
          source: "baseline",
        }),
        expect.objectContaining({
          path: join(workspace, "out.txt"),
          access: "write",
          granularity: "file",
          source: "baseline",
        }),
      ]),
    );
    expect(request.start.deadlineAt).toBeGreaterThan(Date.now());
  });

  it("adds sensitive path rules to the permission digest", () => {
    const secret = join(workspace, "secret");
    const input = {
      baseline: { filesystem: [
        { path: workspace, access: "read" as const, granularity: "directory" as const },
        { path: workspace, access: "write" as const, granularity: "directory" as const },
      ], network: { kind: "none" as const } },

      sensitivePaths: [{ requestedPath: secret, path: secret, granularity: "directory" as const,
        identity: { device: "1", inode: "2" } }],
    };
    const plan = compileExecutionPlan({ ...input });
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.plan.filesystem).toContainEqual({ ...input.sensitivePaths[0], access: "deny-access", source: "protection" });
    const withoutSensitivePath = compileExecutionPlan({ ...input, sensitivePaths: [] });
    expect(withoutSensitivePath.ok).toBe(true);
    if (!withoutSensitivePath.ok) throw new Error(withoutSensitivePath.reason);
    expect(withoutSensitivePath.plan.digest).not.toBe(plan.plan.digest);
  });

  it("records runtime filesystem grants in the bound plan", () => {
    const runtimePath = join(workspace, "runtime");
    const result = compileExecutionPlan({
      baseline: { filesystem: [{ path: workspace, access: "write", granularity: "directory" }], network: { kind: "none" } },
      runtimeFilesystem: [{ path: runtimePath, access: "read", granularity: "directory" }],

    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.plan.filesystem).toContainEqual({ path: runtimePath, access: "read", granularity: "directory", source: "runtime" });
    const withoutRuntime = compileExecutionPlan({
      baseline: { filesystem: [{ path: workspace, access: "write", granularity: "directory" }], network: { kind: "none" } },

    });
    expect(withoutRuntime.ok).toBe(true);
    if (!withoutRuntime.ok) throw new Error(withoutRuntime.reason);
    expect(withoutRuntime.plan.digest).not.toBe(result.plan.digest);
  });

  it("omits missing automatic control paths", () => {
    const target = join(workspace, ".git", "config");
    const plan = compileTestPlan({
      call: executionCall(),
      operation: { kind: "write-file", path: join(workspace, "out.txt"), content: "x" },
      workspace,
    });
    expect(plan.filesystem).not.toContainEqual(expect.objectContaining({ path: join(workspace, ".git"), access: "deny-write" }));
  });

  it("protects an existing control directory under a writable grant", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-plan-control-"));
    const git = join(root, ".git");
    mkdirSync(git);
    try {
      const target = join(git, "config");
      const facts = makeExecutionCall({ cwd: root, toolName: "write", args: { path: target, content: "x" } });
      const plan = compileTestPlan({
        call: facts,
        operation: { kind: "write-file", path: target, content: "x" },
        workspace: root,
      });
      expect(plan.filesystem).toContainEqual(expect.objectContaining({ path: git, access: "deny-write" }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records an exact read grant for a protected control read", () => {
    const target = join(workspace, ".aws", "credentials");
    const facts = makeExecutionCall({ cwd: workspace, toolName: "read", args: { path: target } });
    const plan = compileTestPlan({
      call: facts,
      operation: { kind: "read-file", path: target },
      workspace,
      baselineFilesystem: [
        { path: workspace, access: "read", granularity: "directory" },
        { path: target, access: "read", granularity: "file" },
      ],
    });
    expect(plan.filesystem).toContainEqual(
      expect.objectContaining({
        path: target,
        access: "read",
        granularity: "file",
        source: "baseline",
      }),
    );
  });

  it("rejects a directory write grant inside a protected control path", () => {
    const result = compileExecutionPlan({
      baseline: {
        filesystem: [
          {
            path: join(workspace, ".agents"),
            access: "write",
            granularity: "directory",
          },
        ],
        network: { kind: "none" },
      },





    });
    expect(result).toEqual(
      expect.objectContaining({ ok: false, code: "protected-path" }),
    );
  });

  it("records the host-approved shell interpreter in a shell plan", () => {
    const command = "echo ok";
    const facts = makeExecutionCall({
      cwd: workspace,
      toolName: "bash",
      args: { command },
    });
    const request = compileTestRequest({
      call: facts,
      operation: { kind: "shell", command },
      workspace,
      shell: "C:\\Windows\\System32\\cmd.exe",
    });
    expect(request.start.operation).toMatchObject({
      kind: "shell",
      command,
      shell: "C:\\Windows\\System32\\cmd.exe",
    });
  });


  it("keeps baseline network destinations", () => {
    const facts = executionCall();
    const plan = compileTestPlan({
      call: facts,
      operation: { kind: "shell", command: "echo ok" },
      workspace,
      network: {
        kind: "destinations",
        destinations: [{ host: "a.example.com", port: 443 }],
      },
    });
    expect(plan.network).toEqual({
      kind: "destinations",
      destinations: [
        { host: "a.example.com", port: 443, source: "baseline" },
      ],
    });
    const all = compileTestPlan({
      call: facts,
      operation: { kind: "shell", command: "echo ok" },
      workspace,
      network: { kind: "all" },
    });
    expect(all.network).toEqual({ kind: "all" });
  });

  it("normalizes baseline destinations without duplicating or widening", () => {
    const base = {
      call: executionCall(),
      operation: { kind: "shell" as const, command: "echo ok" },
      workspace,
    };
    expect(
      compileTestPlan({
        ...base,
        network: {
          kind: "destinations",
          destinations: [
            { host: "a.example.com", port: 443 },
            { host: "b.example.com", port: 8443 },
          ],
        },
      }).network,
    ).toEqual({
      kind: "destinations",
      destinations: [
        { host: "a.example.com", port: 443, source: "baseline" },
        { host: "b.example.com", port: 8443, source: "baseline" },
      ],
    });

    expect(
      compileTestPlan({
        ...base,
        network: {
          kind: "destinations",
          destinations: [{ host: "a.example.com" }],
        },
      }).network,
    ).toEqual({
      kind: "destinations",
      destinations: [{ host: "a.example.com", source: "baseline" }],
    });

    expect(
      compileTestPlan({
        ...base,
        network: { kind: "none" },
      }).network,
    ).toEqual({ kind: "none" });
  });

  it("refuses an invalid baseline destination", () => {
    const base = {
      baseline: { filesystem: [{ path: workspace, access: "write" as const, granularity: "directory" as const }], network: { kind: "none" as const } },
    };
    expect(
      compileExecutionPlan({
        ...base,
        baseline: {
          filesystem: [{ path: workspace, access: "write", granularity: "directory" }],
          network: {
            kind: "destinations",
            destinations: [{ host: "a.example.com", port: 0 }],
          },
        },
      }),
    ).toEqual(expect.objectContaining({ ok: false, code: "scope-expansion" }));

    expect(
      compileExecutionPlan({
        ...base,
        baseline: {
          filesystem: [{ path: workspace, access: "write", granularity: "directory" }],
          network: {
            kind: "destinations",
            destinations: [{ host: "", port: 443 }],
          },
        },
      }),
    ).toEqual(expect.objectContaining({ ok: false, code: "scope-expansion" }));
  });

  it.skipIf(process.platform !== "win32")("preserves Windows executable paths regardless of environment-name case", () => {
    expect(selectExecutionEnvironment({ Path: "C:\\tools", ComSpec: "C:\\Windows\\cmd.exe" })).toEqual({
      PATH: "C:\\tools",
      COMSPEC: "C:\\Windows\\cmd.exe",
    });
    expect(filterExecutionEnvironment({ ComSpec: "C:\\Windows\\cmd.exe" })).toEqual({
      ok: true,
      environment: { COMSPEC: "C:\\Windows\\cmd.exe" },
    });
  });

  it("filters environment names before creating a request", () => {
    expect(
      filterExecutionEnvironment({ CONTROLLER_API_KEY: "secret" }),
    ).toEqual(
      expect.objectContaining({ ok: false }),
    );
  });

  it("keeps call, mode, deadline and environment outside the permission digest", () => {
    const facts = executionCall();
    const request = compileTestRequest({ call: facts, operation: { kind: "shell", command: "echo ok" }, workspace });
    const changedStart = compileTestRequest({ call: facts, operation: { kind: "shell", command: "echo changed" },
      workspace, mode: "auto-review", environment: { PATH: "C:\\Windows\\System32" }, deadlineMs: 60_000 });
    expect(changedStart.plan.digest).toBe(request.plan.digest);
    expect(captureExecutionRequest({ ...request, start: { ...request.start, deadlineAt: Number.NaN } })).toBeNull();
  });

  it("freezes every nested object and array of a compiled plan", () => {
    const facts = executionCall();
    const request = compileTestRequest({ call: facts, operation: { kind: "shell", command: "echo ok" }, workspace,
      baselineFilesystem: [{ path: workspace, access: "write", granularity: "directory" }],
      network: { kind: "destinations", destinations: [{ host: "example.com", port: 443 }] } });
    const captured = captureExecutionRequest(request);
    expect(captured).not.toBeNull();
    if (!captured) throw new Error("request capture failed");
    const plan = captured.plan;
    for (const value of [
      plan,
      plan.filesystem,
      plan.filesystem[0],
      plan.network,
      (plan.network.kind === "destinations" ? plan.network.destinations : [])[0],
      captured.start,
      captured.start.operation,
      captured.start.environment,
    ]) {
      expect(Object.isFrozen(value as object)).toBe(true);
    }
    expect(() => {
      (captured.start.operation as { command?: string }).command = "echo tampered";
    }).toThrow(TypeError);
  });
});
