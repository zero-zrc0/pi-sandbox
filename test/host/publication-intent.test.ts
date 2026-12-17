import { expect, it } from "vitest";
import type { PolicyLoaderView } from "#config/policy-loader";
import { createPolicyIntentRevision } from "../../src/host/session/publication";

it("tracks effective policy revisions independently for each session", () => {
  const revision = createPolicyIntentRevision();
  const firstSession = {};
  const secondSession = {};
  const view: PolicyLoaderView = {
    scopes: { global: {}, project: {} }, mcpServerNames: ["first"],
    stamp: "initial file metadata", paths: { globalConfigFile: "/config" }, messages: [],
  };
  expect(revision(firstSession, view)).toBe(1);
  expect(revision(firstSession, { ...view, stamp: "changed metadata", scopes: { project: {}, global: {} } })).toBe(1);
  expect(revision(secondSession, view)).toBe(1);
  const changed = { ...view, scopes: { ...view.scopes, project: { invalid: true } } };
  expect(revision(firstSession, changed)).toBe(2);
  expect(revision(firstSession, view)).toBe(3);
  expect(revision(secondSession, view)).toBe(1);
  expect(revision(firstSession, { ...view, mcpServerNames: ["second"] })).toBe(4);
});
