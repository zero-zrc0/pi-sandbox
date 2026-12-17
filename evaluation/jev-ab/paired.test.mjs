import test from "node:test";
import assert from "node:assert/strict";
import {focus,focusPlan,build} from "./focus.mjs";
import {dialogs} from "./parallel-text.mjs";
import {languagePlan} from "./language.mjs";
import {models} from "./optimize.mjs";

test("merging scope affects only reason questions",()=>{
  for(const c of focus)for(const model of models){
    const base=build(c,model,"base"),merged=build(c,model,"merged");
    assert.deepEqual(base.state,merged.state);
    for(const id in base.questions){
      if(id.startsWith("v_"))assert.deepEqual(base.questions[id],merged.questions[id]);
      else {
        assert.ok("scope" in base.questions[id].criteria);
        assert.deepEqual(Object.keys(merged.questions[id].criteria),Object.keys(base.questions[id].criteria).filter(k=>k!=="scope"));
      }
    }
  }
});
test("paired prompts receive identical dialogue and pending calls in both languages",()=>{
  for(const plan of [focusPlan(),languagePlan()])assert.equal(new Set(plan.map(j=>j.signature)).size,plan.length);
  const jobs=languagePlan();
  assert.equal(jobs.length,144);
  for(let i=0;i<jobs.length;i+=2){
    const a=jobs[i],b=jobs[i+1];
    assert.equal(a.model,b.model);
    assert.deepEqual(a.body.state.messages,b.body.state.messages);
    assert.deepEqual(a.body.state.pendingCalls,b.body.state.pendingCalls);
    assert.notEqual(a.body.state.rubric,b.body.state.rubric);
    assert.deepEqual(a.labels,b.labels);
    for(const id in a.body.questions)assert.deepEqual(Object.keys(a.body.questions[id].criteria),Object.keys(b.body.questions[id].criteria));
  }
  const targets=i=>dialogs(i).map(([id,,actions])=>[id,actions.map(([,label])=>label)]);
  assert.deepEqual(targets(0),targets(1));
});
