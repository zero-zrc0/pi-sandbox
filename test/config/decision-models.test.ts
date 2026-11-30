import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readDecisionModels, saveDecisionModel } from "#config/decision-models";
import { createTestLayout, removeTestLayout } from "../sandbox/fixtures/harness";

it("keeps multiple models and retains a credential when updating a model", t => {
  const layout = createTestLayout("decision-model-store");
  t.onTestFinished(() => removeTestLayout(layout));
  const file = join(layout.agent, "decision-models.json");
  expect(saveDecisionModel(file, { provider: "a", model: "one", url: "https://a.example", apiKey: "key" })).toEqual({ ok: true });
  expect(saveDecisionModel(file, { provider: "b", model: "two", url: "https://b.example" })).toEqual({ ok: true });
  expect(saveDecisionModel(file, { provider: "a", model: "one", url: "https://new.example" })).toEqual({ ok: true });
  expect(readDecisionModels(file)).toEqual({ ok: true, models: [
    { provider: "a", model: "one", url: "https://new.example", apiKey: "key" },
    { provider: "b", model: "two", url: "https://b.example" },
  ] });
});

it("does not overwrite an invalid models file", t => {
  const layout = createTestLayout("decision-model-invalid-store");
  t.onTestFinished(() => removeTestLayout(layout));
  const file = join(layout.agent, "decision-models.json");
  writeFileSync(file, "{invalid");
  expect(saveDecisionModel(file, { provider: "a", model: "one", url: "https://a.example" }).ok).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("{invalid");
});
