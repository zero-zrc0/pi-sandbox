import path from "node:path";
import { defineConfig } from "vitest/config";

const nativeTestFiles = [
  "test/sandbox/native/**/*.test.ts",
  "test/integration/permission-session.test.ts",
];

export default defineConfig({
  resolve: {
    alias: {
      "#approve-chain": path.resolve(import.meta.dirname, "src/approve-chain"),
      "#sandbox": path.resolve(import.meta.dirname, "src/sandbox"),
      "#config": path.resolve(import.meta.dirname, "src/config"),
      "#approve-chain-test": path.resolve(import.meta.dirname, "test/approve-chain"),
      "#permissions": path.resolve(import.meta.dirname, "src/service.ts"),
    },
  },
  test: {
    maxWorkers: 4,
    projects: [
      {
        extends: true,
        test: {
          name: "native",
          include: nativeTestFiles,
          fileParallelism: false,
          testTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: nativeTestFiles,
        },
      },
    ],
  },
});
