import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isPathWithin } from "../../filesystem/path";
import type { RuntimeCatalog, RuntimeFileRole, RuntimeResourceEntry } from "./runtime-catalog";
import { parseRuntimeManifest, type RuntimeManifest } from "./runtime-manifest";
import { prepareWindowsRuntimeExecutable } from "./runtime-windows-integrity";
import type { RuntimeCandidate } from "./runtime-selection";

const MANAGED_MARKER = ".runtime-install.json";

function pathExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export interface InstalledRuntimeCandidate extends RuntimeCandidate {
  readonly directory: string;
  readonly storageRoot: string;
  readonly source: "manual" | "managed";
  readonly manifest: RuntimeManifest;
  readonly catalogEntry?: RuntimeResourceEntry;
}

export interface ResolvedRuntimeFiles {
  readonly directory: string;
  readonly storageRoot: string;
  readonly manifest: RuntimeManifest;
  readonly source: "manual" | "managed";
  readonly files: Readonly<Partial<Record<RuntimeFileRole, string>>>;
  readonly linuxProbe?: {
    readonly bubblewrap: LinuxBubblewrapSelection;
    readonly capabilities: import("../../execution/types").BackendCapabilities;
  };
}

export type LinuxBubblewrapSelection = { readonly kind: "system"; readonly path: string } | { readonly kind: "bundled" };

export interface InstalledRuntimeScan {
  readonly candidates: readonly InstalledRuntimeCandidate[];
  readonly problems: readonly { readonly directory: string; readonly reason: string }[];
}

function canonicalDirectory(root: string, path: string, label: string): string {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error(`${label} must be a real directory`);
  const actual = realpathSync(path);
  if (!isPathWithin(root, actual)) throw new Error(`${label} resolves outside the trusted runtime root`);
  return actual;
}

function candidateFor(
  pluginRoot: string,
  directory: string,
  catalog: RuntimeCatalog,
  platform: "linux" | "win32",
  arch: "x64" | "arm64",
): InstalledRuntimeCandidate {
  const root = realpathSync(pluginRoot);
  const runtimeRoot = canonicalDirectory(root, join(root, "runtimes"), "runtime root");
  const runtimeDirectory = canonicalDirectory(runtimeRoot, directory, "runtime directory");
  const normalize = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  const directoryName = basename(runtimeDirectory);
  const legacyName = `${platform}-${arch}`;
  if (normalize(dirname(runtimeDirectory)) !== normalize(runtimeRoot) ||
      (directoryName !== legacyName && !directoryName.startsWith(`${legacyName}-`))) {
    throw new Error("runtime directory does not match the fixed platform layout");
  }
  const manifestPath = join(runtimeDirectory, "runtime.json");
  const manifestStat = lstatSync(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.nlink > 1) {
    throw new Error("runtime manifest must be a regular file inside the runtime directory");
  }
  const manifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, "utf8")) as unknown);
  if (manifest.platform !== platform || manifest.arch !== arch ||
      (directoryName !== legacyName && directoryName !== `${legacyName}-${manifest.version}`)) {
    throw new Error("runtime manifest does not match its fixed directory");
  }
  let catalogEntry: RuntimeResourceEntry | undefined;
  let source: "manual" | "managed" = "manual";
  const markerPath = join(runtimeDirectory, MANAGED_MARKER);
  if (pathExists(markerPath)) {
    const markerStat = lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.nlink > 1) {
      throw new Error("managed runtime marker is not a regular file");
    }
    let marker: Record<string, unknown>;
    try { marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>; }
    catch { throw new Error("managed runtime marker is invalid"); }
    const markerKeys = ["schemaVersion", "platform", "arch", "version"];
    if (Object.keys(marker).some(key => !markerKeys.includes(key) && key !== "archiveSha256") || markerKeys.some(key => !(key in marker)) ||
        marker.schemaVersion !== 1 || marker.platform !== platform || marker.arch !== arch || marker.version !== manifest.version) {
      throw new Error("managed runtime marker does not match its runtime directory");
    }
    catalogEntry = catalog.runtimes.find(entry =>
      entry.platform === platform && entry.arch === arch && entry.version === manifest.version,
    );
    if (!catalogEntry) throw new Error("managed runtime is not present in the current trusted catalog");
    source = "managed";
  } else {
    catalogEntry = catalog.runtimes.find(entry => {
      if (entry.platform !== platform || entry.arch !== arch || entry.version !== manifest.version ||
          entry.protocolVersion !== manifest.protocolVersion || entry.backendId !== manifest.backendId ||
          entry.minPluginVersion !== manifest.minPluginVersion ||
          entry.maxPluginVersionExclusive !== manifest.maxPluginVersionExclusive || !entry.stable ||
          manifest.stable !== entry.stable) return false;
      const catalogFiles = new Map(entry.files.filter(file => file.role !== "runtimeManifest").map(file => [file.role, file]));
      return catalogFiles.size === manifest.files.length && manifest.files.every(file => {
        const expected = catalogFiles.get(file.role);
        return expected?.path === file.path && expected.executable === file.executable;
      });
    });
  }
  if (catalogEntry) {
    if (catalogEntry.protocolVersion !== manifest.protocolVersion || catalogEntry.backendId !== manifest.backendId ||
        catalogEntry.minPluginVersion !== manifest.minPluginVersion ||
        catalogEntry.maxPluginVersionExclusive !== manifest.maxPluginVersionExclusive ||
        catalogEntry.stable !== manifest.stable || !catalogEntry.stable) {
      throw new Error("runtime manifest metadata differs from its trusted resource entry");
    }
    const catalogFiles = new Map(catalogEntry.files.filter(file => file.role !== "runtimeManifest").map(file => [file.role, file]));
    if (catalogFiles.size !== manifest.files.length || manifest.files.some(file => {
      const expected = catalogFiles.get(file.role);
      return !expected || expected.path !== file.path || expected.executable !== file.executable;
    })) throw new Error("runtime manifest file list differs from its trusted resource entry");
  }
  return {
    version: manifest.version,
    stable: manifest.stable,
    platform: manifest.platform,
    arch: manifest.arch,
    protocolVersion: manifest.protocolVersion,
    minPluginVersion: manifest.minPluginVersion,
    maxPluginVersionExclusive: manifest.maxPluginVersionExclusive,
    directory: runtimeDirectory,
    storageRoot: root,
    source,
    manifest,
    ...(catalogEntry === undefined ? {} : { catalogEntry }),
  };
}

