// Only allowlisted counters and numeric metering are exported.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {label} from "./report-dsh-strategies.mjs";
import {longReport,cutCsv} from "./report-dsh-long.mjs";
import {estimate} from "./report-dsh-coding.mjs";
import {budgetOrder,replayTargets} from "./recovery-project.mjs";
import {coldStep} from "./dsh-recovery-wait.mjs";

const projects=["pricing","queue"];
const numeric=n=>Number.isSafeInteger(n)&&n>=0;
const price="input,cached,uncached,output,reported_usd,estimated_usd";
function meter(r){
  for(const n of [r.input,r.cached,r.uncached,r.output])assert.ok(numeric(n));
  assert.equal(r.input,r.cached+r.uncached);
  assert.ok(r.usd===null||Number.isFinite(r.usd)&&r.usd>=0);
  return [r.input,r.cached,r.uncached,r.output,r.usd?.toFixed(10)??"",estimate(r).toFixed(10)];
}
function flags(...values){
  assert.ok(values.every(v=>typeof v==="boolean"));
  return values.map(Number);
}
export function validateRecoveryProbes(a,bindings){
  const turns=bindings?[66,78]:replayTargets;
  assert.ok(a.probes.every(r=>turns.includes(r.turn)));
  for(const t of turns){
    const probes=a.probes.filter(r=>r.turn===t);
    if(bindings&&!probes.length)continue;
    assert.equal(probes.length,bindings?2:3);
    for(const [i,r]of probes.entries()){
      assert.equal(r.order,i);
      if(bindings){
        assert.equal(r.limit,t===66?1200:2400);
        assert.equal(r.enabled,((a.round===1)===(t===66))===(i===1));
      }else assert.equal(r.limit,budgetOrder(a.round,t,a.project==="queue")[i]);
      assert.equal(r.strict,r.correct&&r.contract&&!r.blocked);
      flags(r.blocked,r.correct,r.contract,r.strict);
      meter(r);
    }
  }
}
export function recoveryReport(read,updated=false){
  const probes=["model,project,round,variant,turn,order,max_output,enabled,blocked,format_ok,correct,strict,"+price];
  const active=v=>["auto","balanced","conservative"].includes(v);
  const report=longReport((p,i,v)=>{
    const revise=updated&&active(v),bindings=revise&&v!=="conservative";
    const a=read(p,i,v,revise);
    assert.equal(a.verifyBindings??false,bindings);
    validateRecoveryProbes(a,bindings);
    if(!updated||revise)for(const r of a.probes){
      probes.push([label,p,i,v,r.turn,r.order,r.limit,bindings?+r.enabled:"",
        ...flags(r.blocked,r.contract,r.correct,r.strict),...meter(r)].join(","));
    }
    return a;
  },true,true,true,true,true,true);
  const keep=csv=>!updated?csv:csv.trimEnd().split("\n").filter((line,i)=>!i||active(line.split(",")[3])).join("\n")+"\n";
  return {main:keep(report.csv),cuts:keep(cutCsv(report.summary)),probes:probes.join("\n")+"\n"};
}
export function waitEvidence(read){
  const lines=["model,project,round,gate,turn,window,forced,blocked,correct,compressed,cut,deferred,total,forecast,payback,"+price];
  for(const p of projects)for(const i of [1,2])for(const w of ["hold","skip","policy"]){
    const a=read(p,i,w);
    assert.equal(a.model,label);
    assert.ok(a.project===p&&a.round===i&&a.wait===w&&a.rows.length===24&&numeric(a.window));
    let compacted=false;
    for(const [n,r] of a.rows.entries()){
      assert.equal(r.turn,n+1);
      assert.equal(r.forced,coldStep(i,r.turn));
      assert.ok(numeric(r.total)&&[r.forecast,r.payback].every(x=>x===null||numeric(x)));
      if(r.cut)assert.ok(!compacted&&r.turn>=14);
      compacted||=r.cut;
      assert.equal(r.compressed,compacted);
      lines.push([label,p,i,w,r.turn,a.window,...flags(r.forced,r.blocked,r.correct,r.compressed,r.cut,r.deferred),
        r.total,r.forecast,r.payback,...meter(r)].join(","));
    }
  }
  return lines.join("\n")+"\n";
}
export function interruptionEvidence(read){
  const lines=["model,project,stage,turn,step,action,blocked,injected,resumed,replayed_writes,changed,builds,verified,strict,"+price];
  for(const p of projects)for(const stage of ["write","pass"]){
    const a=read(p,stage);
    assert.equal(a.model,label);
    assert.ok(a.project===p&&a.interrupt===stage&&a.arm==="balanced"&&a.round===1);
    assert.deepEqual(a.rows.map(r=>r.turn),[0,13,14]);
    assert.ok(numeric(a.replayed));
    let cursor=0;
    for(const row of a.rows){
      assert.ok(numeric(row.step)&&numeric(row.changed)&&numeric(row.passed));
      for(let i=0;i<=row.step;i++){
        const c=a.calls[cursor++];
        assert.ok(c.step===i&&c.turn===row.turn);
        assert.ok(["answer","bash","write","read","empty","correct"].includes(c.action));
        const end=row.turn===14&&i===row.step;
        lines.push([label,p,stage,c.turn,i,c.action==="bash"?"build":c.action,...flags(c.rejected),
          ...(end?[...flags(a.injected,a.resumed),a.replayed,row.changed,row.passed,...flags(row.verified,row.success&&!c.rejected)]:Array(7).fill("")),
          ...meter(c)].join(","));
      }
    }
    assert.equal(cursor,a.calls.length);
  }
  return lines.join("\n")+"\n";
}
if(import.meta.main){
  const [root,prefix,mode]=process.argv.slice(2);
  assert.ok(root&&prefix&&(!mode||mode==="--updated"||mode==="--special"));
  const read=(p,dir,file)=>JSON.parse(readFileSync(join(root,p,dir,file+".json"),"utf8"));
  const write=(name,data)=>writeFileSync(prefix+name+".csv",data);
  if(mode==="--special"){
    write("-wait",waitEvidence((p,i,w)=>read(p,"wait",i+"-"+w)));
    write("-interrupt",interruptionEvidence((p,stage)=>read(p,"interrupt-"+stage,"1-balanced")));
  }else{
    const data=recoveryReport((p,i,v,update)=>{
      const dir=v==="previous"?"previous":!update?"current":v==="conservative"?"revised":"final";
      return read(p,dir,i+"-"+(v==="previous"?"conservative":v));
    },mode==="--updated");
    write("",data.main);write("-cuts",data.cuts);write("-probes",data.probes);
  }
}
