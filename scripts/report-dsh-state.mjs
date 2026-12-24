// Explicit columns only. Snapshots never leave the running DSH test process.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {label} from "./report-dsh-strategies.mjs";
import {longReport,cutCsv} from "./report-dsh-long.mjs";
import {estimate} from "./report-dsh-coding.mjs";
import {limits} from "./state-project.mjs";

export function validateProbes(records,round,rollback=false,confirm=false){
  assert.equal(records.length,4);
  for(const [i,r] of records.entries()){
    assert.equal(r.turn,i<2?(rollback?79:92):93);
    assert.equal(r.order,i%2);
    if(rollback){
      assert.equal(r.limit,r.turn===79&&!confirm?1200:2400);
      const first=(round===1)===(r.turn===79);
      assert.equal(r.enabled,r.order?!first:first);
    }else assert.equal(r.limit,limits(round,r.turn)[r.order]);
    for(const key of ["input","cached","uncached","output"])assert.ok(Number.isSafeInteger(r[key])&&r[key]>=0);
    for(const key of ["contract","correct","strict","blocked"])assert.equal(typeof r[key],"boolean");
    assert.equal(r.strict,r.correct&&r.contract&&!r.blocked);
    assert.equal(r.input,r.cached+r.uncached);
    assert.ok(r.input>0&&(r.usd===null||Number.isFinite(r.usd)&&r.usd>=0));
  }
}
export function stateReport(read,rollback=false,confirm=false){
  assert.ok(!confirm||rollback);
  const budget=["model,project,round,variant,turn,order,max_output,blocked,contract,correct,strict,input,cached,uncached,output,reported_usd,estimated_usd"];
  if(rollback)budget[0]+=",enabled";
  const main=longReport((project,round,variant)=>{
    const raw=read(project,round,variant);
    assert.equal(raw.state,true);
    const revised=confirm&&["auto","balanced"].includes(variant);
    assert.equal(raw.confirm??false,revised);
    validateProbes(raw.probes,round,rollback,revised);
    if(revised)assert.ok(raw.calls.every(c=>!c.stateHint||[88,92,93,95].includes(c.turn)));
    for(const r of raw.probes){
      budget.push([label,project,round,variant,r.turn,r.order,r.limit,+r.blocked,+r.contract,+r.correct,+r.strict,
        r.input,r.cached,r.uncached,r.output,r.usd?.toFixed(10)??"",estimate(r).toFixed(10),...(rollback?[+r.enabled]:[])].join(","));
    }
    return raw;
  },true,true,true,true,rollback);
  assert.equal(budget.length,97);
  const result={...main,budget:budget.join("\n")+"\n",cuts:cutCsv(main.summary)};
  if(confirm){
    // Only the two affected arms were rerun. Leave original controls in
    // their own evidence table, and never include them twice in totals.
    const revised=text=>text.trimEnd().split("\n").filter((row,i)=>!i||["auto","balanced"].includes(row.split(",")[3])).join("\n")+"\n";
    for(const key of ["budget","csv","cuts"])result[key]=revised(result[key]);
    delete result.all;
    delete result.priced;
    for(const entries of Object.values(result.summary)){
      for(const arm of Object.keys(entries))if(!["auto","balanced"].includes(arm))delete entries[arm];
    }
  }
  return result;
}
if(import.meta.main){
  const [root,prefix,mode]=process.argv.slice(2);
  const confirm=mode==="--confirm";
  assert.ok(!mode||mode==="--rollback"||confirm);
  assert.ok(root&&prefix);
  const {csv,budget,cuts,...aggregate}=stateReport((p,i,v)=>{
    const prev=v==="previous",current=confirm&&["auto","balanced"].includes(v)?"final":"current";
    return JSON.parse(readFileSync(join(root,p,prev?"previous":current,i+"-"+(prev?"conservative":v)+".json"),"utf8"));
  },!!mode,confirm);
  for(const [suffix,content] of [["",csv],[mode?"-reminders":"-budget",budget],["-cuts",cuts]])writeFileSync(prefix+suffix+".csv",content);
  console.log(JSON.stringify(aggregate,null,2));
}
