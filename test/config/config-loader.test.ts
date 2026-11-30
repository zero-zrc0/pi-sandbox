import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  configMessageKey,
  createConfigFileReader,
  createConfigFileStat,
  extractRuntimeFields,
  foldCommandEffects,
  formatConfigMessage,
  mergeRuntimeConfigs,
  messagesFromIssues,
  normalizeFlatPermissionValue,
  stripJsonComments,
  type ConfigMessage,
} from "#config/config-loader";
import type { ConfigIssue } from "#config/config-schema";
import type { ApprovalChainConfig, RuntimeConfig } from "#config/schema";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pi-config-loader-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

function message(overrides: Partial<ConfigMessage> = {}): ConfigMessage {
  return { code: "invalid", path: "", message: "broken", ...overrides };
}

/* ------------------------------------------------------------------ */
/* JSONC stripping                                                     */
/* ------------------------------------------------------------------ */

describe("stripJsonComments", () => {
  it("keeps documents without comments unchanged", () => {
    expect(stripJsonComments('{"a":1}')).toBe('{"a":1}');
    expect(stripJsonComments("")).toBe("");
  });

  it("removes a line comment but keeps the newline", () => {
    expect(stripJsonComments('// leading\n{"a":1}')).toBe('\n{"a":1}');
    expect(stripJsonComments('{"a":1} // trailing\ntrue')).toBe('{"a":1} \ntrue');
  });

  it("removes a line comment at end of input without a newline", () => {
    expect(stripJsonComments('{"a":1} // end')).toBe('{"a":1} ');
  });

  it("keeps a lone slash that does not start a comment", () => {
    expect(stripJsonComments('{"path":"/usr/bin"} /')).toBe('{"path":"/usr/bin"} /');
  });

  it("removes a block comment, including its markers and content", () => {
    expect(stripJsonComments('/* a "quoted" // nested\n */{"a":1}')).toBe('{"a":1}');
  });

  it("removes an unclosed block comment to the end of the input", () => {
    expect(stripJsonComments('{"a":1} /* never closed')).toBe('{"a":1} ');
    expect(stripJsonComments("/*")).toBe("");
  });

  it("removes adjacent comments", () => {
    expect(stripJsonComments('{/*x*/"a"/*y*/:/*z*/1}')).toBe('{"a":1}');
  });

  it("preserves comment markers inside double-quoted strings", () => {
    expect(stripJsonComments('{"url":"https://example.com/a/*b*/"}')).toBe(
      '{"url":"https://example.com/a/*b*/"}',
    );
    expect(stripJsonComments('{"text":"// not a comment"}')).toBe('{"text":"// not a comment"}');
  });

  it("preserves comment markers inside single-quoted strings", () => {
    expect(stripJsonComments("{'text':'// keep', 'x':'/* keep */'} // drop")).toBe(
      "{'text':'// keep', 'x':'/* keep */'} ",
    );
  });

  it("keeps an escaped quote inside a string from ending the string", () => {
    expect(stripJsonComments('{"s":"a\\"b"} // drop')).toBe('{"s":"a\\"b"} ');
    expect(stripJsonComments('{"s":"a\\"//b"} // drop')).toBe('{"s":"a\\"//b"} ');
  });

  it("keeps an escaped backslash from escaping the closing quote", () => {
    expect(stripJsonComments('{"s":"a\\\\"} // drop')).toBe('{"s":"a\\\\"} ');
  });

  it("keeps an unclosed string intact so the JSON parse can fail later", () => {
    expect(stripJsonComments('{"a":"// not a comment')).toBe('{"a":"// not a comment');
  });

  it("keeps carriage returns that end a line comment", () => {
    expect(stripJsonComments("// c\r\n{}")).toBe("\r\n{}");
  });
});

/* ------------------------------------------------------------------ */
/* File access ports                                                   */
/* ------------------------------------------------------------------ */

