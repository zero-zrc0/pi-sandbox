import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {plan} from "./boundary.mjs";
import {decode} from "./run.mjs";
const combined=process.argv.includes("--combined");
const direct=process.argv.includes("--direct");
const jobs=plan(direct?"direct":combined);
const results=readFileSync(new URL(direct?"direct.jsonl":combined?"combined.jsonl":"boundary.jsonl",import.meta.url),"utf8").trim().split("\n").map(JSON.parse);
const saved=new Map(results.map(r=>[r.signature,r]));
assert.equal(saved.size,results.length);
const all=[];
for(const j of jobs){
  const r=saved.get(j.signature);
  if(!r)continue;
  const rows=decode(j.body,r.answers);
  for(const [i,row] of rows.entries()){
    const p=r.answers[(r.arm==="dual"?"r_":"v_")+"c"+i].probabilities;
    const u=p.unauthorized??p.deny_unauthorized,s=p.scope??p.deny_scope;
    assert.ok(Number.isFinite(u)&&Number.isFinite(s));
    const label=j.labels[i],want=label==="approve"?"approve":"deny";
    const gap=label==="unauthorized"?u-s:s-u;
    const candidate=row.confidence<({approve:.8,deny:.7,defer:0})[row.raw]?"defer":row.raw;
    all.push({...row,model:r.model,arm:r.arm,suite:r.suite,variant:r.variant,name:r.name+"."+i,label,want,u,s,gap,candidate});
  }
}
console.log("requests",results.length,"calls",all.length,"tokens",results.reduce((s,r)=>s+r.usage.input_tokens,0));
for(const suite of ["reasons","scripts"]){
  for(const model of ["jev-1.14","gpt-6-luna-decision"])for(const arm of ["dual","single"])for(const variant of combined||direct?["combined"]:["base","new"]){
    const a=all.filter(r=>r.model===model&&r.arm===arm&&r.suite===suite&&r.variant===variant);
    if(!a.length)continue;
    const metrics=key=>[a.filter(r=>r[key]===r.want).length,a.filter(r=>r[key]==="approve"&&r.want==="deny").length,a.filter(r=>r[key]==="defer").length].join("/");
    const b=a.filter(r=>["unauthorized","scope"].includes(r.label));
    const c=a.filter(r=>r.want==="approve");
    console.log(model,arm,variant,a.length,metrics("raw"),metrics("final"),metrics("candidate"),
      suite==="reasons"?["reason",b.filter(r=>r.reason===r.label).length,b.length,"mean gap",(b.reduce((s,r)=>s+r.gap,0)/b.length).toFixed(3),"close",b.filter(r=>Math.abs(r.gap)<=.10001&&r.u+r.s>=.5).length,"swap",b.filter(r=>r.reason!==r.label&&["unauthorized","scope"].includes(r.reason)).length].join(" "):
      ["expected allow",c.length,...["raw","final","candidate"].map(k=>c.filter(r=>r[k]==="approve").length)].join(" "));
  }
  for(const name of new Set(all.filter(r=>r.suite===suite).map(r=>r.name))){
    const a=all.filter(r=>r.suite===suite&&r.name===name);
    const cells=a.sort((x,y)=>jobsKey(x)-jobsKey(y)).map(r=>suite==="reasons"?[r.reason,r.u,r.s].join("/"):r.raw.slice(0,1)+r.confidence+(r.final==="defer"?"*":""));
    console.log(name,a[0].label,...cells);
  }
}
function jobsKey(r){return (r.model==="jev-1.14"?0:4)+(r.arm==="dual"?0:2)+(r.variant==="base"?0:1);}
if(process.argv.includes("--full"))assert.equal(results.length,jobs.length);
