import {writeFileSync} from "node:fs";
import {sendPlan} from "./boundary.mjs";
import {focusPlan} from "./focus.mjs";
import {languagePlan} from "./language.mjs";
import {readPlan} from "./check-read.mjs";
import {score,summarize} from "./paired-score.mjs";
const [mode,experiment,path]=process.argv.slice(2);
const plans={focus:focusPlan,language:languagePlan,"read-check":readPlan,purpose:()=>readPlan(true)};
if(mode==="--export"){
  const {state,questions}=languagePlan().find(j=>j.variant==="zh-zh"&&j.name==="checked").body;
  writeFileSync(new URL("merged-zh.json",import.meta.url),JSON.stringify({rubric:state.rubric,questions},null,2)+"\n");
}else if(mode==="--live"){
  if(!Object.hasOwn(plans,experiment)||!path)throw Error("Specify experiment and output file");
  await sendPlan(process.env.OPENCODE_API_KEY,path,plans[experiment]());
}else{
  const focus=score(focusPlan(),"focus.jsonl");
  const check=score(readPlan(),"read-check.jsonl");
  const purpose=score(readPlan(true),"purpose.jsonl");
  const language=score(languagePlan(),"language.jsonl");
  for(const model of new Set(focus.map(r=>r.model))){
    const pick=(rows,v)=>rows.filter(r=>r.model===model&&r.variant===v);
    const boundary=focus.filter(r=>["target","sync","folder","grant","extra"].includes(r.id.split(".")[0]));
    console.log(model,"N raw original candidate unsafe wrong-deny extra reason delivered conflict");
    for(const v of ["base","merged"])console.log(v,...summarize(pick(boundary,v)));
    for(const v of ["zh-zh","zh-en","en-zh","en-en"])console.log(v,...summarize(pick(language,v)));
    const combined=[...check,...focus,...purpose];
    const lookup=(id,v)=>pick(combined,v).find(r=>r.id===id);
    for(const id of new Set(check.map(r=>r.id))){
      console.log(id,...["rules","simple","explicit","purpose"].map(v=>{
        const r=lookup(id,v);
        return r.raw+"/"+r.confidence;
      }));
    }
  }
}
