import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import assert from "node:assert/strict";
import {label} from "./report-dsh-strategies.mjs";
import {estimate} from "./report-dsh-coding.mjs";

// Short fault injection is not part of the natural error-rate denominator.
export function reportRepair(sessions){
  const rows=["model,strategy,turn,step,action,injected,rejected,input,cached,uncached,output,reported_usd,estimated_usd,changed_files,verified,success"];
  const metrics=[];
  for(const {model,arm,calls,rows:answers} of sessions){
    assert.ok(["balanced","economy"].includes(arm)&&model===label);
    assert.deepEqual(answers.map(a=>a.turn),[0,13,14]);
    const seed=calls.findIndex(c=>c.injected);
    assert.equal(calls.filter(c=>c.injected).length,1);
    assert.ok(calls[seed].turn===14&&calls[seed].action==="correct"&&calls[seed].rejected);
    assert.ok(calls.filter(c=>c.action==="correct").length<=2);
    const final=answers[2];
    const followup=calls.slice(seed+1);
    assert.ok(followup.length && followup.every(c=>c.turn===14));
    assert.equal(followup.at(-1).action,"answer");
    const writes=followup.filter(c=>c.action==="write"&&!c.rejected);
    const recovered=writes.length>=3 && followup.findLastIndex(c=>c.action==="bash"&&!c.rejected)>
      followup.findLastIndex(c=>c.action==="write") && final.changed===3 && final.verified && final.after;
    for(const c of calls){
      assert.ok([c.input,c.output,c.cached,c.uncached,c.step].every(n=>Number.isSafeInteger(n)&&n>=0));
      assert.ok(c.input===c.cached+c.uncached&&["read","write","bash","answer","correct"].includes(c.action));
      assert.ok(c.usd===null||Number.isFinite(c.usd)&&c.usd>=0);
      assert.ok([0,13,14].includes(c.turn)&&typeof c.injected==="boolean"&&typeof c.rejected==="boolean");
      const delivery=c.turn===14&&c.action==="answer";
      assert.ok(Number.isSafeInteger(final.changed)&&typeof final.verified==="boolean"&&typeof final.success==="boolean");
      rows.push([label,arm,c.turn,c.step,c.action==="bash"?"build":c.action,+c.injected,+c.rejected,
        c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10),
        ...(delivery?[final.changed,+final.verified,+final.success]:["","",""])].join(","));
    }
    metrics.push({arm,recovered,success:final.success,requests:calls.length,priced:calls.filter(c=>c.usd!==null).length,
      estimatedUSD:+calls.reduce((n,c)=>n+estimate(c),0).toFixed(10)});
  }
  return {metrics,csv:rows.join("\n")+"\n"};
}
if(import.meta.main){
  const [dir,path]=process.argv.slice(2);
  const {metrics,csv}=reportRepair(["balanced","economy"].map(arm=>JSON.parse(readFileSync(join(dir,"probe-1-"+arm+".json"),"utf8"))));
  if(path)writeFileSync(path,csv);
  console.log(JSON.stringify(metrics));
}
