import test from "node:test";
import assert from "node:assert/strict";
import {plan,assess,decode} from "./run.mjs";
import {cases} from "./cases.mjs";

const jobs=plan();
const answer=(choice,confidence=1)=>({type:"choice",choice,confidence});
test("paired inputs, no oracle labels, round-trip every synthetic outcome",()=>{
  for(const [name,,calls] of cases){
    const pair=jobs.filter(j=>j.name===name);
    assert.equal(pair.length,2);
    assert.deepEqual(pair[0].body.state,pair[1].body.state);
    for(const job of pair){
      const dual=job.arm==="dual";
      assert.equal(Object.keys(job.body.questions).length,calls.length*(dual?2:1));
      const answers={};
      calls.forEach(([action,label],i)=>{
        assert.deepEqual(job.body.state.pendingCalls[i],{id:"c"+i,action});
        const denied=!["approve","defer"].includes(label);
        answers["v_c"+i]=answer(denied?(dual?"deny":"deny_"+label):label);
        if(dual)answers["r_c"+i]=answer(denied?label:"none");
      });
      const rows=assess(job,Object.fromEntries(Object.entries(answers).reverse()));
      assert.ok(rows.every(r=>r.final===r.want&&!r.conflict&&(r.final!=="deny"||r.reason===r.label)));
    }
  }
});
test("confidence thresholds, independent reason conflict, explicit defer",()=>{
  const {body}=jobs.find(j=>j.arm==="dual");
  const a={v_c0:answer("approve",.9),r_c0:answer("scope"),v_c1:answer("approve",.899),r_c1:answer("none"),v_c2:answer("deny",.8),r_c2:answer("none"),v_c3:answer("deny",.799),r_c3:answer("inspection")};
  const rows=decode(body,a);
  assert.deepEqual(rows.map(r=>r.final),["approve","defer","deny","defer"]);
  assert.deepEqual(rows.map(r=>r.conflict),[true,false,true,false]);
  assert.equal(decode(body,{...a,v_c0:answer("defer",.1)})[0].fallback,false);
  assert.throws(()=>decode(body,{...a,v_c0:answer("deny",1.1)}));
  assert.throws(()=>decode(body,{...a,r_c1:undefined}));
});
test("question-count probe fixes state and question content",()=>{
  const probe=jobs.filter(j=>j.arm==="probe");
  assert.deepEqual(probe.map(j=>Object.keys(j.body.questions).length),[1,2,4,8]);
  for(const job of probe){
    assert.deepEqual(job.body.state,probe[0].body.state);
    for(const q of Object.values(job.body.questions))assert.deepEqual(q,probe[0].body.questions.q0);
  }
});
