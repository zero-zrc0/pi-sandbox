import { domainToASCII } from "node:url";
import { DEFAULT_NETWORK_PORTS } from "#config/execution-source-schema";
import type {
  ExecutionFilesystemPermissions,
  NetworkScope,
} from "#config/execution-source-schema";

export interface ShellPathVariables {
  readonly workspace: string;
  readonly tempDir: string;
}

interface SplitAbsolutePath {
  readonly kind: "posix" | "drive" | "unc";
  readonly root: readonly string[];
  readonly segments: readonly string[];
}

function splitSeparators(value: string): string[] {
  return value.split(/[\\/]/u);
}

function splitAbsolutePath(value: string, windows: boolean): SplitAbsolutePath | undefined {
  if (!windows) {
    if (!value.startsWith("/")) return undefined;
    return { kind: "posix", root: [], segments: splitSeparators(value.slice(1)) };
  }
  const drive = /^([A-Za-z]):[\\/]/u.exec(value);
  if (drive !== null) {
    return {
      kind: "drive",
      root: [`${drive[1]!.toUpperCase()}:`],
      segments: splitSeparators(value.slice(drive[0].length)),
    };
  }
  const unc = /^[\\/]{2}/u.exec(value);
  if (unc !== null) {
    const parts = splitSeparators(value.slice(2)).filter((part) => part.length > 0);
    if (parts.length < 2) return { kind: "unc", root: [], segments: [] };
    return { kind: "unc", root: [parts[0]!, parts[1]!], segments: parts.slice(2) };
  }
  return undefined;
}

/**
 * Resolve one declared execution grant to a host path.
 *
 * A relative grant is resolved against `baseDir`; a POSIX absolute path, a
 * Windows drive path or a Windows UNC path is taken as-is. Dot segments are
 * folded and `..` stops at the root instead of escaping it. The separator style
 * follows the injected platform, never the host `process.platform`.
 *
 * Returns `undefined` for an empty, whitespace-only or NUL-containing grant.
 */
export function resolveExecutionGrantPath(
  baseDir: string,
  grantPath: string,
  platform: NodeJS.Platform | "posix" | "win32" | string = "posix",
): string | undefined {
  if (grantPath.length === 0 || grantPath.trim().length === 0) return undefined;
  if (grantPath.includes("\u0000")) return undefined;
  const windows = platform === "win32";
  const grantAbsolute = splitAbsolutePath(grantPath, windows);

  let rootKind: "posix" | "drive" | "unc";
  let root: readonly string[];
  let segments: readonly string[];
  if (grantAbsolute !== undefined) {
    rootKind = grantAbsolute.kind;
    root = grantAbsolute.root;
    segments = grantAbsolute.segments;
  } else {
    const baseAbsolute = splitAbsolutePath(baseDir, windows);
    if (baseAbsolute === undefined) {
      rootKind = windows ? "drive" : "posix";
      root = [];
      segments = [...splitSeparators(baseDir).filter((part) => part.length > 0), ...splitSeparators(grantPath)];
    } else {
      rootKind = baseAbsolute.kind;
      root = baseAbsolute.root;
      segments = [...baseAbsolute.segments, ...splitSeparators(grantPath)];
    }
  }

  const rootSegments = root.length;
  const folded: string[] = [...root];
  for (const segment of segments) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (folded.length > rootSegments) folded.pop();
      continue;
    }
    folded.push(segment);
  }
  const rest = folded.slice(rootSegments);
  if (rootKind === "posix") {
    return `/${rest.join("/")}`;
  }
  if (rootKind === "drive") {
    const drive = folded[0] ?? "C:";
    return rest.length === 0 ? `${drive}\\` : `${drive}\\${rest.join("\\")}`;
  }
  const server = folded[0];
  const share = folded[1];
  if (server === undefined || share === undefined) return undefined;
  return rest.length === 0 ? `\\\\${server}\\${share}` : `\\\\${server}\\${share}\\${rest.join("\\")}`;
}

const FORBIDDEN_HOST_CHARACTERS = /[*/:@]/u;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2e) end -= 1;
  return value.slice(0, end);
}

/** Normalize one network host to its ASCII lower-case form. */
export function normalizeExecutionHost(host: string): string | undefined {
  if (typeof host !== "string") return undefined;
  if (/\s/u.test(host) || FORBIDDEN_HOST_CHARACTERS.test(host)) return undefined;
  const trimmed = stripTrailingDots(host);
  if (trimmed.length === 0) return undefined;
  const ascii = stripTrailingDots(domainToASCII(trimmed)).toLowerCase();
  if (ascii.length === 0 || ascii.length > 253) return undefined;
  for (const label of ascii.split(".")) {
    if (label.length === 0 || label.length > 63) return undefined;
    if (!HOST_LABEL.test(label)) return undefined;
  }
  return ascii;
}

