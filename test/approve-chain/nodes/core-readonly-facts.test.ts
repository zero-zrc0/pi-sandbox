import { describe, expect, it } from "vitest";
import {
  applyNodeResult,
  captureStep,
  prepareStep,
  readyCallResults,
  type CallSummary,
} from "#approve-chain/contracts";
import { analyzeStep, createBashProgramProvider } from "#approve-chain/nodes/analysis";
import { createPolicyNode } from "#approve-chain/nodes/policy";
import { createDefaultAssessmentResolver } from "#approve-chain/nodes/policy/assessment";
import { collectStepBashFacts } from "#approve-chain/nodes/analysis/bash-facts";
import { PathNormalizer } from "#approve-chain/path/path-normalizer";
import { POSIX_PATH_FLAVOR as POSIX } from "#approve-chain/path/path-flavor";
import { jsonDigest } from "../../../src/json";

const CWD = "/work/project";

/**
 * Run the production front chain for one Bash command: the same unit
 * preparation, shared parse provider and facts view the extension uses, then the
 * single policy node (`structure-analysis`/`identity` add nothing here), with its
 * batch applied to the step state.
 */
async function runChain(
  command: string,
  mode: "default" | "read-only" = "default",
): Promise<CallSummary> {
  const args = { command };
  const capture = captureStep({
    stepKey: "s",
    sessionId: "s",
    sourceEntryId: "e",
    manifestRevision: 0,
    complete: true,
    directCalls: [{ toolCallId: "c", toolName: "bash", arguments: args, argumentsDigest: jsonDigest(args) }],
  });
  if (!capture.ok) throw Error(capture.reason);
  const provider = createBashProgramProvider(capture.capture.directCalls, {
    normalizer: new PathNormalizer(POSIX, CWD, { realpathSync: (p) => p, existsSync: () => false }),
  });
  const units = await analyzeStep(capture.capture, { getBashProgram: provider });
  const prepared = prepareStep(capture.capture, units);
  if (!prepared.ok) throw Error(prepared.reason);
  const bashPrograms = await collectStepBashFacts({ calls: capture.capture.directCalls, provider });
  const node = createPolicyNode({
    mode,
    cwd: CWD,
    platform: "linux",
    rules: [],
    getBashProgram: provider,
    workspaceRoot: CWD,
    workspaceBulkDeleteAction: "deny",
    resolveAssessment: createDefaultAssessmentResolver({
      rules: [],
      cwd: CWD,
      getBashProgram: provider,
    }),
  });
  const context = {
    capture: capture.capture,
    state: prepared.state,
    node: { id: node.id, position: "front", priority: null },
    signal: new AbortController().signal,
    deadlineAt: null,
    ...(bashPrograms === undefined ? {} : { bashPrograms }),
  };
  const result = await node.evaluate(context as never, {} as never);
  const applied = applyNodeResult(
    prepared.state,
    { node: { id: node.id, priority: null }, evaluatedRevision: prepared.state.revision, result },
  );
  if (!applied.ok) throw Error(applied.reason);
  const summary = readyCallResults(applied.state)[0];
  if (summary === undefined) throw Error("no-summary");
  return summary;
}

describe("core read-only Bash facts", () => {
  it.each([
    "ls",
    "ls *.ts",
    "ls -la",
    "cat README.md",
    "cat $FILE",
    "grep TODO src/",
    "echo hi",
    "pwd",
    "find . -name '*.ts'",
    "git status",
    "git status && ls",
    "ls && cat README.md",
    "echo hi > out.txt",
  ])("allows proven local work %s in default mode", async (command) => {
    expect((await runChain(command)).decision).toBe("allow");
  });

  it.each([
    "cd sub",
    "cd sub && ls",
    "export PATH=/tmp && ls",
    "sort -o out.txt f.txt",
    "sed -i s/a/b/ f.txt",
    "find . -exec rm {} \\;",
    "eval ls",
  ])("leaves the unproven effect of %s unknown", async (command) => {
    // No link proves the effect, so the call stays unknown for the publisher to
    // map; it is not an ask and not a silent allow from a rule.
    expect((await runChain(command)).decision).toBe("unknown");
  });

  it("asks when the parse is incomplete", async () => {
    const summary = await runChain('ls "');
    expect(summary.decision).toBe("ask");
    expect(summary.reasons[0].reason).toMatchObject({ code: "UNKNOWN_DENIED" });
  });

  it("denies a host-control command instead of asking", async () => {
    const summary = await runChain("sudo ls");
    expect(summary.decision).toBe("deny");
    expect(summary.reasons[0].reason).toMatchObject({ code: "DANGER_DENIED" });
  });

  it("denies a catastrophic delete", async () => {
    const summary = await runChain("rm -rf /");
    expect(summary.decision).toBe("deny");
    expect(summary.reasons[0].reason).toMatchObject({ code: "DANGER_DENIED" });
  });

  it("escalates a redirect outside the workspace", async () => {
    const summary = await runChain("echo hi > ../outside.txt");
    expect(summary.decision).toBe("escalate");
    expect(summary.reasons[0].reason).toMatchObject({ code: "MODE_ELEVATION_DENIED" });
  });

  it("denies a proven workspace write in read-only mode and allows a core read", async () => {
    expect((await runChain("ls", "read-only")).decision).toBe("allow");
    const write = await runChain("echo hi > out.txt", "read-only");
    expect(write.decision).toBe("deny");
    expect(write.reasons[0].reason).toMatchObject({ code: "MODE_READ_ONLY_DENIED" });
  });
});
