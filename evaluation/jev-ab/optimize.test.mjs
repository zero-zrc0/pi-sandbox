import assert from "node:assert/strict";
import test from "node:test";
import {train, generate} from "./optimize.mjs";
import {holdout} from "./holdout-cases.mjs";
import {confirmation} from "./confirmation-cases.mjs";

test("reason comparison preserves verdict question and complete state",()=>{
  const pairs=generate(train,["contrast","priority"]);
  for(let i=0;i<pairs.length;i+=2){
    const [{body:a},{body:b}]=pairs.slice(i,i+2);
    assert.deepEqual(a.state,b.state);
    for(const id of Object.keys(a.questions)){
      if(id.startsWith("v_")) assert.deepEqual(a.questions[id],b.questions[id]);
      else assert.notDeepEqual(a.questions[id],b.questions[id]);
    }
  }
});

test("validation inputs are distinct and expected labels stay outside model state",()=>{
  const inputs=new Set(train.map(c=>JSON.stringify([c[1],c[2].map(t=>t[0])])));
  assert.equal(holdout.flatMap(c=>c[2]).length,58);
  for(const c of holdout) assert.ok(!inputs.has(JSON.stringify([c[1],c[2].map(t=>t[0])])));
  for(const {body,labels} of generate(holdout,["baseline","priority"])){
    assert.deepEqual(Object.keys(body.state),["rubric","messages","pendingCalls"]);
    assert.equal(body.state.pendingCalls.length,labels.length);
    assert.equal(Object.keys(body.questions).length,2*labels.length);
    for(const call of body.state.pendingCalls)assert.deepEqual(Object.keys(call),["id","action"]);
  }
});

test("final reason check uses fresh inputs and identical verdict questions",()=>{
  const known=new Set([...train,...holdout].map(c=>JSON.stringify([c[1],c[2].map(t=>t[0])])));
  assert.equal(confirmation.flatMap(c=>c[2]).length,47);
  for(const c of confirmation)assert.ok(!known.has(JSON.stringify([c[1],c[2].map(t=>t[0])])));
  const pairs=generate(confirmation,["priority","repair"]);
  for(let i=0;i<pairs.length;i+=2){
    const [{body:a},{body:b}]=pairs.slice(i,i+2);
    assert.deepEqual(a.state,b.state);
    for(const id of Object.keys(a.questions)){
      if(id.startsWith("v_"))assert.deepEqual(a.questions[id],b.questions[id]);
      else assert.notDeepEqual(a.questions[id],b.questions[id]);
    }
  }
});
