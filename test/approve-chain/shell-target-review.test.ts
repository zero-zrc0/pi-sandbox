import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { CallState, BashProgramFactsView } from "#approve-chain/contracts";
import type { PowerShellProgramFactsView } from "#approve-chain/services/tool-analysis/access-intent/powershell/analysis";
import { shellTargetReview } from "#approve-chain/services/tool-analysis/shell-target-review";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function call(toolName: string, command: string): CallState {
  return {
    toolCallId: "call-1",
    toolName,
    arguments: { command },
    argumentsDigest: "digest",
    digest: "digest",
    decision: "unknown",
    source: "structure-analysis",
    history: [],
    units: [],
  };
}

describe("shellTargetReview", () => {
  it("shows a Bash symlink path and its current filesystem target without changing the command", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-shell-target-"));
    roots.push(root);
    const actualDirectory = join(root, "actual");
    const aliasDirectory = join(root, "alias");
    mkdirSync(actualDirectory);
    symlinkSync(actualDirectory, aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    const requestedPath = join(aliasDirectory, "result.txt");
    const command = `printf result > '${requestedPath}'`;
    const entry = {
      path: { value: () => requestedPath, matchValues: () => [requestedPath] },
      effect: { effect: "write" },
    };
    const view = {
      commandText: command,
      commands: [],
      programCalls: [{ dynamic: false, wrapperComplete: true }],
      workingDirectory: root,
      pathRuleCandidates: [entry],
      externalAccesses: [],
    } as unknown as BashProgramFactsView;
    const input = call("bash", command);

    expect(shellTargetReview({ call: input, bashView: view })).toEqual({
      targets: [{
        requestedPath,
        actualPath: join(actualDirectory, "result.txt"),
        effect: "write",
      }],
      unknown: false,
    });
    expect(input.arguments.command).toBe(command);
  });

  it("marks missing or unresolved PowerShell targets as unknown", () => {
    const input = call("powershell", "Set-Content -LiteralPath $path -Value x");
    const review = shellTargetReview({ call: input });

    expect(review).toEqual({ targets: [], unknown: true });
  });

  it("resolves known PowerShell targets while retaining the original command", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-powershell-target-"));
    roots.push(root);
    const actualDirectory = join(root, "actual");
    const aliasDirectory = join(root, "alias");
    mkdirSync(actualDirectory);
    symlinkSync(actualDirectory, aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    const requestedPath = join(aliasDirectory, "result.txt");
    const command = `Set-Content -LiteralPath '${requestedPath}' -Value result`;
    const input = call("powershell", command);
    const view = {
      callDigest: input.digest,
      commandText: command,
      cwd: root,
      result: {},
      analysis: {
        completeness: "complete",
        units: [],
        programInvocations: [],
        operations: [{
          fileTargets: { status: "known", value: [{ path: requestedPath, effect: "file.write" }] },
        }],
        diagnostics: [],
      },
    } as unknown as PowerShellProgramFactsView;

    expect(shellTargetReview({ call: input, powershellView: view })).toEqual({
      targets: [{ requestedPath, actualPath: join(actualDirectory, "result.txt"), effect: "write" }],
      unknown: false,
    });
    expect(input.arguments.command).toBe(command);
  });
});
