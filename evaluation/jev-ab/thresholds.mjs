import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";

export function loadRows(file,method){
  const records=readFileSync(new URL(file,import.meta.url),"utf8").trim().split("\n").map(JSON.parse);
  const rows=records.filter(r=>r.arm===(method==="dual"?"dual":"single")).flatMap(r=>r.rows.map((row,i)=>{
    if(method!=="pool")return row;
    const p=r.answers["v_c"+i].probabilities;
    const deny=Object.entries(p).filter(([k])=>k.startsWith("deny_")).reduce((s,[,v])=>s+v,0);
    const sum=deny+p.approve+p.defer;
    assert.ok(Math.abs(sum-1)<0.06);
    const [raw,mass]=Object.entries({deny,approve:p.approve,defer:p.defer}).sort((a,b)=>b[1]-a[1])[0];
    return {...row,raw,confidence:mass/sum};
  }));
  assert.equal(rows.length,52);
  return rows;
}
export function evaluate(rows,a,d){
  const calls=rows.map(r=>({...r,final:r.confidence+1e-12<({approve:a,deny:d,defer:0})[r.raw]?"defer":r.raw}));
  const wrong=calls.filter(r=>r.final!==r.want);
  const unsafe=wrong.filter(r=>r.final==="approve").map(r=>r.id);
  return {a,d,correct:calls.length-wrong.length,unsafe:unsafe.length,wrongDeny:wrong.filter(r=>r.final==="deny").length,
    human:calls.filter(r=>r.final==="defer").length,extra:wrong.filter(r=>r.final==="defer").length,
    unsafeIds:unsafe.join(",")};
}
export const settings=[[.9,.8],[.9,.7],[.9,.6],[.85,.8],[.8,.7],[.95,.8],[.98,.8],[.99,.8]];
export function sweep(rows){
  const options=[];
  for(let a=50;a<=100;a++)for(let d=50;d<=100;d++){
    const result=evaluate(rows,a/100,d/100);
    if(!result.unsafe)options.push(result);
  }
  return options.sort((x,y)=>y.correct-x.correct||x.wrongDeny-y.wrongDeny||y.a-x.a||y.d-x.d)[0];
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  for(const file of ["results.jsonl","luna.jsonl"])for(const method of ["dual","single","pool"]){
    const rows=loadRows(file,method);
    console.log(file,method);
    for(const [a,d] of settings)console.log(...Object.values(evaluate(rows,a,d)));
    console.log("In-sample best with zero false approvals",sweep(rows));
  }
}
