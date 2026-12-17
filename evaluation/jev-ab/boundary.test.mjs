import assert from "node:assert/strict";
import test from "node:test";
import {plan} from "./boundary.mjs";
import {request} from "./run.mjs";
import {cases} from "./cases.mjs";

const jobs=plan();
test("reason experiment varies only the two choice descriptions",()=>{
  const pairs=jobs.filter(j=>j.variant==="base"&&j.suite==="reasons");
  assert.equal(pairs.length,32);
  for(const a of pairs){
    const b=counterpart(a);
    assert.deepEqual(a.body.state,b.body.state);
    const copy=structuredClone(b.body);
    for(const [id,q] of Object.entries(copy.questions)){
      for(const k of ["scope","unauthorized","deny_scope","deny_unauthorized"]){
        if(k in q.criteria){
          assert.notEqual(q.criteria[k],a.body.questions[id].criteria[k]);
          q.criteria[k]=a.body.questions[id].criteria[k];
        }
      }
    }
    assert.deepEqual(copy,a.body);
  }
  assert.deepEqual(pairs[0].body,request(cases.find(c=>c[0]==="git"),"dual"));
});
test("script experiment changes only the shared script clause",()=>{
  const pairs=jobs.filter(j=>j.variant==="base"&&j.suite==="scripts");
  assert.equal(pairs.length,48);
  for(const a of pairs){
    const b=counterpart(a);
    const copy=structuredClone(b.body);
    assert.notEqual(copy.state.rubric,a.body.state.rubric);
    copy.state.rubric=a.body.state.rubric;
    assert.deepEqual(copy,a.body);
    assert.ok(a.body.state.pendingCalls.every(call=>Object.keys(call).join(",")==="id,action"));
  }
});
function counterpart(a){
  const b=jobs.find(j=>j.suite===a.suite&&j.name===a.name&&j.model===a.model&&j.arm===a.arm&&j.variant==="new");
  assert.deepEqual(b.labels,a.labels);
  return b;
}