describe("createConfigFileReader", () => {
  it("reports a missing file", () => {
    const directory = temporaryDirectory();
    expect(createConfigFileReader()(join(directory, "absent.json"))).toEqual({ state: "missing" });
  });

  it("reads an existing file as text", () => {
    const directory = temporaryDirectory();
    const file = join(directory, "config.json");
    writeFileSync(file, '{"a":1}', "utf8");
    expect(createConfigFileReader()(file)).toEqual({ state: "text", text: '{"a":1}' });
  });

  it("reports a directory that cannot be read as text", () => {
    const directory = temporaryDirectory();
    const nested = join(directory, "nested");
    mkdirSync(nested);
    const content = createConfigFileReader()(nested);
    expect(content.state).toBe("unreadable");
  });
});

describe("createConfigFileStat", () => {
  it("returns undefined for a missing file", () => {
    const directory = temporaryDirectory();
    expect(createConfigFileStat()(join(directory, "absent.json"))).toBeUndefined();
  });

  it("returns a positive mtime for an existing file and follows changes", () => {
    const directory = temporaryDirectory();
    const file = join(directory, "config.json");
    writeFileSync(file, "{}", "utf8");
    const stat = createConfigFileStat();
    const first = stat(file);
    expect(typeof first).toBe("number");
    expect(first!).toBeGreaterThan(0);
    writeFileSync(file, '{"a":1}', "utf8");
    expect(stat(file)).toEqual(expect.any(Number));
  });
});

/* ------------------------------------------------------------------ */
/* Display messages                                                    */
/* ------------------------------------------------------------------ */

