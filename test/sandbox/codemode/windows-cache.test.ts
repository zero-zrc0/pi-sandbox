import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { prepareQuickJsCache } from "#sandbox/codemode/windows-runtime";

it("reuses QuickJS files only for the same version, WASM and worker content", () => {
  const root = mkdtempSync(join(tmpdir(), "quickjs-cache-"));
  try {
    const wasm = Buffer.from("wasm-one");
    const first = prepareQuickJsCache(root, "1.0.0", wasm, "worker-one");
    expect(prepareQuickJsCache(root, "1.0.0", Buffer.from(wasm), "worker-one")).toBe(first);
    const otherWorker = prepareQuickJsCache(root, "1.0.0", wasm, "worker-two");
    const otherWasm = prepareQuickJsCache(root, "1.0.0", Buffer.from("wasm-two"), "worker-one");
    const otherVersion = prepareQuickJsCache(root, "1.0.1", wasm, "worker-one");
    expect(new Set([first, otherWorker, otherWasm, otherVersion]).size).toBe(4);
    writeFileSync(join(dirname(first), "worker.js"), "changed");
    const replacement = prepareQuickJsCache(root, "1.0.0", wasm, "worker-one");
    expect(replacement).not.toBe(first);
    expect(readFileSync(replacement)).toEqual(wasm);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
