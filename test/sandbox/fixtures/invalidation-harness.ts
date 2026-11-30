import { join } from "node:path";

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach } from "vitest";
import { sentenceFor } from "../../../src/approve-core/reasons";

import {
  createPiExecutionAdapter,
  type AnyToolDefinition,
  type ControlledToolName,
  type PiExecutionAdapter,
} from "#sandbox/pi";
import type { ExecutionController } from "#sandbox/lifecycle";
import type { ExecutionRecord, FilesystemGrantInput } from "#sandbox/types";
import { ToolInvocationBindingStore } from "#sandbox/execution-binding";
import {
  captureToolInvocationSeed,
  finalizeToolInvocation,
} from "../../../src/invocation";
import {
  createTestLayout,
  testExecutionEnvironment,
  makeController,
  removeTestLayout,
  type TestLayout,
} from "./harness";

const OWNER = "plan-11-validity-owner";
const BINDING_ID = "plan-11-validity-binding";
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
  readonly policy?: () => string;
  /** Stop inside `host.verifyScope` for matching calls until released. */
  readonly holdVerification?: (toolCallId: string) => boolean;
  readonly onRecord?: (record: ExecutionRecord) => void;
  readonly maxConcurrent?: number;
  readonly configRevision?: string;
  readonly readConfigRevision?: () => string;
  /**
   * @deprecated Approved extensions no longer exist; the source derives every
   * grant from the baseline. Kept so a legacy test can still use its callback
   * as the mid-call host hook it was written around: the function is invoked
   * (without applying its returned grants) where the derivation used to run.
   */
  readonly approvedScope?: (invocation: unknown) => {
    readonly filesystem?: readonly FilesystemGrantInput[];
    readonly network?: readonly { readonly host: string; readonly port?: number }[];
  };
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
  /** Resolves once the adapter has entered `host.verifyScope`. */
  readonly verificationEntered: Promise<void>;
  releaseVerification: () => void;
  /** Start a real tool call; the promise stays pending while verification is held. */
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
  const bindings = new ToolInvocationBindingStore();
  const policy = options.policy ?? (() => "r1");
  let definitions: readonly AnyToolDefinition[] = [];

  let releaseHeld!: () => void;
  const held = new Promise<void>((resolve) => (releaseHeld = resolve));
  let markEntered!: () => void;
  const verificationEntered = new Promise<void>((resolve) => (markEntered = resolve));

  const registeredTools = () =>
    definitions.map((definition) => ({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      sourceInfo: {
        path: "<plan11-test>",
        source: "plan11-test",
        scope: "temporary",
        origin: "top-level",
      },
    }));

  const adapter = createPiExecutionAdapter({
    controller,
    bindings,
    owner: OWNER,
    bindingId: BINDING_ID,
    renderReason: sentenceFor,
    cwd: layout.workspace,
    ...(options.maxOutstandingCalls === undefined
      ? {}
      : { maxOutstandingCalls: options.maxOutstandingCalls }),
    host: {
      getAllTools: registeredTools,
      readRequester: (ctx) => ({
        sessionId: ctx.sessionManager.getSessionId(),
        agentName: null,
      }),
      readEnvironment: () => options.environment ?? {},
      readCurrentScopeRevision: () => policy(),
      verifyScope: async (invocation) => {
        markEntered();
        if (options.holdVerification?.(invocation.action.toolCallId)) await held;
        return { allowed: true, revision: policy() };
      },
    },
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
      // The removed approved-scope derivation used to be the host callback a
      // test could use to re-enter and invalidate the call. Keep the option
      // working as such a hook until every caller migrates to a surviving one.
      ...(options.approvedScope === undefined
        ? {}
        : {
            oneCallDefault: (invocation: unknown) => {
              options.approvedScope?.(invocation);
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
    const seed = captureToolInvocationSeed({
      event: { type: "tool_call", toolName, toolCallId, input },
      registeredTools: registeredTools(),
      cwd: layout.workspace,
      requester: { sessionId, agentName: null },
      environment: options.environment ?? {},
    });
    if (!seed.ok) throw new Error(`seed failed: ${seed.reason}`);
    const finalized = finalizeToolInvocation(seed.seed, {
      requestId: `request-${toolCallId}`,
      executionBinding: {
        status: "bound",
        owner: OWNER,
        toolName,
        revision: seed.seed.tool.revision,
        bindingId: BINDING_ID,
      },
    });
    if (!finalized.ok) throw new Error(`finalize failed: ${finalized.reason}`);
    if (!bindings.authorize(finalized.invocation, policy())) {
      throw new Error("the binding store rejected the approval");
    }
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
    const pending = pendingCall(toolName, toolCallId, input, sessionId);
    releaseHeld();
    return pending;
  }

  return {
    layout,
    adapter,
    controller,
    records,
    nativePidFile,
    verificationEntered,
    releaseVerification: () => releaseHeld(),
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
