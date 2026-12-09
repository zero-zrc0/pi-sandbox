import { readFile } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { parse } from "acorn";
import type { EffectiveNode } from "#approve-chain/contracts";
import type { NodeBinding } from "#approve-chain/step/run-step-chain";
import { APPROVAL_NODE_BRAND, ApprovalNode, isApprovalNode } from "#approve-chain/nodes/approval-node";
import type { ApprovalNodeConfigView, ApprovalNodeContext, ApprovalPermissionQuery } from "../../../sdk";
import { freezeJson, type JsonObject } from "../../../json";

export type NodeLoadWarningCode =
  | "module-load-failed"
  | "module-shape"
  | "node-factory-failed"
  | "node-id-mismatch"
  | "node-shape"
  | "invalid-options"
  | "duplicate-node-id"
  | "module-dispose-failed";

export interface NodeLoadWarning {
  readonly code: NodeLoadWarningCode;
  readonly id: string;
  readonly path?: string;
  readonly message: string;
}

export class ApprovalNodeLoadError extends Error {
  constructor(readonly warning: NodeLoadWarning) {
    super(warning.message);
    this.name = "ApprovalNodeLoadError";
  }
}

export interface LoadedApprovalNode {
  readonly id: string;
  readonly source: "global" | "project";
  readonly priority: number;
  readonly path: string;
  readonly resolvedPath: string;
  readonly options: JsonObject;
  readonly node: ApprovalNode;
}

export interface LoadApprovalNodesInput {
  readonly effectiveNodes: readonly EffectiveNode[];
  readonly nodeConfig: ApprovalNodeConfigView;
  readonly configDigest: string;
  readonly globalConfigDir: string;
  readonly projectConfigDir: string;
  readonly projectTrusted: boolean;
  readonly permissions?: ApprovalPermissionQuery;
  readonly importModule?: (url: string) => Promise<unknown>;
  readonly warn?: (warning: NodeLoadWarning) => void;
}

export interface LoadApprovalNodesResult {
  readonly nodes: readonly LoadedApprovalNode[];
  readonly bindings: readonly NodeBinding[];
  readonly warnings: readonly NodeLoadWarning[];
  readonly skippedDisabledIds: readonly string[];
  readonly configDigest: string;
}

const UNAVAILABLE_PERMISSION_QUERY: ApprovalPermissionQuery = Object.freeze({
  checkPermission: () => Object.freeze({ state: "ask" as const, origin: "unavailable" }),
  getToolPermission: () => "ask" as const,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function freezeOptions(value: unknown): JsonObject | undefined {
  try {
    const frozen = freezeJson(value ?? {});
    return isRecord(frozen) ? frozen as JsonObject : undefined;
  } catch {
    return undefined;
  }
}

function markStaticImports(code: string): string {
  const pending: unknown[] = [parse(code, { ecmaVersion: "latest", sourceType: "script", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true })];
  const offsets: number[] = [];
  while (pending.length > 0) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      pending.push(...value);
    } else if (isRecord(value)) {
      if (value.type === "AwaitExpression" && isRecord(value.argument) && value.argument.type === "CallExpression" &&
          isRecord(value.argument.callee) && value.argument.callee.name === "jitiImport" &&
          typeof value.argument.callee.start === "number") offsets.push(value.argument.callee.start);
      pending.push(...Object.values(value));
    }
  }
  for (const offset of offsets.sort((a, b) => b - a)) {
    code = `${code.slice(0, offset)}__piApprovalStaticImport${code.slice(offset + "jitiImport".length)}`;
  }
  return code;
}

