/**
 * MCP target generation.
 *
 * Candidate lists preserve insertion order, ignore empty values and dedupe.
 * Order only decides which name is reported as matched; rule priority always
 * comes from rule order, never from candidate order.
 */
import type { ToolInfo } from "@earendil-works/pi-coding-agent";

export const MCP_CALL_CANDIDATE = "mcp:call";

const discoveryParameters = {
  server: "string",
  connect: "string",
  describe: "string",
  search: "string",
  searchMode: "string",
  offset: "number",
  limit: "number",
  regex: "boolean",
  includeSchemas: "boolean",
} as const;

export function isMcpDiscoveryCall(toolName: string, input: unknown): boolean {
  if (toolName !== "mcp" || typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const args = input as Record<string, unknown>;
  const entries = Object.entries(args);
  if (entries.length === 0) return true;
  const operations = [args.connect, args.describe, args.search].filter((value) => value !== undefined);
  if (operations.length > 1 || (operations.length === 0 && args.server === undefined)) return false;

  // Extra parameters can select other adapter actions, including tool execution.
  return entries.every(([key, value]) => {
    if (!Object.hasOwn(discoveryParameters, key)) return false;
    const type = discoveryParameters[key as keyof typeof discoveryParameters];
    if (key === "searchMode") return value === "lexical" || value === "semantic";
    if (type === "string") return nonEmptyString(value) !== undefined;
    if (type === "number") {
      return typeof value === "number" && Number.isSafeInteger(value) && value >= (key === "limit" ? 1 : 0);
    }
    return typeof value === type;
  });
}

export function isMcpAdapterTool(tool: ToolInfo | undefined): boolean {
  if (tool?.sourceInfo?.origin !== "package") return false;
  const { source } = tool.sourceInfo;
  return /^npm:pi-mcp-adapter(?:@.+)?$/.test(source) ||
    /^git:(?:https:\/\/)?github\.com\/nicobailon\/pi-mcp-adapter(?:\.git)?(?:@.+)?$/.test(source);
}

export interface McpProxyArguments {
  readonly tool?: unknown;
  readonly server?: unknown;
}

export interface QualifiedToolName {
  readonly server: string;
  readonly tool: string;
  readonly raw: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Split a qualified `server:tool` name at the first colon; later colons stay in the tool. */
export function parseQualifiedToolName(raw: string): QualifiedToolName | undefined {
  const index = raw.indexOf(":");
  if (index === -1) return undefined;
  const server = raw.slice(0, index).trim();
  const tool = raw.slice(index + 1).trim();
  if (server.length === 0 || tool.length === 0) return undefined;
  return { server, tool, raw };
}

function pushUnique(list: string[], value: string | undefined): void {
  if (value !== undefined && value.length > 0 && !list.includes(value)) list.push(value);
}

function normalizedConfigServers(configServers: readonly string[]): string[] {
  const seen: string[] = [];
  for (const name of configServers) {
    const trimmed = name.trim();
    if (trimmed.length > 0 && !seen.includes(trimmed)) seen.push(trimmed);
  }
  return seen;
}

/**
 * Tool-call candidates: server/tool combinations, server, tool, the raw
 * reference, then the call category candidate.
 */
export function toolCallCandidates(
  tool: string,
  explicitServer: string | undefined,
  configServers: readonly string[],
): string[] {
  const candidates: string[] = [];
  const qualified = parseQualifiedToolName(tool);
  const servers = normalizedConfigServers(configServers);

  let server = explicitServer ?? qualified?.server;
  const bareTool = qualified?.tool ?? tool;

  if (server !== undefined && server.length > 0) {
    if (bareTool.startsWith(`${server}_`)) {
      pushUnique(candidates, bareTool);
    } else {
      pushUnique(candidates, `${server}_${bareTool}`);
      pushUnique(candidates, `${server}:${bareTool}`);
    }
    pushUnique(candidates, server);
    pushUnique(candidates, bareTool);
    pushUnique(candidates, tool);
  } else {
    // No explicit server: try the longest configured `<server>_` prefix.
    let prefixMatch: string | undefined;
    for (const config of servers) {
      if (bareTool.startsWith(`${config}_`) && (prefixMatch === undefined || config.length > prefixMatch.length)) {
        prefixMatch = config;
      }
    }
    if (prefixMatch !== undefined) {
      pushUnique(candidates, bareTool);
      pushUnique(candidates, prefixMatch);
    } else {
      // Or a `_<server>` suffix against configured names.
      let suffixMatch: string | undefined;
      for (const config of servers) {
        if (bareTool.endsWith(`_${config}`) && (suffixMatch === undefined || config.length > suffixMatch.length)) {
          suffixMatch = config;
        }
      }
      if (suffixMatch !== undefined) {
        pushUnique(candidates, `${suffixMatch}_${bareTool}`);
        pushUnique(candidates, `${suffixMatch}:${bareTool}`);
        pushUnique(candidates, suffixMatch);
      }
      pushUnique(candidates, bareTool);
      pushUnique(candidates, tool);
    }
  }

  pushUnique(candidates, MCP_CALL_CANDIDATE);
  return candidates;
}

/** Candidates for a tool called through the MCP proxy. */
export function generateMcpProxyCandidates(
  args: McpProxyArguments,
  configServers: readonly string[],
): string[] {
  const server = nonEmptyString(args.server);
  const tool = nonEmptyString(args.tool);
  return tool === undefined ? [] : toolCallCandidates(tool, server, configServers);
}

/** Sanitize a name for config matching: non-ASCII-alphanumeric/underscore become `_`. */
export function sanitizeMcpName(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * Candidates for a Pi MCP tool name (`mcp__<server>__<tool>`). The server
 * is the longest sanitized match among configured servers, else the part
 * before the first double underscore.
 */
export function generatePiMcpCandidates(
  fullName: string,
  serverPart: string,
  toolPart: string,
  configServers: readonly string[],
): string[] {
  const servers = normalizedConfigServers(configServers);
  const sanitizedServer = sanitizeMcpName(serverPart);

  let chosen: string | undefined;
  for (const config of servers) {
    if (sanitizeMcpName(config) === sanitizedServer) {
      chosen = config;
      break;
    }
  }
  chosen ??= serverPart;

  const spellings: string[] = [];
  pushUnique(spellings, chosen);
  pushUnique(spellings, sanitizeMcpName(chosen));

  const candidates: string[] = [];
  for (const spelling of spellings) {
    pushUnique(candidates, `${spelling}_${toolPart}`);
    pushUnique(candidates, `${spelling}:${toolPart}`);
    pushUnique(candidates, spelling);
  }
  pushUnique(candidates, toolPart);
  pushUnique(candidates, fullName);
  pushUnique(candidates, MCP_CALL_CANDIDATE);
  return candidates;
}
