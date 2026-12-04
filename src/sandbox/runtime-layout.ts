export type RuntimeFileRole =
  | "runtimeManifest"
  | "windowsExecutable"
  | "mxcManifest"
  | "linuxLauncher"
  | "egressBridge"
  | "bubblewrap"
  | "bubblewrapLicense";

export interface RuntimeFileEntry {
  readonly role: RuntimeFileRole;
  readonly path: string;
  readonly sha256: string;
  readonly executable: boolean;
}

interface RuntimeFileLayout {
  readonly path: string;
  readonly executable: boolean;
}

type RuntimeLayoutPlatform = "win32" | "linux";

export const RUNTIME_PLATFORM_LAYOUTS: Readonly<Record<RuntimeLayoutPlatform, {
  readonly backendId: string;
  readonly payload: Readonly<Partial<Record<RuntimeFileRole, RuntimeFileLayout>>>;
}>> = {
  win32: {
    backendId: "windows-mxc",
    payload: {
      windowsExecutable: { path: "pi-sandbox-windows-mxc.exe", executable: true },
      mxcManifest: { path: "mxc-runtime.json", executable: false },
    },
  },
  linux: {
    backendId: "linux-bwrap-landlock-seccomp",
    payload: {
      linuxLauncher: { path: "linux-sandbox", executable: true },
      egressBridge: { path: "linux-egress-bridge", executable: true },
      bubblewrap: { path: "bwrap", executable: true },
      bubblewrapLicense: { path: "bwrap.LICENSE", executable: false },
    },
  },
};

export const RUNTIME_CATALOG_LAYOUTS: Readonly<Record<
  RuntimeLayoutPlatform,
  Readonly<Partial<Record<RuntimeFileRole, RuntimeFileLayout>>>
>> = {
  win32: {
    runtimeManifest: { path: "runtime.json", executable: false },
    ...RUNTIME_PLATFORM_LAYOUTS.win32.payload,
  },
  linux: {
    runtimeManifest: { path: "runtime.json", executable: false },
    ...RUNTIME_PLATFORM_LAYOUTS.linux.payload,
  },
};
