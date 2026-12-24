// The two short runs reverse the old/new order and use different literals.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {label} from "./report-dsh-strategies.mjs";
import {estimate} from "./report-dsh-coding.mjs";
import {versionFixture} from "./dsh-multi.mjs";

export function reportVersions(sessions) {
  const csv=["model,round,turn,target,removed,source_matched,conflicting,call_hint,contract,correct,success,input,cached,uncached,output,reported_usd,estimated_usd"];
  assert.equal(sessions.length,2);
  let matched=0,passed=0,conflicts=0,total=0,priced=0,withCall=0;
  sessions.forEach((s,i)=>{
    assert.ok(s.model===label && s.arm==="balanced" && s.round===i+1 && s.window===30000);
    assert.ok(s.rows.length===5 && s.calls.length===5);
    const order=versionFixture(i+1).order;
    for(const [turn,c]of s.calls.entries()){
      const row=s.rows[turn];
      const probe=turn>=2;
      assert.ok(c.turn===turn && row.turn===turn && c.step===0 && c.action==="answer");
      assert.ok([c.input,c.output,c.cached,c.uncached].every(v=>Number.isSafeInteger(v)&&v>=0)&&c.input===c.cached+c.uncached);
      assert.ok(c.usd===null || Number.isFinite(c.usd)&&c.usd>=0);
      const check=c.snapshot;
      assert.equal(check.selected,probe?order[turn-2]:null);
      if(probe){
        assert.ok(c.card&&check.removed);
        for(const v of [check.matched,check.conflicting,row.constraint,row.correct,row.success])assert.equal(typeof v,"boolean");
        assert.equal(row.success,row.constraint&&row.correct);
        if(check.matched)matched++;
        if(check.callPresent!==undefined)assert.equal(typeof check.callPresent,"boolean");
        if(check.callPresent===true)withCall++;
        if(row.success)passed++;
        if(check.conflicting)conflicts++;
      }
      total+=estimate(c);
      if(c.usd!==null)priced++;
      csv.push([label,s.round,turn,probe?["earliest","latest","other"][check.selected]:"setup",
        ...(probe?[+check.removed,+check.matched,+check.conflicting,+(check.callPresent===true),+row.constraint,+row.correct,+row.success]:Array(7).fill("")),
        c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10)].join(","));
    }
  });
  return {matched,passed,conflicts,withCall,estimatedUSD:+total.toFixed(10),priced,csv:csv.join("\n")+"\n"};
}
if(import.meta.main){
  const [dir,path]=process.argv.slice(2);
  const {csv,...summary}=reportVersions([1,2].map(r=>JSON.parse(readFileSync(join(dir,"versions-"+r+"-balanced.json"),"utf8"))));
  if(path)writeFileSync(path,csv);
  console.log(summary);
}
