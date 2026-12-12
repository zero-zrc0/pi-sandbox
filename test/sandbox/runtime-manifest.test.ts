import { describe, expect, it } from "vitest";
import { parseRuntimeManifest } from "#sandbox/services/runtime/runtime-manifest";


function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    version: "9.1.0",
    stable: true,
    platform: "linux",
    arch: "arm64",
    protocolVersion: 3,
    minPluginVersion: "1.0.0",
    maxPluginVersionExclusive: "2.0.0",
    backendId: "linux-bwrap-landlock-seccomp",
    components: {
      bubblewrapVersion: "0.13.2",
      bubblewrapSourceCommit: "d".repeat(40),
    },
    files: [
      { role: "linuxLauncher", path: "linux-sandbox", executable: true },
      { role: "egressBridge", path: "linux-egress-bridge", executable: true },
      { role: "bubblewrap", path: "bwrap", executable: true },
      { role: "bubblewrapLicense", path: "bwrap.LICENSE", executable: false },
    ],
    ...overrides,
  };
}

function windowsManualManifest(files: readonly unknown[] = [
  { role: "windowsExecutable", path: "pi-sandbox-windows-mxc.exe", executable: true },
  { role: "mxcManifest", path: "mxc-runtime.json", executable: false },
]) {
  return manifest({
    platform: "win32",
    arch: "x64",
    backendId: "windows-mxc",
    components: undefined,
    files,
  });
}

describe("parseRuntimeManifest", () => {
  it("accepts old release manifests without using their obsolete file metadata", () => {
    const legacy = windowsManualManifest([
      { role: "windowsExecutable", path: "pi-sandbox-windows-mxc.exe", executable: true, sha256: "old" },
      { role: "mxcManifest", path: "mxc-runtime.json", executable: false, sha256: "old" },
    ]);
    expect(parseRuntimeManifest(legacy).files).toEqual(parseRuntimeManifest(windowsManualManifest()).files);
  });
  it("accepts a user-trusted manual runtime absent from the automatic release catalog", () => {
    expect(parseRuntimeManifest(manifest())).toMatchObject({
      version: "9.1.0",
      platform: "linux",
      arch: "arm64",
      protocolVersion: 3,
    });
  });

  it("accepts the Windows manual manifest without a catalog-only runtime file", () => {
    const parsed = parseRuntimeManifest(windowsManualManifest());

    expect(parsed.files).toEqual([
      { role: "windowsExecutable", path: "pi-sandbox-windows-mxc.exe", executable: true },
      { role: "mxcManifest", path: "mxc-runtime.json", executable: false },
    ]);
    expect(parsed.components).toBeUndefined();
  });

  it("rejects a Darwin platform before inspecting the manifest files", () => {
    const unsupported = manifest({ platform: "darwin", files: "invalid" });

    expect(() => parseRuntimeManifest(unsupported)).toThrow("runtime platform is unsupported");
  });

  it("rejects missing files, path traversal, and a mismatched backend", () => {
    const invalid = [
      manifest({ files: [] }),
      manifest({ files: [
        { role: "linuxLauncher", path: "../linux-sandbox", executable: true },
        { role: "egressBridge", path: "linux-egress-bridge", executable: true },
        { role: "bubblewrap", path: "bwrap", executable: true },
      ] }),
      manifest({ backendId: "windows-mxc" }),
    ];

    for (const item of invalid) expect(() => parseRuntimeManifest(item)).toThrow();
  });

  it("rejects a fixed-layout mismatch in a Windows manual manifest", () => {
    const invalid = windowsManualManifest([
      { role: "windowsExecutable", path: "../pi-sandbox-windows-mxc.exe", executable: true },
      { role: "mxcManifest", path: "mxc-runtime.json", executable: false },
    ]);

    expect(() => parseRuntimeManifest(invalid))
      .toThrow("runtime file 0 does not match the fixed win32 layout");
  });
});
