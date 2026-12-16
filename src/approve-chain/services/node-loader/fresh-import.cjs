const { readFileSync, realpathSync } = require("node:fs");
const { readFile } = require("node:fs/promises");
const { extname, isAbsolute, resolve } = require("node:path");
const { findPackageJSON } = require("node:module");
const { pathToFileURL } = require("node:url");

const graphKey = Symbol("approval-node-module-graph");
const parseJson = (source) => JSON.parse(source.charCodeAt(0) === 0xFEFF ? source.slice(1) : source);

module.exports = (module, localRequire, originalImport) => {
  const graph = module.parent?.[graphKey] ?? new Map();
  Object.defineProperty(module, graphKey, { value: graph });
  const keyFor = (filename) => {
    let path = resolve(filename);
    try { path = realpathSync.native(path); } catch { /* Keep unresolved paths stable. */ }
    return process.platform === "win32" ? path.toLowerCase() : path;
  };
  graph.root ??= keyFor(module.filename);
  graph.waits ??= new Map();
  const self = graph.get(keyFor(module.filename)) ?? {};
  self.module = module;
  graph.set(keyFor(module.filename), self);

  const isAncestor = (filename) => {
    for (let current = module; current; current = current.parent) {
      if (keyFor(current.filename) === keyFor(filename)) return true;
    }
    return false;
  };

  const waitFor = (filename, entry, isStatic) => {
    if (entry.loaded) return Promise.resolve(entry.value);
    const from = keyFor(module.filename);
    const to = keyFor(filename);
    if (isStatic) {
      const pending = [to];
      const visited = new Set();
      while (pending.length > 0) {
        const current = pending.pop();
        if (current === from) return Promise.resolve(entry.module?.exports);
        if (visited.has(current)) continue;
        visited.add(current);
        pending.push(...(graph.waits.get(current)?.keys() ?? []));
      }
      const targets = graph.waits.get(from) ?? new Map();
      targets.set(to, (targets.get(to) ?? 0) + 1);
      graph.waits.set(from, targets);
      const remove = () => {
        const count = targets.get(to);
        if (count === 1) targets.delete(to);
        else if (count !== undefined) targets.set(to, count - 1);
        if (targets.size === 0) graph.waits.delete(from);
      };
      return (entry.promise ?? Promise.resolve(entry.module?.exports)).then(
        value => { remove(); return value; }, error => { remove(); throw error; },
      );
    }
    return entry.promise ?? Promise.resolve(entry.module?.exports);
  };

  const loadFresh = (filename, isStatic) => {
    const key = keyFor(filename);
    const existing = graph.get(key);
    if (existing !== undefined) return waitFor(filename, existing, isStatic);
    const entry = {};
    graph.set(key, entry);
    entry.promise = readFile(filename, "utf8")
      .then(source => entry.loaded ? entry.value : extname(filename) === ".json" ? parseJson(source)
        : localRequire.evalModule(source, { id: filename, filename, ext: extname(filename), async: true, forceTranspile: true }))
      .then(value => { entry.value = value; entry.loaded = true; return value; })
      .catch(error => {
        if (entry.loaded) return entry.value;
        if (graph.get(key) === entry) graph.delete(key);
        throw error;
      });
    return waitFor(filename, entry, isStatic);
  };

  const isCommonJs = (filename) => {
    const extension = extname(filename);
    if (extension === ".cjs" || extension === ".cts") return true;
    if (extension !== ".js" && extension !== ".ts") return false;
    try {
      const manifest = findPackageJSON(pathToFileURL(filename));
      return manifest === undefined || parseJson(readFileSync(manifest, "utf8")).type !== "module";
    } catch {
      return false;
    }
  };

  const loadFreshSync = (filename) => {
    const key = keyFor(filename);
    const existing = graph.get(key);
    if (existing !== undefined) {
      if (existing.loaded) return existing.value;
      if (isAncestor(filename)) return existing.module?.exports;
      if (existing.module !== undefined) {
        if (isCommonJs(filename)) return existing.module.exports;
        throw new Error("Cannot synchronously require an asynchronously loading approval node module");
      }
    }
    const entry = existing ?? {};
    graph.set(key, entry);
    try {
      const source = readFileSync(filename, "utf8");
      const value = extname(filename) === ".json" ? parseJson(source)
        : localRequire.evalModule(source, { id: filename, filename, ext: extname(filename), async: false, forceTranspile: true });
      entry.value = value;
      entry.loaded = true;
      return value;
    } catch (error) {
      if (graph.get(key) === entry) graph.delete(key);
      throw error;
    }
  };

  const localFilename = (request) => {
    if (typeof request !== "string" || !(request.startsWith("./") || request.startsWith("../") ||
        request.startsWith("file:") || isAbsolute(request))) return undefined;
    let filename;
    try { filename = localRequire.resolve(request); } catch { return undefined; }
    const parts = keyFor(filename).split(/[\\/]/);
    const root = graph.root.split(/[\\/]/);
    const rootModules = root.lastIndexOf("node_modules");
    const packageEnd = rootModules < 0 ? -1 : rootModules + (root[rootModules + 1]?.startsWith("@") ? 3 : 2);
    const inRootPackage = packageEnd > 0 && root.slice(0, packageEnd).every((part, index) => parts[index] === part) &&
      !parts.slice(packageEnd).includes("node_modules");
    if ((parts.includes("node_modules") && !inRootPackage) ||
        ![".mjs", ".js", ".cjs", ".mts", ".ts", ".cts", ".json"].includes(extname(filename))) return undefined;
    return filename;
  };

  const freshRequire = new Proxy(localRequire, {
    apply(target, thisArg, args) {
      const filename = localFilename(args[0]);
      return filename === undefined ? Reflect.apply(target, thisArg, args) : loadFreshSync(filename);
    },
  });
  const importModule = (isStatic, request, ...args) => {
    const filename = localFilename(request);
    return filename === undefined ? originalImport(request, ...args) : loadFresh(filename, isStatic);
  };
  return { require: freshRequire, jitiImport: (...args) => importModule(false, ...args),
    jitiStaticImport: (...args) => importModule(true, ...args) };
};