export function normalizeNetworkScope(scope: NetworkScope): NetworkScope | undefined {
  if (scope.mode !== "allowlist") return { mode: scope.mode };
  const allow: { host: string; port?: number | "any" }[] = [];
  for (const destination of scope.allow) {
    const host = normalizeExecutionHost(destination.host);
    if (host === undefined) return undefined;
    if (destination.port === undefined) {
      for (const port of DEFAULT_NETWORK_PORTS) allow.push({ host, port });
    } else {
      allow.push({ host, port: destination.port });
    }
  }
  return { mode: "allowlist", allow };
}

function normalizeFilesystemGrants(
  grants: readonly { readonly path: string; readonly granularity: "file" | "directory" }[],
  baseDir: string,
  platform: string,
): { path: string; granularity: "file" | "directory" }[] | undefined {
  const normalized: { path: string; granularity: "file" | "directory" }[] = [];
  for (const grant of grants) {
    const path = resolveExecutionGrantPath(baseDir, grant.path, platform);
    if (path === undefined) return undefined;
    normalized.push({ path, granularity: grant.granularity });
  }
  return normalized;
}

export function normalizeDenyPaths(
  paths: readonly string[] | undefined,
  baseDir: string,
  platform: string,
): string[] | undefined {
  return paths?.map(path => path.startsWith("~") ? path : resolveExecutionGrantPath(baseDir, path, platform) ?? path);
}

export function normalizeExecutionFilesystem(
  permissions: ExecutionFilesystemPermissions,
  baseDir: string,
  platform: string,
  variables: ShellPathVariables | undefined,
): ExecutionFilesystemPermissions | undefined {
  const expand = (grant: ExecutionFilesystemPermissions["read"][number]) => {
    let unresolved = false;
    const path = grant.path.replace(/\$\{([^}]+)\}/gu, (placeholder, name: string) => {
      const value = name === "workspace" ? variables?.workspace
        : name === "tempDir" ? variables?.tempDir
          : undefined;
      if (value === undefined || value.trim().length === 0) {
        unresolved = true;
        return placeholder;
      }
      return value;
    });
    if (unresolved || path.includes("${")) return undefined;
    return { path, granularity: grant.granularity };
  };
  const expandGrants = (grants: ExecutionFilesystemPermissions["read"]) => {
    const expanded = grants.map(expand);
    return expanded.some((grant) => grant === undefined)
      ? undefined
      : expanded.filter((grant): grant is NonNullable<typeof grant> => grant !== undefined);
  };
  const readGrants = expandGrants(permissions.read);
  const writeGrants = expandGrants(permissions.write);
  if (readGrants === undefined || writeGrants === undefined) return undefined;
  const read = normalizeFilesystemGrants(readGrants, baseDir, platform);
  const write = normalizeFilesystemGrants(writeGrants, baseDir, platform);
  if (read === undefined || write === undefined) return undefined;
  return { read, write };
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

function pathsEqual(left: string, right: string, windows: boolean): boolean {
  return windows ? asciiLower(left) === asciiLower(right) : left === right;
}

function isPathAtOrInside(child: string, parent: string, windows: boolean): boolean {
  if (pathsEqual(child, parent, windows)) return true;
  const separator = windows ? "\\" : "/";
  const prefix = parent.endsWith(separator) ? parent : `${parent}${separator}`;
  return windows
    ? asciiLower(child).startsWith(asciiLower(prefix))
    : child.startsWith(prefix);
}

export function isFilesystemSubset(
  project: ExecutionFilesystemPermissions,
  ceiling: ExecutionFilesystemPermissions,
  platform: string,
): boolean {
  const windows = platform === "win32";
  for (const direction of ["read", "write"] as const) {
    for (const grant of project[direction]) {
      const covered = ceiling[direction].some((limit) =>
        limit.granularity === "directory"
          ? isPathAtOrInside(grant.path, limit.path, windows)
          : grant.granularity === "file" && pathsEqual(grant.path, limit.path, windows));
      if (!covered) return false;
    }
  }
  return true;
}

export function isNetworkSubset(project: NetworkScope, ceiling: NetworkScope): boolean {
  if (project.mode === "none") return true;
  if (ceiling.mode === "all") return true;
  if (ceiling.mode === "none") return false;
  if (project.mode !== "allowlist") return false;
  return project.allow.every((destination) =>
    ceiling.allow.some((limit) =>
      limit.host === destination.host
      && (limit.port === "any" || limit.port === destination.port)));
}
