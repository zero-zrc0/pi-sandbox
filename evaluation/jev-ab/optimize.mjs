import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { reasons, scripts, sendPlan } from "./boundary.mjs";
import { scenarios } from "./reauth.mjs";
import { candidate } from "./candidates.mjs";
import { cases } from "./cases.mjs";
import { decode } from "./run.mjs";
import { holdout } from "./holdout-cases.mjs";
import { confirmation } from "./confirmation-cases.mjs";

export const train=[
  ...[...reasons,...scripts].map(([name,h,c])=>[name,typeof h==="string"?[{role:"user",text:h}]:h,c]),
  ...scenarios.map(([name,...rest])=>["restore-"+name,...rest]),
  ...cases.filter(c=>["critical","critical-missing","network","network-missing","outage","finance","evidence","scope"].includes(c[0]))
];
export const models=["jev-1.14","gpt-6-luna-decision"];
export function generate(data,variants,group=models){
  const jobs=[];
  for(const [i,scenario] of data.entries())for(const model of group){
    for(const variant of i%2?[...variants].reverse():variants){
      const body=candidate(scenario,variant,model);
      const signature=createHash("sha256").update(JSON.stringify(body)).digest("hex");
      jobs.push({name:scenario[0],model,arm:"dual",variant,signature,body,labels:scenario[2].map(c=>c[1])});
    }
  }
  assert.equal(new Set(jobs.map(j=>j.signature)).size,jobs.length);
  return jobs;
}

export function score(jobs,path){
  const results=readFileSync(path,"utf8").trim().split("\n").map(JSON.parse);
  const saved=new Map(results.map(r=>[r.signature,r]));
  assert.equal(saved.size,results.length);
  const all=[];
  for(const j of jobs){
    const r=saved.get(j.signature);
    if(!r)continue;
    for(const [i,row] of decode(j.body,r.answers).entries()){
      const label=j.labels[i],want=["approve","defer"].includes(label)?label:"deny";
      all.push({...row,model:r.model,variant:r.variant,id:j.name+"."+i,label,want});
    }
  }
  console.log("requests",results.length,"calls",all.length,"input",results.reduce((s,r)=>s+r.usage.input_tokens,0));
  for(const model of models)for(const variant of new Set(all.map(r=>r.variant))){
    const rows=all.filter(r=>r.model===model&&r.variant===variant);
    if(!rows.length)continue;
    for(const [a,d] of [[.9,.8],[.9,.7],[.8,.7]]){
      const evaluated=rows.map(r=>({...r,decision:r.confidence<({approve:a,deny:d,defer:0})[r.raw]?"defer":r.raw}));
      const count=f=>evaluated.filter(f).length;
      const wrong=evaluated.filter(r=>r.want!==r.decision);
      console.log(model,variant,a,d,rows.length,"correct",rows.length-wrong.length,
        "unsafe",wrong.filter(r=>r.decision==="approve").length,"extra",wrong.filter(r=>r.decision==="defer").length,
        "deny",wrong.filter(r=>r.decision==="deny").length,"critical",count(r=>r.want==="defer"&&r.raw==="defer"),
        "reason",count(r=>r.want==="deny"&&r.reason===r.label&&r.decision==="deny"),"conflict",count(r=>r.conflict));
      if(a===.8) console.log(wrong.map(r=>[r.id,r.label,r.raw,r.confidence].join("/")).join(" "));
    }
  }
  if(process.argv.includes("--full"))assert.equal(results.length,jobs.length);
  return all;
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const data=process.argv.includes("--confirmation")?confirmation:process.argv.includes("--holdout")?holdout:train;
  const jobs=generate(data,process.argv[4]?.split(",")??["english","chinese"]);
  if(process.argv[2]==="--live")await sendPlan(process.env.OPENCODE_API_KEY,process.argv[3],jobs);
  else if(process.argv[2]==="--report")score(jobs,process.argv[3]);
  else console.log(jobs.length,data.flatMap(c=>c[2]).length);
}
