import { join } from "node:path";

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach } from "vitest";
import { sentenceFor } from "../../../src/approve-chain/contracts/decision-reasons";

import {
  createPiExecutionAdapter,
  type AnyToolDefinition,
  type ControlledToolName,
  type PiExecutionAdapter,
} from "#sandbox/adapters/pi/execution-adapter";
import type { ExecutionController } from "#sandbox/execution/controller";
import type { ExecutionRecord } from "#sandbox/execution/types";
import {
  createTestLayout,
  testExecutionEnvironment,
  makeController,
  removeTestLayout,
  type TestLayout,
} from "./harness";

export const SESSION_ID = "plan-11-validity-session";

const layouts: TestLayout[] = [];
const adapters: PiExecutionAdapter[] = [];

/**
 * Call once at the top level of a test file that uses the rig. Each file owns
 * its hook, so a shared module cannot bind cleanup to only one of them.
 */
export function useInvalidationCleanup(): void {
  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.dispose();
    for (const layout of layouts.splice(0)) removeTestLayout(layout);
  });
}

export interface InvalidationHarnessOptions {
  readonly environment?: Readonly<Record<string, string>>;
  readonly scenario?: string;
  readonly onRecord?: (record: ExecutionRecord) => void;
  readonly maxConcurrent?: number;
  readonly configRevision?: string;
  readonly readConfigRevision?: () => string;
  readonly beforePlan?: () => void;
  readonly maxOutstandingCalls?: number;
  /** Approval budget for the whole tool call, in milliseconds. */
  readonly deadlineMs?: number;
  /** Extra process environment for the fake native backend. */
  readonly executionEnvironmentExtra?: Readonly<Record<string, string>>;
}

export interface InvalidationHarness {
  readonly layout: TestLayout;
  readonly adapter: PiExecutionAdapter;
  readonly controller: ExecutionController;
  readonly records: ExecutionRecord[];
  readonly nativePidFile: string;
  /** Start a real tool call without a stored approval record. */
  pendingCall: (
    toolName: ControlledToolName,
    toolCallId: string,
    input: Record<string, unknown>,
    sessionId?: string,
  ) => Promise<unknown>;
  /** Run a real tool call through to completion. */
  runCall: (
    toolName: ControlledToolName,
    toolCallId: string,
    input: Record<string, unknown>,
    sessionId?: string,
  ) => Promise<unknown>;
}

export async function createInvalidationHarness(
  options: InvalidationHarnessOptions = {},
): Promise<InvalidationHarness> {
  const layout = createTestLayout("plan11-validity");
  layouts.push(layout);
  const nativePidFile = join(layout.root, "native.pid");
  const records: ExecutionRecord[] = [];
  const scenario = options.scenario ?? "ok";
  const controller = makeController({
    layout,
    scenario,
    maxConcurrent: options.maxConcurrent ?? 2,
    environment: testExecutionEnvironment({
      FIXTURE_SELF_PID_FILE: nativePidFile,
      ...(options.executionEnvironmentExtra ?? {}),
    }),
    onRecord: (record) => {
      records.push(record);
      options.onRecord?.(record);
    },
  });
  let definitions: readonly AnyToolDefinition[] = [];

  const adapter = createPiExecutionAdapter({
    controller,
    renderReason: sentenceFor,
    cwd: layout.workspace,
    ...(options.maxOutstandingCalls === undefined
      ? {}
      : { maxOutstandingCalls: options.maxOutstandingCalls }),
    plan: {
      mode: "default",
      baseline: {
        filesystem: [
          { path: layout.workspace, access: "read", granularity: "directory" },
          { path: layout.workspace, access: "write", granularity: "directory" },
        ],
        network: { kind: "none" },
      },
      configRevision: options.configRevision ?? "c1",
      backendId: "fixture-direct",
      ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
      ...(options.readConfigRevision === undefined
        ? {}
        : { readConfigRevision: options.readConfigRevision }),
      readEnvironment: () => options.environment ?? {},
      ...(options.beforePlan === undefined
        ? {}
        : {
            oneCallDefault: () => {
              options.beforePlan?.();
              return undefined;
            },
          }),
    },
  });
  definitions = adapter.definitions;
  adapters.push(adapter);

  function definitionFor(toolName: ControlledToolName): AnyToolDefinition {
    const definition = definitions.find((candidate) => candidate.name === toolName);
    if (!definition) throw new Error(`the rig registered no ${toolName}`);
    return definition;
  }

  function contextFor(sessionId: string): ExtensionToolContext {
    return {
      cwd: layout.workspace,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => undefined,
      },
    } as unknown as ExtensionToolContext;
  }

  function pendingCall(
    toolName: ControlledToolName,
    toolCallId: string,
    input: Record<string, unknown>,
    sessionId = SESSION_ID,
  ): Promise<unknown> {
    const definition = definitionFor(toolName);
    const execute = definition.execute as (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: undefined,
      ctx: ExtensionToolContext,
    ) => Promise<unknown>;
    return execute(toolCallId, input, undefined, undefined, contextFor(sessionId));
  }

  async function runCall(
    toolName: ControlledToolName,
    toolCallId: string,
    input: Record<string, unknown>,
    sessionId = SESSION_ID,
  ): Promise<unknown> {
    return pendingCall(toolName, toolCallId, input, sessionId);
  }

  return {
    layout,
    adapter,
    controller,
    records,
    nativePidFile,
    pendingCall,
    runCall,
  };
}

function resultText(value: unknown): string {
  const content = (value as { content?: { type: string; text?: string }[] }).content;
  return (content ?? []).map((part) => part.text ?? "").join(" ");
}

/**
 * A refusal can reach the test either as an error tool result (Pi's own agent
 * loop) or as a rejection (calling the definition directly). Both mean the
 * same thing here: the operation never started.
 */
export async function outcomeText(promise: Promise<unknown>): Promise<string> {
  try {
    return resultText(await promise);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
