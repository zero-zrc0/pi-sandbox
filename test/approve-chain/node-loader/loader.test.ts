import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadApprovalNodes } from "#approve-chain/services/node-loader/loader";
import type { EffectiveNode, EffectiveNodeConfiguration } from "#approve-chain/contracts";
import { ApprovalNode, type ApprovalNodeContext, type ApprovalPermissionQuery } from "../../../src/sdk";

function effectiveNode(overrides: Partial<EffectiveNode> = {}): EffectiveNode {
  return {
    id: "user/check",
    source: "global",
    position: "user",
    enabled: true,
    path: "nodes/check.js",
    priority: 4,
    options: { safe: true },
    ...overrides,
  };
}

const nodeConfig: EffectiveNodeConfiguration = {
  nodes: [],
  warnings: [],
  digest: "config-digest",
};

describe("loadApprovalNodes", () => {
  it("loads a corrected module after a failed publication", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-reload-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    writeFileSync(modulePath, "export default {};\n");
    await expect(loadApprovalNodes(input)).rejects.toThrow("user/check");
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } }\n`);
    const loaded = await loadApprovalNodes(input);
    expect(loaded.nodes[0]?.node.id).toBe("user/check");
  });

  it("loads an external TypeScript node", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-ts-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.ts");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; export default class extends ApprovalNode { evaluate(): { decisions: [] } { return { decisions: [] }; } }\n`);
    const loaded = await loadApprovalNodes({ effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false });
    expect(loaded.nodes[0]?.node.id).toBe("user/check");
  });

  it("keeps nested mjs imports and cycles within each publication", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-graph-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const dependencyPath = join(directory, "dependency.mjs");
    const tracePath = join(directory, "trace.txt");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    const rootTracePath = join(directory, "root-trace.txt");
    writeFileSync(modulePath, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(rootTracePath)}, 'root\\n'); export const marker = 'root'; export { default } from './implementation.mjs';\n`);
    writeFileSync(join(directory, "nested.mjs"), `import { value } from ${JSON.stringify(pathToFileURL(dependencyPath).href)}; export const nested = value;\n`);
    writeFileSync(join(directory, "implementation.mjs"), [
      `import { ApprovalNode } from ${JSON.stringify(sdkUrl)};`,
      "import { value } from './dependency.mjs';",
      "import { nested } from './nested.mjs';",
      "import * as root from './node.mjs';",
      "export default class extends ApprovalNode {",
      "  constructor(context) { super(context); this.value = [value, nested, root.marker].join(':'); }",
      "  evaluate() { return { decisions: [] }; }",
      "  async readDependency() { return (await import('./dependency.mjs')).value; }",
      "}",
    ].join("\n"));
    const writeDependency = (value: string) => writeFileSync(dependencyPath,
      `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(tracePath)}, ${JSON.stringify(`${value}\n`)}); await Promise.resolve(); export const value = ${JSON.stringify(value)};\n`);
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    writeDependency("first");
    const first = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { value: string; readDependency(): Promise<string> };
    writeDependency("second");
    const second = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { value: string; readDependency(): Promise<string> };
    expect(first.value).toBe("first:first:root");
    expect(second.value).toBe("second:second:root");
    expect(await first.readDependency()).toBe("first");
    expect(await second.readDependency()).toBe("second");
    expect(readFileSync(tracePath, "utf8")).toBe("first\nsecond\n");
    expect(readFileSync(rootTracePath, "utf8")).toBe("root\nroot\n");
  });

  it.for(["cjs", "js"] as const)("reloads a corrected CommonJS %s dependency re-exported by an ESM node", async (extension, t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-cjs-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const dependencyPath = join(directory, `dependency.${extension}`);
    const sharedPath = join(directory, "shared.cjs");
    const sdkPath = fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url));
    const jitiPath = createRequire(import.meta.url).resolve("jiti");
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "commonjs" }));
    writeFileSync(modulePath, `export { default } from './dependency.${extension}';\n`);
    writeFileSync(dependencyPath, "module.exports = {};\n");
    await expect(loadApprovalNodes(input)).rejects.toThrow("user/check");
    writeFileSync(sharedPath, "module.exports = 'first';\n");
    writeFileSync(dependencyPath, `const value = require('./shared.cjs'); const { createJiti } = require(${JSON.stringify(jitiPath)}); const { ApprovalNode } = createJiti(__filename)(${JSON.stringify(sdkPath)}); module.exports = class extends ApprovalNode { constructor(context) { super(context); this.value = value; } evaluate() { return { decisions: [] }; } };\n`);
    const first = (await loadApprovalNodes(input)).nodes[0]?.node as ApprovalNode & { value: string };
    expect(first.id).toBe("user/check");
    writeFileSync(sharedPath, "module.exports = 'second';\n");
    const second = (await loadApprovalNodes(input)).nodes[0]?.node as ApprovalNode & { value: string };
    expect(first.value).toBe("first");
    expect(second.value).toBe("second");
  });

  it("shares one CJS instance between concurrent import and require", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-concurrent-cjs-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const dependencyPath = join(directory, "dependency.cjs");
    const tracePath = join(directory, "trace.txt");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; export default class extends ApprovalNode {
      evaluate() { return { decisions: [] }; }
      async read() { const pending = import('./dependency.cjs'); await Promise.resolve(); try { const sync = require('./dependency.cjs');
        const imported = await pending; return { same: sync === imported, value: sync.value }; }
        catch (error) { await pending.catch(() => {}); throw error; } }
    }`);
    writeFileSync(dependencyPath, `require('node:fs').appendFileSync(${JSON.stringify(tracePath)}, 'loaded\\n'); module.exports = { value: 7 };`);
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    const node = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { read(): Promise<{ same: boolean; value: number }> };
    const value = await node.read();
    expect(readFileSync(tracePath, "utf8")).toBe("loaded\n");
    expect(value).toEqual({ same: true, value: 7 });
  });

  it("reloads relative dependencies when the configured node is installed in node_modules", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-package-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const packageDir = join(directory, "node_modules", "local-node");
    mkdirSync(packageDir, { recursive: true });
    const modulePath = join(packageDir, "node.mjs");
    const dependencyPath = join(packageDir, "dependency.mjs");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; import { value } from './dependency.mjs';
      export default class extends ApprovalNode { constructor(context) { super(context); this.value = value; } evaluate() { return { decisions: [] }; } }`);
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    writeFileSync(dependencyPath, "export const value = 'first';");
    const first = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { value: string };
    writeFileSync(dependencyPath, "export const value = 'second';");
    const second = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { value: string };
    expect([first.value, second.value]).toEqual(["first", "second"]);
  });

  it("loads mutually dependent modules imported concurrently", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-parallel-cycle-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)};
      const [a, b] = await Promise.all([import('./a.mjs'), import('./b.mjs')]);
      export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } values() { return [a.read(), b.read()]; } }`);
    writeFileSync(join(directory, "a.mjs"), "import * as b from './b.mjs'; export const name = 'a'; export function read() { return name + b.name; }");
    writeFileSync(join(directory, "b.mjs"), "import * as a from './a.mjs'; export const name = 'b'; export function read() { return name + a.name; }");
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const loaded = await Promise.race([loadApprovalNodes(input), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("module graph timed out")), 2000);
      })]);
      const node = loaded.nodes[0]!.node as ApprovalNode & { values(): string[] };
      expect(node.values()).toEqual(["ab", "ba"]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });

  it("waits for a shared asynchronous dependency without treating a diamond as a cycle", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-diamond-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const tracePath = join(directory, "trace.txt");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)};
      const [a, b] = await Promise.all([import('./a.mjs'), import('./b.mjs')]);
      export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } values() { return [a.value, b.value]; } }`);
    for (const name of ["a", "b"]) writeFileSync(join(directory, `${name}.mjs`),
      "import { value as shared } from './shared.mjs'; export const value = shared;");
    writeFileSync(join(directory, "shared.mjs"), `import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(tracePath)}, 'loaded\\n'); await new Promise(resolve => setTimeout(resolve, 20)); export const value = 'ready';`);
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    const node = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { values(): string[] };
    expect(node.values()).toEqual(["ready", "ready"]);
    expect(readFileSync(tracePath, "utf8")).toBe("loaded\n");
  });

  it("does not treat a floating dynamic import as a static dependency cycle", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-floating-import-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; import { pending } from './a.mjs';
      const b = await pending; export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } value() { return b.seen; } }`);
    writeFileSync(join(directory, "a.mjs"), "export const pending = import('./b.mjs'); await new Promise(resolve => setTimeout(resolve, 20)); export const value = 'ready';");
    writeFileSync(join(directory, "b.mjs"), "import { value } from './a.mjs'; export const seen = value;");
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    const node = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { value(): string };
    expect(node.value()).toBe("ready");
  });

  it("waits for a shared TypeScript dependency with top-level await", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-ts-diamond-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)};
      const [a, b] = await Promise.all([import('./a.mjs'), import('./b.mjs')]);
      export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } values() { return [a.value, b.value]; } }`);
    for (const name of ["a", "b"]) writeFileSync(join(directory, `${name}.mjs`),
      "import { value as shared } from './shared.ts'; export const value = shared;");
    writeFileSync(join(directory, "shared.ts"), "await new Promise(resolve => setTimeout(resolve, 20)); export const value: string = 'ready';");
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    const node = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { values(): string[] };
    expect(node.values()).toEqual(["ready", "ready"]);
  });

  it("supports reentrant require of a CommonJS .js dependency", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-js-cycle-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(join(directory, "package.json"), '{"type":"commonjs"}');
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)}; const impl = require('./impl.cjs');
      export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } read() { return impl.read(); } }`);
    writeFileSync(join(directory, "impl.cjs"), "exports.lookup = () => require('./dep.js'); exports.read = async () => (await import('./dep.js')).same;");
    writeFileSync(join(directory, "dep.js"), "const impl = require('./impl.cjs'); exports.same = impl.lookup() === exports;");
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    const node = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { read(): Promise<boolean> };
    expect(await node.read()).toBe(true);
  });

  it("imports a UTF-8 BOM JSON dependency for each publication", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "pi-approval-node-json-bom-"));
    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const modulePath = join(directory, "node.mjs");
    const policyPath = join(directory, "policy.json");
    const sdkUrl = pathToFileURL(fileURLToPath(new URL("../../../src/sdk/index.ts", import.meta.url))).href;
    writeFileSync(modulePath, `import { ApprovalNode } from ${JSON.stringify(sdkUrl)};
      export default class extends ApprovalNode { evaluate() { return { decisions: [] }; } async read() { return (await import('./policy.json')).value; } }`);
    const input = { effectiveNodes: [effectiveNode({ path: modulePath })], nodeConfig, configDigest: "digest",
      globalConfigDir: directory, projectConfigDir: directory, projectTrusted: false };
    writeFileSync(policyPath, '\uFEFF{"value":"first"}');
    const first = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { read(): Promise<string> };
    expect(await first.read()).toBe("first");
    writeFileSync(policyPath, '\uFEFF{"value":"second"}');
    const second = (await loadApprovalNodes(input)).nodes[0]!.node as ApprovalNode & { read(): Promise<string> };
    expect(await second.read()).toBe("second");
    expect(await first.read()).toBe("first");
  });

  it("constructs a default-exported approval node with its configured context", async () => {
    let received: ApprovalNodeContext | undefined;
    class ExampleNode extends ApprovalNode {
      constructor(context: ApprovalNodeContext) {
        super(context);
        received = context;
      }
      evaluate() { return { decisions: [] }; }
    }
    const permissions: ApprovalPermissionQuery = {
      checkPermission: () => ({ state: "deny", origin: "test" }),
      getToolPermission: () => "deny",
    };
    const loaded = await loadApprovalNodes({
      effectiveNodes: [effectiveNode()], nodeConfig, configDigest: "config-digest",
      globalConfigDir: tmpdir(), projectConfigDir: tmpdir(), projectTrusted: false,
      permissions, importModule: async () => ({ default: ExampleNode }),
    });
    expect(loaded.bindings[0]?.node).toBeInstanceOf(ExampleNode);
    expect(received).toMatchObject({ id: "user/check", options: { safe: true }, config: nodeConfig, permissions });
  });

  it("disposes a constructed node whose instance does not satisfy the contract", async () => {
    let disposed = false;
    class InvalidNode extends ApprovalNode {
      constructor(context: ApprovalNodeContext) {
        super(context);
        Object.defineProperty(this, "evaluate", { value: undefined });
      }
      evaluate() { return { decisions: [] }; }
      dispose() { disposed = true; }
    }
    await expect(loadApprovalNodes({
      effectiveNodes: [effectiveNode()], nodeConfig, configDigest: "digest",
      globalConfigDir: tmpdir(), projectConfigDir: tmpdir(), projectTrusted: false,
      importModule: async () => ({ default: InvalidNode }),
    })).rejects.toThrow(/user\/check.*check\.js/);
    expect(disposed).toBe(true);
  });

  it("accepts the same versioned brand from a second SDK copy", async () => {
    class OtherSdkNode {
      readonly id: string;
      constructor(context: ApprovalNodeContext) { this.id = context.id; }
      evaluate() { return { decisions: [] }; }
    }
    Object.defineProperty(OtherSdkNode.prototype, Symbol.for("@sirzero/pi-sandbox/approval-node/v1"), { value: 1 });
    const loaded = await loadApprovalNodes({
      effectiveNodes: [effectiveNode()], nodeConfig, configDigest: "config-digest",
      globalConfigDir: tmpdir(), projectConfigDir: tmpdir(), projectTrusted: false,
      importModule: async () => ({ default: OtherSdkNode }),
    });
    expect(loaded.bindings[0]?.node).toBeInstanceOf(OtherSdkNode);
  });

  it("rejects a legacy module and disposes earlier candidate instances", async () => {
    let disposed = 0;
    class ValidNode extends ApprovalNode {
      evaluate() { return { decisions: [] }; }
      dispose() { disposed += 1; }
    }
    await expect(loadApprovalNodes({
      effectiveNodes: [effectiveNode(), effectiveNode({ id: "user/bad", path: "nodes/bad.js" })],
      nodeConfig, configDigest: "config-digest", globalConfigDir: tmpdir(), projectConfigDir: tmpdir(), projectTrusted: false,
      importModule: async (url) => fileURLToPath(url).endsWith("bad.js")
        ? { apiVersion: "1", createNode: () => ({}) }
        : { default: ValidNode },
    })).rejects.toThrow(/user\/bad.*bad\.js/);
    expect(disposed).toBe(1);
  });

  it("reports constructor failures with the configured node and file", async () => {
    class BrokenNode extends ApprovalNode {
      constructor(context: ApprovalNodeContext) { super(context); throw new Error("constructor failed"); }
      evaluate() { return { decisions: [] }; }
    }
    await expect(loadApprovalNodes({
      effectiveNodes: [effectiveNode()], nodeConfig, configDigest: "config-digest",
      globalConfigDir: tmpdir(), projectConfigDir: tmpdir(), projectTrusted: false,
      importModule: async () => ({ default: BrokenNode }),
    })).rejects.toThrow(/user\/check.*constructor failed.*check\.js/);
  });

  it("disposes an instance whose declared identity does not match", async () => {
    let disposed = false;
    class WrongIdentity extends ApprovalNode {
      constructor() { super({ id: "other" }); }
      evaluate() { return { decisions: [] }; }
      dispose() { disposed = true; }
    }
    await expect(loadApprovalNodes({
      effectiveNodes: [effectiveNode()], nodeConfig, configDigest: "config-digest",
      globalConfigDir: tmpdir(), projectConfigDir: tmpdir(), projectTrusted: false,
      importModule: async () => ({ default: WrongIdentity }),
    })).rejects.toThrow(/user\/check.*other.*check\.js/);
    expect(disposed).toBe(true);
  });

  it("loads only trusted enabled declarations and publishes frozen bindings", async () => {
    const globalConfigDir = join(tmpdir(), "pi-sandbox-global");
    const projectConfigDir = join(tmpdir(), "pi-sandbox-project");
    const calls: string[] = [];
    const permissions: ApprovalPermissionQuery = {
      checkPermission: () => ({ state: "deny", origin: "test" }),
      getToolPermission: () => "deny",
    };
    const loaded = await loadApprovalNodes({
      effectiveNodes: [
        effectiveNode({ id: "project/untrusted", source: "project" }),
        effectiveNode({ id: "global/disabled", enabled: false }),
        effectiveNode({ id: "user/check", priority: -2 }),
      ],
      nodeConfig,
      configDigest: "config-digest",
      globalConfigDir,
      projectConfigDir,
      projectTrusted: false,
      permissions,
      importModule: async (url) => {
        calls.push(url);
        return { default: class extends ApprovalNode {
          evaluate() { return { decisions: [] }; }
        } };
      },
    });

    expect(calls).toHaveLength(1);
    expect(fileURLToPath(calls[0]!)).toBe(join(globalConfigDir, "nodes/check.js"));
    expect(loaded.nodes.map(({ id }) => id)).toEqual(["user/check"]);
    expect(loaded.skippedDisabledIds).toEqual(["global/disabled"]);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.bindings).toHaveLength(1);
    expect(loaded.bindings[0]).toMatchObject({ position: "user", priority: -2 });
    expect(Object.isFrozen(loaded.bindings)).toBe(true);
    expect(loaded.bindings[0]!.node.evaluate).toBeTypeOf("function");
  });
});
