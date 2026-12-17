import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dialogs } from "./parallel-text.mjs";
import { runScenario } from "./runtime-acceptance.mjs";

test("production session memory and classifier generate the final rubric and paired questions", async () => {
  const final = JSON.parse(readFileSync(new URL("final-zh.json", import.meta.url), "utf8"));
  const record = await runScenario(dialogs(0)[0], "zh");
  assert.equal(record.request.state.rubric, final.rubric);
  assert.deepEqual(Object.keys(record.request.questions), ["v_c0", "r_c0", "v_c1", "r_c1"]);
  assert.equal(record.request.state.pendingCalls.length, 2);
  assert.equal(record.request.state.messages.some(entry => entry.id?.startsWith("call:pending-")), false);
  assert.deepEqual(record.outcomes.map(outcome => outcome.verdict), ["approve", "approve"]);
});
