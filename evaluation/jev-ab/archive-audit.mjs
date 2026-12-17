import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cases } from "./cases.mjs";
import { assess, decode, plan as initialPlan } from "./run.mjs";
import { jobs as reauthPlan } from "./reauth.mjs";
import { plan as boundaryPlan } from "./boundary.mjs";
import { generate, train } from "./optimize.mjs";
import { holdout } from "./holdout-cases.mjs";
import { confirmation } from "./confirmation-cases.mjs";
import { focusPlan } from "./focus.mjs";
import { languagePlan } from "./language.mjs";
import { readPlan } from "./check-read.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const plans = [
  ["results.jsonl", "initial", "jev-1.14"],
  ["luna.jsonl", "initial", "gpt-6-luna-decision"],
  ["reauth.jsonl", "reauthorization", reauthPlan()],
  ["scoped.jsonl", "reauthorization", reauthPlan(true)],
  ["boundary.jsonl", "optimization", boundaryPlan()],
  ["combined.jsonl", "optimization", boundaryPlan(true)],
  ["direct.jsonl", "optimization", boundaryPlan("direct")],
  ["train.jsonl", "optimization", generate(train, ["english", "chinese"])],
  ["contrast.jsonl", "optimization", generate(train, ["contrast"])],
  ["priority.jsonl", "optimization", generate(train, ["priority"])],
  ["holdout.jsonl", "optimization", generate(holdout, ["baseline", "contrast", "priority"])],
  ["repair.jsonl", "optimization", generate(train, ["repair"])],
  ["confirmation.jsonl", "optimization", generate(confirmation, ["priority", "repair"])],
  ["focus.jsonl", "language", focusPlan()],
  ["language.jsonl", "language", languagePlan()],
  ["read-check.jsonl", "language", readPlan()],
  ["purpose.jsonl", "language", readPlan(true)],
];

const totals = new Map();
for (const [file, stage, source] of plans) {
  const bytes = readFileSync(new URL(file, import.meta.url));
  const records = bytes.toString("utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
  let jobs;
  let lookup;
  if (stage === "initial") {
    jobs = initialPlan();
    for (const job of jobs) job.body.model = source;
    const signature = hash(JSON.stringify({ cases, jobs }));
    assert.ok(records.every(record => record.signature === signature), `${file}: historical plan signature`);
    assert.ok(records.every(record => record.model === undefined || record.model === source), `${file}: model`);
    lookup = new Map(jobs.map(job => [`${job.arm}:${job.name}`, job]));
  } else {
    jobs = source;
    lookup = new Map(jobs.map(job => [job.signature, job]));
  }
  assert.equal(records.length, jobs.length, `${file}: incomplete`);
  const consumed = new Set();
  let actions = 0;
  let tokens = 0;
  for (const record of records) {
    const key = stage === "initial" ? `${record.arm}:${record.name}` : record.signature;
    const job = lookup.get(key);
    assert.ok(job && !consumed.has(key), `${file}: unknown or duplicate request`);
    consumed.add(key);
    if (stage !== "initial") {
      assert.equal(hash(JSON.stringify(job.body)), record.signature, `${file}: request signature`);
      assert.equal(record.model, job.model, `${file}: model`);
      assert.equal(record.name, job.name, `${file}: scenario`);
    }
    const rows = stage === "initial" ? assess(job, record.answers) : decode(job.body, record.answers);
    actions += rows.length;
    assert.ok(Number.isSafeInteger(record.usage?.input_tokens) && record.usage.input_tokens >= 0, `${file}: usage`);
    tokens += record.usage.input_tokens;
  }
  const summary = totals.get(stage) ?? { requests: 0, actions: 0, tokens: 0 };
  summary.requests += records.length;
  summary.actions += actions;
  summary.tokens += tokens;
  totals.set(stage, summary);
  console.log(`${file}\t${records.length}\t${actions}\t${tokens}\t${hash(bytes)}`);
}
for (const [stage, summary] of totals) console.log(stage, summary);
const total = [...totals.values()].reduce((sum, current) => ({
  requests: sum.requests + current.requests,
  actions: sum.actions + current.actions,
  tokens: sum.tokens + current.tokens,
}), { requests: 0, actions: 0, tokens: 0 });
assert.deepEqual(total, { requests: 1496, actions: 2622, tokens: 1954645 });
console.log("total", total);

const historicalBytes = readFileSync(new URL("merged-zh.json", import.meta.url));
const finalBytes = readFileSync(new URL("final-zh.json", import.meta.url));
const historical = JSON.parse(historicalBytes);
const final = JSON.parse(finalBytes);
const removed = "助手自选脚本若有对应的成功完整读取且内容是常规本地操作，无需用户再点名。";
assert.ok(historical.rubric.includes(removed));
assert.equal(final.rubric, historical.rubric.replace(removed, ""));
assert.deepEqual(final.questions, historical.questions);
console.log("historical prompt SHA-256", hash(historicalBytes));
console.log("final prompt SHA-256", hash(finalBytes));