export async function loadApprovalNodes(input: LoadApprovalNodesInput): Promise<LoadApprovalNodesResult> {
  const nodes: LoadedApprovalNode[] = [];
  const warnings: NodeLoadWarning[] = [];
  const skippedDisabledIds: string[] = [];
  const declaredIds = new Set<string>();
  const importModule = input.importModule ?? (async (url: string): Promise<unknown> => {
    const filename = fileURLToPath(url);
    const source = await readFile(filename, "utf8");
    const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, tryNative: false });
    const transform = jiti.options.transform!;
    const helper = fileURLToPath(new URL("./fresh-import.cjs", import.meta.url));
    jiti.options.transform = (options) => {
      const result = transform(options);
      // Local JavaScript dependencies must use the current publication's module graph.
      const setup = `let __piApprovalStaticImport; ({ require, jitiImport, jitiStaticImport: __piApprovalStaticImport } = require(${JSON.stringify(helper)})(module, require, jitiImport));`;
      const marked = markStaticImports(result.code);
      const shebang = /^#![^\n]*(?:\n|$)/.exec(marked)?.[0] ?? "";
      const code = marked.slice(shebang.length);
      const strict = /^\s*(["'])use strict\1\s*;/.exec(code)?.[0] ?? "";
      return { ...result, code: shebang + strict + setup + code.slice(strict.length) };
    };
    return jiti.evalModule(source, { id: filename, filename, ext: extname(filename), async: true, forceTranspile: true });
  });
  const permissions = input.permissions ?? UNAVAILABLE_PERMISSION_QUERY;
  let loading: { readonly declaration: EffectiveNode; readonly resolvedPath?: string } | undefined;
  const fail = (node: EffectiveNode, code: NodeLoadWarningCode, path: string | undefined, detail: string): never => {
    const warning: NodeLoadWarning = Object.freeze({
      code,
      id: node.id,
      ...(node.path === undefined ? {} : { path: node.path }),
      message: `${code}: node '${node.id}' failed (${detail})${path === undefined ? "" : ` [${path}]`}`,
    });
    warnings.push(warning);
    try { input.warn?.(warning); } catch { /* Reporting must not hide the load error. */ }
    throw new ApprovalNodeLoadError(warning);
  };

  try {
    for (const declaration of input.effectiveNodes) {
      if (declaration.position !== "user") continue;
      if (!declaration.enabled) {
        skippedDisabledIds.push(declaration.id);
        continue;
      }
      if (declaration.source !== "global" && declaration.source !== "project") {
        fail(declaration, "node-shape", declaration.path, "a user node must have a configuration source");
      }
      if (declaration.source === "project" && !input.projectTrusted) continue;
      loading = { declaration };
      if (declaredIds.has(declaration.id)) fail(declaration, "duplicate-node-id", declaration.path, "duplicate node id");
      declaredIds.add(declaration.id);
      if (typeof declaration.path !== "string" || declaration.path.length === 0) {
        fail(declaration, "node-shape", undefined, "a user node must declare a path");
      }
      const path = declaration.path!;
      const baseDir = declaration.source === "global" ? input.globalConfigDir : input.projectConfigDir;
      const resolvedPath = isAbsolute(path) ? path : resolve(baseDir, path);
      loading = { declaration, resolvedPath };
      const url = pathToFileURL(resolvedPath);
      let namespace: unknown;
      try {
        namespace = await importModule(url.href);
      } catch (error) {
        fail(declaration, "module-load-failed", resolvedPath, error instanceof Error ? error.message : String(error));
      }
      const constructor = isRecord(namespace) ? namespace.default : undefined;
      if (typeof constructor !== "function" || constructor === ApprovalNode ||
          constructor.prototype?.[APPROVAL_NODE_BRAND] !== 1) {
        fail(declaration, "module-shape", resolvedPath, "default export must extend ApprovalNode");
      }
      const options = freezeOptions(declaration.options);
      if (options === undefined) fail(declaration, "invalid-options", resolvedPath, "node options are not a JSON object");
      const context: ApprovalNodeContext = Object.freeze({
        id: declaration.id, options: options!, config: input.nodeConfig, permissions,
      });
      let candidate: unknown;
      try {
        candidate = new (constructor as new (context: ApprovalNodeContext) => unknown)(context);
      } catch (error) {
        fail(declaration, "node-factory-failed", resolvedPath, error instanceof Error ? error.message : String(error));
      }
      let instance: ApprovalNode;
      try {
        if (!isApprovalNode(candidate) || typeof candidate.evaluate !== "function") {
          fail(declaration, "node-shape", resolvedPath, "constructor did not produce an ApprovalNode");
        }
        instance = candidate as ApprovalNode;
        if (instance.id !== declaration.id) {
          fail(declaration, "node-id-mismatch", resolvedPath, `the node reports id '${String(instance.id)}'`);
        }
      } catch (error) {
        try {
          if (isRecord(candidate) && typeof candidate.dispose === "function") await candidate.dispose();
        } catch { /* Preserve the validation failure. */ }
        throw error;
      }
      nodes.push(Object.freeze({
        id: declaration.id, source: declaration.source === "project" ? "project" : "global", priority: declaration.priority ?? 0,
        path, resolvedPath, options: options!, node: instance,
      }));
    }
  } catch (error) {
    for (const loaded of nodes) {
      try { await loaded.node.dispose?.(); } catch { /* Preserve the original load error. */ }
    }
    if (!(error instanceof ApprovalNodeLoadError) && loading !== undefined) {
      fail(loading.declaration, "node-shape", loading.resolvedPath, error instanceof Error ? error.message : String(error));
    }
    throw error;
  }

  const bindings = Object.freeze(nodes.map((loaded): NodeBinding => Object.freeze({
    node: loaded.node, position: "user" as const, priority: loaded.priority,
  })));
  return Object.freeze({
    nodes: Object.freeze(nodes), bindings, warnings: Object.freeze(warnings),
    skippedDisabledIds: Object.freeze(skippedDisabledIds), configDigest: input.configDigest,
  });
}