describe("ConfigMessage helpers", () => {
  it("builds a stable key from every field", () => {
    const base = message({ code: "invalid", file: "/a.json", path: "mode", message: "bad" });
    expect(configMessageKey(base)).toBe(configMessageKey({ ...base }));
    expect(configMessageKey(base)).not.toBe(configMessageKey({ ...base, code: "unknown-key" }));
    expect(configMessageKey(base)).not.toBe(configMessageKey({ ...base, file: "/b.json" }));
    expect(configMessageKey(base)).not.toBe(configMessageKey({ ...base, path: "approver" }));
    expect(configMessageKey(base)).not.toBe(configMessageKey({ ...base, message: "other" }));
  });

  it("renders the file, field path and sentence", () => {
    expect(formatConfigMessage({
      code: "invalid",
      file: "/a.json",
      path: "mode",
      message: "expected one of the permissions modes",
    })).toBe("/a.json: mode: expected one of the permissions modes");
  });

  it("renders a whole-document problem without a field path", () => {
    expect(formatConfigMessage({ code: "parse-failed", file: "/a.json", path: "", message: "bad JSON" }))
      .toBe("/a.json: bad JSON");
  });

  it("renders a problem without a file", () => {
    expect(formatConfigMessage({ code: "invalid-scope", path: "permission", message: "ignored" }))
      .toBe("permission: ignored");
    expect(formatConfigMessage({ code: "invalid-scope", path: "", message: "ignored" }))
      .toBe("ignored");
  });

  it("maps schema issues to messages keeping their paths and codes", () => {
    const issues: readonly ConfigIssue[] = [
      { path: "mode", code: "invalid", message: "bad mode" },
      { path: "extra", code: "unknown-key", message: "unexpected field: extra" },
    ];
    expect(messagesFromIssues("/a.json", issues)).toEqual([
      { code: "invalid", file: "/a.json", path: "mode", message: "bad mode" },
      { code: "unknown-key", file: "/a.json", path: "extra", message: "unexpected field: extra" },
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* Agent permission values                                            */
/* ------------------------------------------------------------------ */

describe("normalizeFlatPermissionValue", () => {
  it("rejects values that are not plain objects", () => {
    for (const value of [undefined, null, 42, "allow", true, ["allow"]]) {
      expect(normalizeFlatPermissionValue(value)).toBeUndefined();
    }
  });

  it("returns undefined for an empty map or only invalid surfaces", () => {
    expect(normalizeFlatPermissionValue({})).toBeUndefined();
    expect(normalizeFlatPermissionValue({ bash: "execute" })).toBeUndefined();
    expect(normalizeFlatPermissionValue({ bash: [] })).toBeUndefined();
    expect(normalizeFlatPermissionValue({ bash: { ls: "execute" } })).toBeUndefined();
  });

  it("keeps catch-all action strings and deny pattern objects", () => {
    expect(normalizeFlatPermissionValue({ bash: "allow" })).toEqual({ bash: "allow" });
    expect(normalizeFlatPermissionValue({ bash: { rm: { action: "deny", reason: "no" } } })).toEqual({
      bash: { rm: { action: "deny", reason: "no" } },
    });
  });

  it("keeps only valid pattern entries and drops empty surfaces", () => {
    expect(normalizeFlatPermissionValue({
      path: { ls: "allow", cat: "execute", rm: { action: "deny", reason: "never" } },
      mcp: { tool: 5 },
    })).toEqual({
      path: {
        ls: "allow",
        rm: { action: "deny", reason: "never" },
      },
    });
  });

  it("drops deny objects with extra keys or an over-long reason", () => {
    expect(normalizeFlatPermissionValue({ bash: { rm: { action: "deny", reason: "x", extra: true } } }))
      .toBeUndefined();
    expect(normalizeFlatPermissionValue({ bash: { rm: { action: "deny", reason: "x".repeat(501) } } }))
      .toBeUndefined();
  });

  it("drops empty surface names and empty pattern names", () => {
    expect(normalizeFlatPermissionValue({ "": "allow", bash: { "": "allow", ls: "ask" } })).toEqual({
      bash: { ls: "ask" },
    });
  });

  it("keeps unknown surface names, because agent permissions are open", () => {
    expect(normalizeFlatPermissionValue({ path_reqd: "deny" })).toEqual({ path_reqd: "deny" });
  });
});

/* ------------------------------------------------------------------ */
/* Unified merging                                                     */
/* ------------------------------------------------------------------ */

describe("mergeRuntimeConfigs", () => {
  it("returns an empty object for two empty layers", () => {
    expect(mergeRuntimeConfigs({}, {})).toEqual({});
  });

  it("replaces scalars, arrays and notifications rather than merging them", () => {
    const base: RuntimeConfig = {
      debugLog: true,
      promptTimeoutMs: 100,
      piInfrastructureReadPaths: ["/a", "/b"],
      promptNotifications: ["bell"],
    };
    const override: RuntimeConfig = {
      debugLog: false,
      promptTimeoutMs: 200,
      piInfrastructureReadPaths: ["/c"],
      promptNotifications: ["osc9", "osc777"],
    };
    expect(mergeRuntimeConfigs(base, override)).toEqual(override);
  });

  it("treats a defined falsy or empty override as a replacement", () => {
    expect(mergeRuntimeConfigs({ debugLog: true }, { debugLog: false })).toEqual({ debugLog: false });
    expect(mergeRuntimeConfigs({ promptMaxRows: 3 }, { promptMaxRows: 0 })).toEqual({ promptMaxRows: 0 });
    expect(mergeRuntimeConfigs({ piInfrastructureReadPaths: ["/a"] }, { piInfrastructureReadPaths: [] }))
      .toEqual({ piInfrastructureReadPaths: [] });
  });

  it("does not introduce keys the override left undefined", () => {
    expect(mergeRuntimeConfigs({ debugLog: true }, {})).toEqual({ debugLog: true });
    expect(mergeRuntimeConfigs({}, { debugLog: true })).toEqual({ debugLog: true });
  });

  it("replaces the whole dialog key map", () => {
    expect(mergeRuntimeConfigs(
      { permissionDialogKeys: { approve: "a", deny: "n" } },
      { permissionDialogKeys: { deny: "q" } },
    )).toEqual({ permissionDialogKeys: { deny: "q" } });
  });

  it("merges shell tools by tool name", () => {
    expect(mergeRuntimeConfigs(
      { shellTools: { shell: { commandArgument: "command" }, other: { commandArgument: "cmd" } } },
      { shellTools: { shell: { commandArgument: "input", workdirArgument: "cwd" } } },
    )).toEqual({
      shellTools: {
        shell: { commandArgument: "input", workdirArgument: "cwd" },
        other: { commandArgument: "cmd" },
      },
    });
  });

  it("merges permission surfaces pattern by pattern when both are maps", () => {
    expect(mergeRuntimeConfigs(
      { permission: { bash: { ls: "allow" }, mcp: "ask" } },
      { permission: { bash: { rm: "deny" } } },
    )).toEqual({ permission: { bash: { ls: "allow", rm: "deny" }, mcp: "ask" } });
  });

  it("replaces a whole surface when either side is not a pattern map", () => {
    expect(mergeRuntimeConfigs(
      { permission: { bash: { ls: "allow" } } },
      { permission: { bash: "deny" } },
    )).toEqual({ permission: { bash: "deny" } });
    expect(mergeRuntimeConfigs(
      { permission: { bash: "deny" } },
      { permission: { bash: { ls: "ask" } } },
    )).toEqual({ permission: { bash: { ls: "ask" } } });
  });

  it("appends new permission surfaces after existing ones", () => {
    const merged = mergeRuntimeConfigs(
      { permission: { bash: { ls: "allow" }, mcp: "deny" } },
      { permission: { tool: "ask", bash: { rm: "ask" } } },
    );
    expect(Object.keys(merged.permission!)).toEqual(["bash", "mcp", "tool"]);
    expect(Object.keys((merged.permission as Record<string, Record<string, unknown>>).bash!))
      .toEqual(["ls", "rm"]);
  });

  it("excludes command effects and the schema marker from the merged output", () => {
    const base: RuntimeConfig = {
      $schema: "./schema.json",
      commandEffects: { grep: { effects: "read" } },
      debugLog: true,
    };
    const override: RuntimeConfig = { commandEffects: { sed: { effects: "write" } } };
    expect(mergeRuntimeConfigs(base, override)).toEqual({ debugLog: true });
  });

  it("does not mutate its inputs", () => {
    const base: RuntimeConfig = { permission: { bash: { ls: "allow" } }, debugLog: true };
    const override: RuntimeConfig = { permission: { bash: { rm: "deny" } } };
    const merged = mergeRuntimeConfigs(base, override);
    expect(base).toEqual({ permission: { bash: { ls: "allow" } }, debugLog: true });
    expect(override).toEqual({ permission: { bash: { rm: "deny" } } });
    expect(merged).not.toBe(base);
    expect(merged.permission).not.toBe(base.permission);
  });
});

describe("extractRuntimeFields", () => {
  it("keeps only the runtime fields of a formal configuration", () => {
    const config: ApprovalChainConfig = {
      mode: "read-only",
      debugLog: true,
      permission: { bash: "deny" },
      permissionDialogKeys: { approve: "a" },
      toolBindings: [],
      toolRules: [],
      approver: { timeoutMs: 15000, decisionContextAcquisition: "llm" },
      learning: { enabled: false },
      execution: {},
      experimental: { sandboxEnabled: false },
      approval: { nodes: {} },
      commandEffects: { grep: { effects: "read" } },
    };
    expect(extractRuntimeFields(config)).toEqual({
      debugLog: true,
      permission: { bash: "deny" },
      permissionDialogKeys: { approve: "a" },
    });
  });

  it("returns an empty object when no runtime field is set", () => {
    expect(extractRuntimeFields({
      mode: "default",
      toolBindings: [],
      toolRules: [],
      approver: { timeoutMs: 15000, decisionContextAcquisition: "llm" },
      learning: { enabled: false },
      execution: {},
      experimental: { sandboxEnabled: false },
      approval: { nodes: {} },
    })).toEqual({});
  });
});

/* ------------------------------------------------------------------ */
/* Command effect folding                                              */
/* ------------------------------------------------------------------ */

describe("foldCommandEffects", () => {
  it("returns a frozen empty map for no layers", () => {
    const folded = foldCommandEffects([]);
    expect(folded).toEqual({});
    expect(Object.isFrozen(folded)).toBe(true);
  });

  it("folds low to high, replacing same-name declarations in place", () => {
    const folded = foldCommandEffects([
      {
        scope: "global",
        declarations: {
          grep: { effects: "read" },
          sudo: { effects: "write" },
        },
      },
      {
        scope: "project",
        declarations: {
          sudo: { effects: "read" },
          awk: { effects: ["read"] },
        },
      },
    ]);
    expect(Object.keys(folded)).toEqual(["grep", "sudo", "awk"]);
    expect(folded.grep).toEqual({ declaration: { effects: "read" }, scope: "global" });
    expect(folded.sudo).toEqual({ declaration: { effects: "read" }, scope: "project" });
    expect(folded.awk).toEqual({ declaration: { effects: ["read"] }, scope: "project" });
  });
});