export function scanInstalledRuntimes(input: {
  readonly pluginRoot: string;
  readonly platform: "linux" | "win32";
  readonly arch: "x64" | "arm64";
  readonly catalog: RuntimeCatalog;
}): InstalledRuntimeScan {
  const root = realpathSync(input.pluginRoot);
  const runtimeRootPath = join(root, "runtimes");
  if (!pathExists(runtimeRootPath)) return { candidates: [], problems: [] };
  const runtimeRoot = canonicalDirectory(root, runtimeRootPath, "runtime root");
  const legacyName = `${input.platform}-${input.arch}`;
  const directoryNames = readdirSync(runtimeRoot)
    .filter(name => name === legacyName || name.startsWith(`${legacyName}-`));
  const candidates: InstalledRuntimeCandidate[] = [];
  const problems: { directory: string; reason: string }[] = [];
  for (const name of directoryNames) {
    const directory = join(runtimeRoot, name);
    try {
      candidates.push(candidateFor(root, directory, input.catalog, input.platform, input.arch));
    } catch (error) {
      problems.push({ directory, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { candidates, problems };
}

export function verifyMxcManifest(path: string): void {
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; }
  catch { throw new Error("Windows MXC manifest is invalid"); }
  if (manifest.schemaVersion !== 1 || manifest.backend !== "windows-mxc" || manifest.version !== "1.0.0" ||
      manifest.sdkRevision !== "b21120168d70befe12356411423266bfef168446") {
    throw new Error("Windows MXC manifest is incompatible");
  }
}

export async function validateInstalledRuntime(candidate: InstalledRuntimeCandidate): Promise<ResolvedRuntimeFiles> {
  const root = realpathSync(candidate.storageRoot);
  const directory = canonicalDirectory(root, candidate.directory, "runtime directory");
  const manifestPath = join(directory, "runtime.json");
  const manifestStat = lstatSync(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.nlink > 1) {
    throw new Error("runtime manifest is not a regular file");
  }
  const currentManifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, "utf8")) as unknown);
  if (JSON.stringify(currentManifest) !== JSON.stringify(candidate.manifest)) {
    throw new Error("runtime manifest changed after version selection");
  }
  if (candidate.source === "managed") {
    const markerPath = join(directory, MANAGED_MARKER);
    const markerStat = lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.nlink > 1) {
      throw new Error("managed runtime marker is not a regular file");
    }
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    if (marker.schemaVersion !== 1 || marker.platform !== candidate.platform || marker.arch !== candidate.arch ||
        marker.version !== candidate.version) {
      throw new Error("managed runtime marker changed after version selection");
    }
  }
  const resolved: Partial<Record<RuntimeFileRole, string>> = { runtimeManifest: manifestPath };
  for (const entry of candidate.manifest.files) {
    const path = join(directory, entry.path);
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink > 1 || metadata.size < 1) {
      throw new Error(`runtime file ${entry.path} must be a regular file`);
    }
    const actual = realpathSync(path);
    if (!isPathWithin(directory, actual)) throw new Error(`runtime file ${entry.path} resolves outside its directory`);
    if (entry.executable && candidate.platform === "linux" && (metadata.mode & 0o111) === 0) {
      throw new Error(`runtime file ${entry.path} is not executable`);
    }
    resolved[entry.role] = actual;
  }
  if (candidate.platform === "win32") {
    const manifest = resolved.mxcManifest;
    if (!resolved.windowsExecutable || !manifest) throw new Error("Windows runtime files are incomplete");
    verifyMxcManifest(manifest);
    prepareWindowsRuntimeExecutable(resolved.windowsExecutable!);
  }
  return {
    directory,
    storageRoot: root,
    manifest: currentManifest,
    source: candidate.source,
    files: Object.freeze(resolved),
  };
}
