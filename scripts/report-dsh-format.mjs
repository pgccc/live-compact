// Compare reminder timing with fixed tasks. Reject incomplete pairs and discard
// all content except booleans, counts, and the reported cost.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { label } from "./report-dsh-strategies.mjs";

export function compareTiming(late,early) {
  const lines=["model,round,order,timing,turn,format_hint,valid_json,ticket_ok,correct,done,input,cached,output,reported_usd"];
  const totals={};
  for (const [timing,group] of Object.entries({late,early})) {
    const result={passed:0,valid:0,ticket:0,priced:0,subtotal:0};
    assert.equal(group.length,2);
    group.forEach(({rows,model,round,arm,window},i)=>{
      assert.equal(model,label);
      assert.equal(round,i+1);
      assert.equal(arm,"balanced");
      assert.equal(window,56000);
      assert.equal(rows.length,7);
      assert.equal(rows[1].formatHint,timing==="early","missing or unexpected first reminder");
      rows.forEach((row,turn)=>{
        assert.equal(row.turn,turn);
        assert.equal(row.hasCard,false,"a concurrent cut confounds the comparison");
        const {input,cached,output,usd,done,validJson,ticketOK,correct,formatHint}=row;
        assert.ok([input,cached,output].every(n=>Number.isSafeInteger(n)&&n>=0)&&input>=cached);
        assert.ok(usd===null||Number.isFinite(usd)&&usd>=0);
        if(usd!==null) {result.subtotal+=usd;result.priced++;}
        if(turn){
          for(const flag of [done,validJson,ticketOK,correct,formatHint]) assert.equal(typeof flag,"boolean");
          result.passed+=Number(done);
          result.valid+=Number(validJson);
          result.ticket+=Number(ticketOK);
        }
        const order=timing==="late"?round:3-round;
        lines.push([label,round,order,timing,turn,+formatHint,
          ...[validJson,ticketOK,correct,done].map(x=>turn?+x:""),input,cached,output,
          usd===null?"":usd.toFixed(10)].join(","));
      });
    });
    totals[timing]={...result,subtotal:+result.subtotal.toFixed(10)};
  }
  return {totals,csv:lines.join("\n")+"\n"};
}
if(import.meta.main){
  const [lateDir,earlyDir,target]=process.argv.slice(2);
  const read=dir=>[1,2].map(i=>JSON.parse(readFileSync(join(dir,i+"-balanced.json"),"utf8")));
  const {totals,csv}=compareTiming(read(lateDir),read(earlyDir));
  if(target)writeFileSync(target,csv);
  console.log(JSON.stringify(totals));
}
