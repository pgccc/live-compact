// Real extra sessions and counterbalanced probes, accounted for separately.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {label} from "./report-dsh-strategies.mjs";
import {inspectLong} from "./report-dsh-long.mjs";
import {estimate} from "./report-dsh-coding.mjs";

export function pairReport(read){
  const csv=["model,project,round,phase,turn,step,action,notice_count,enabled,order,blocked,correct,strict,input,cached,uncached,output,reported_usd,estimated_usd"];
  const results=[];
  let requests=0,estimated=0,reported=0;
  for(const p of ["pricing","queue"])for(const r of [1,2]){
    const raw=read(p,r);
    assert.equal(raw.paired,true);
    const s=inspectLong(raw,p,r,"auto",true,true,true);
    const add=(cells,c)=>{
      requests++;estimated+=estimate(c);reported+=Number(c.usd!==null);
      csv.push([label,p,r,...cells,c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10)].join(","));
    };
    for(const t of s.turns)for(const c of t.group){
      const delivery=t.turn>0&&c.action==="answer";
      add([t.turn?"scored":"setup",t.turn,c.step,c.action==="bash"?"build":c.action,c.cues,"","",+c.rejected,
        delivery?+t.correct:"",delivery?+(t.success&&!c.rejected):""],c);
    }
    assert.ok(raw.probes.every(x=>[83,87].includes(x.turn)));
    for(const turn of [83,87]){
      const pair=raw.probes.filter(x=>x.turn===turn);
      const actual=s.turns[turn].group[0].cues>s.turns[turn-1].group.at(-1).cues;
      assert.equal(pair.length,actual?2:0,"missing or unexpected pair");
      if(!actual)continue;
      assert.deepEqual(pair.map(t=>t.order),[0,1]);
      const positiveFirst=(turn===83)!==(r===1);
      assert.deepEqual(pair.map(t=>t.enabled),[positiveFirst,!positiveFirst]);
      for(const c of pair){
        for(const name of ["input","cached","uncached","output"])assert.ok(Number.isSafeInteger(c[name])&&c[name]>=0);
        for(const name of ["correct","contract","strict","blocked"])assert.equal(typeof c[name],"boolean");
        assert.equal(c.input,c.cached+c.uncached);assert.equal(c.strict,c.contract&&c.correct&&!c.blocked);
        assert.ok(c.usd===null||Number.isFinite(c.usd)&&c.usd>=0);
        add(["probe",turn,"","answer","",+c.enabled,c.order,+c.blocked,+c.correct,+c.strict],c);
      }
      const yes=pair.find(c=>c.enabled),no=pair.find(c=>!c.enabled);
      results.push({project:p,round:r,turn,matched:!yes.cached&&!no.cached,withHint:yes.strict,withoutHint:no.strict});
    }
  }
  return {results,requests,estimatedUSD:+estimated.toFixed(10),reported,csv:csv.join("\n")+"\n"};
}
if(import.meta.main){
  const [root,target]=process.argv.slice(2);
  const {csv,...summary}=pairReport((p,r)=>JSON.parse(readFileSync(join(root,p,"paired",r+"-auto.json"),"utf8")));
  if(target)writeFileSync(target,csv);
  console.log(JSON.stringify(summary,null,2));
}
