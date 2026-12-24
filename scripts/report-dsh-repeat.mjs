// Align repeated sessions by strategy and user turn, not tool step number.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {report} from "./report-dsh-multi.mjs";
import {arms,label} from "./report-dsh-strategies.mjs";

const sum=(items,key)=>items.reduce((n,item)=>n+item[key],0);
const usd=v=>Number(v.toFixed(10));
export function repeated(runs,followup=false) {
  assert.equal(runs.length,2);
  const reports=runs.map(({current,previous},index)=>{
    for(const session of followup?current:[...current,previous]){
      assert.equal(session.round,index+1);
      assert.equal(session.window,runs[0].current[0].window);
      assert.equal(session.project??"pricing",runs[0].current[0].project??"pricing");
      assert.ok(session.calls.every(c=>typeof c.hasDefinition==="boolean"));
    }
    return report(current,previous,followup);
  });
  const keys=followup?arms.slice(1):[...arms,"previous"];
  const summary={};
  for(const arm of keys){
    const pair=reports.map(r=>r.stats[arm]);
    const charges=pair.map(s=>s.whole);
    const scored=pair.map(s=>s.scored);
    const aggregate=items=>({
      requests:sum(items,"requests"), input:sum(items,"input"),cached:sum(items,"cached"),
      uncached:sum(items,"uncached"),output:sum(items,"output"),
      estimatedUSD:usd(sum(items,"estimatedUSD")),priced:sum(items,"priced"),
      reportedUSD:items.every(x=>x.reportedUSD!==null)?usd(sum(items,"reportedUSD")):null,
    });
    const answers=pair.flatMap(s=>s.namedFunction);
    const costDelta=pair.map((s,i)=>usd(s.scored.estimatedUSD-reports[i].stats.off.scored.estimatedUSD));
    summary[arm]={
      ...Object.fromEntries(["done","format","questions","changed","writes","reads","builds","verified","repairCalls",
        "repairTurns","recovered","recoveredStrict","noBuildAfterWrite","noWriteIntent"].map(k=>[k,sum(pair,k)])),
      scopedCorrect:answers.filter(a=>a.done).length,scopedVisible:answers.filter(a=>a.visible).length,
      scored:aggregate(scored),whole:aggregate(charges),costDelta,
      compressed:pair.filter(s=>s.first!==null).length,
      sustainedPayback:pair.filter(s=>s.stable!==null).length,
    };
  }
  const [a,b]=reports.map(r=>r.csv.trimEnd().split("\n"));
  assert.equal(a[0],b[0]);
  const csv=[...a,...b.slice(1)].join("\n")+"\n";
  return {model:label,summary,batches:reports.map(r=>r.stats),csv};
}

if(import.meta.main){
  const [root,target,mode]=process.argv.slice(2);
  assert.ok(!mode||mode==="--guarded");

  const read=(round,dir,arm)=>JSON.parse(readFileSync(join(root,dir,round+"-"+arm+".json"),"utf8"));
  const {csv,...result}=mode?
    repeated([1,2].map(i=>({current:arms.map(a=>read(i,a==="off"?"results":"guarded",a))})),true):
    repeated([1,2].map(i=>({current:arms.map(arm=>read(i,"results",arm)),previous:read(i,"previous","balanced")})));
  if(target)writeFileSync(target,csv);
  console.log(JSON.stringify(result,null,2));
}
