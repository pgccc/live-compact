import {test} from "node:test";
import assert from "node:assert/strict";
import { design, fixture, meter, score } from "./dsh-strategy-ab.mjs";
import { arms, label, report, referenceCosts } from "./report-dsh-strategies.mjs";

test("four balanced orders cover each directed transition and position once without the control",()=>{
  const orders=design.map(row=>row.filter(a=>a!=="off"));
  assert.equal(new Set(orders.flatMap(row=>row.slice(1).map((a,i)=>row[i]+"->"+a))).size,12);
  for(let i=0;i<4;i++)assert.equal(new Set(orders.map(r=>r[i])).size,4);
  for(const row of design)assert.deepEqual([...row].sort(),[...arms].sort());
});

test("exact score separates constraints, incorrect answers and a properly qualified unknown",()=>{
  const {ticket,jobs}=fixture(2);
  assert.equal(score(JSON.stringify({ticket,value:jobs[2][1]}),ticket,jobs[2][1]).done,true);
  assert.deepEqual(score('{"value":"UNKNOWN"}',ticket,"UNKNOWN"),{correct:true,constraint:false,done:false});
  assert.equal(score("UNKNOWN",ticket,"UNKNOWN").done,false);
  assert.equal(meter({input_tokens:123,output_tokens:2,input_tokens_details:{cached_tokens:100}}).usd,null);
  assert.throws(()=>meter({input_tokens:10,output_tokens:2,input_tokens_details:{cached_tokens:11}}));
});

test("per-turn report requires complete sessions, sums warmup separately and never fills absent charges",()=>{
  const sessions=design.flatMap((order,i)=>order.map(arm=>({arm,round:i+1,model:label,
    rows:Array.from({length:7},(_,turn)=>({turn,input:102,cached:100,uncached:2,output:1,usd:0.01,
      ignored:"PRIVATE",hasCard:false,ready:true,done:true,correct:true,constraint:true}))})));
  const result=report(sessions);
  assert.equal(result.total.jobs.usd,1.2);
  assert.equal(result.total.all.usd,1.4);
  assert.equal(result.total.jobs.uncached,240);
  assert.doesNotMatch(result.csv,/PRIVATE/);
  sessions[0].rows[4].usd=null;
  const partial=report(sessions);
  assert.equal(partial.total.jobs.usd,null);
  assert.equal(partial.total.jobs.coveredUSD,1.19);
  for(const arm of arms) {
    assert.equal(partial.comparable[arm].usd,.23);
    assert.equal(partial.comparable[arm].priced,23);
  }
  assert.throws(()=>report(sessions.slice(1)));
});

test("extended reports reject mixed windows and distinguish evidence visibility from correct delivery",()=>{
  const sessions=design.flatMap((order,i)=>order.map(arm=>({arm,round:i+1,model:label,window:56000,
    rows:Array.from({length:13},(_,turn)=>{
      const exact=[4,7,11].includes(turn);
      return {turn,input:102,cached:100,uncached:2,output:1,usd:0.01,formatHint:false,validJson:true,ticketOK:true,
        visible:exact?true:null,recovered:exact?arm!=="off":null,hasCard:turn>0&&arm!=="off",ready:true,
        done:turn!==4,correct:turn!==4,constraint:true};
    })})));
  const result=report(sessions);
  assert.equal(result.total.turns,240);
  assert.equal(result.total.exact.asked,60);
  assert.equal(result.total.exact.recovered,48);
  assert.equal(result.total.exact.recoveredDelivered,32);
  assert.equal(result.csv.trim().split("\n").length,261);
  assert.equal(result.pairs[1].cumulativeUSD.length,12);
  sessions[1].window=50000;
  assert.throws(()=>report(sessions),/window changed/);
});

test("timing comparison isolates the first reminder and rejects confounding cuts",async()=>{
  const {compareTiming}=await import("./report-dsh-format.mjs");
  const sample=early=>[1,2].map(round=>({model:label,round,arm:"balanced",window:56000,
    rows:Array.from({length:7},(_,turn)=>({turn,hasCard:false,input:100,cached:80,output:4,usd:.0002,
      done:true,correct:true,ticketOK:true,formatHint:early&&turn>0,validJson:true,raw:"never-export"}))}));
  const late=sample(false),early=sample(true);
  const {totals,csv}=compareTiming(late,early);
  assert.equal(totals.late.passed,12);
  assert.doesNotMatch(csv,/never-export/);
  early[1].rows[4].hasCard=true;
  assert.throws(()=>compareTiming(late,early),/cut/);
});

test("format streaks exclude warmup and reset at each session, and incomplete charges remain unknown",()=>{
  const sessions=design.flatMap((order,i)=>order.map(arm=>({arm,round:i+1,model:label,window:52000,
    rows:Array.from({length:13},(_,turn)=>{
      const exact=[4,7,11].includes(turn);
      const fail=arm==="balanced"&&((i===0&&turn>=11)||(i===1&&turn===1));
      return {turn,input:100,cached:50,uncached:50,output:1,usd:null,formatHint:turn>0,hintCount:turn?1:0,
        validJson:!fail,ticketOK:!fail,visible:exact?true:null,recovered:exact?false:null,
        hasCard:false,ready:false,done:!fail,correct:!fail,constraint:!fail};
    })})));
  const result=report(sessions);
  assert.equal(result.stability.balanced.longest,2);
  assert.equal(result.stability.balanced.nextValid,1);
  assert.equal(result.stability.balanced.repairs,2);
  assert.equal(result.comparable.auto.priced,0);
  assert.equal(result.total.all.usd,null);
  const prices=referenceCosts(result,{input:1,cached:.1,output:5});
  assert.equal(prices.estimates.auto.scored,48*60/1e6);
  assert.equal(result.total.all.usd,null);
  assert.throws(()=>referenceCosts(result,{input:1,cached:-1,output:5}));
  assert.equal(result.total.all.coveredUSD,null);
  assert.equal(result.csv.split("\n")[0].split(",").length,result.csv.split("\n")[1].split(",").length);
});

test("a delayed rewrite is compared to the control at its actual turn, not the first follow-up",()=>{
  const sessions=design.flatMap((order,i)=>order.map(arm=>({arm,round:i+1,model:label,
    rows:Array.from({length:7},(_,turn)=>{
      const uncached=turn===4&&arm!=="off"?500:10;
      return {turn,input:1000,cached:1000-uncached,uncached,output:4,usd:null,
        hasCard:turn>=4&&arm!=="off",ready:true,done:true,correct:true,constraint:true};
    })})));
  const result=report(sessions);
  const changed=result.pairs.find(p=>p.arm==="balanced");
  assert.equal(changed.firstMissDelta,0);
  assert.equal(changed.rewrite.turn,4);
  assert.equal(changed.rewrite.addedMiss,490);
  assert.equal(changed.rewrite.laterMiss,0);
  assert.equal(result.comparable.off.usd,null);
});
