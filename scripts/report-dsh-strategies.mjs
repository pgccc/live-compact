// Offline. Only allowlisted scores and counters reach the public evidence.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { design } from "./dsh-strategy-ab.mjs";

export const arms = ["off","auto","conservative","balanced","economy"];
export const label = "DeepSeek-V4.1-Flash";
const sum = (rows, key) => rows.reduce((n,r) => n + Number(r[key]),0);
const costs = rows => !rows.length || rows.some(r=>r.usd===null) ? null : +(sum(rows,"usd")).toFixed(10);
function usage(rows) {
  const input=sum(rows,"input"), cached=sum(rows,"cached");
  const covered=rows.filter(r=>r.usd!==null);
  return {input,cached,uncached:input-cached,hit:input?cached/input:null,
    coveredUSD:covered.length?costs(covered):null,
    output:sum(rows,"output"),usd:costs(rows),priced:rows.filter(r=>r.usd!==null).length};
}
function delta(a,b) {return a===null || b===null?null:+(a-b).toFixed(10);}
// Reprice every arm with the same reference rates. Never combine estimates
// with reported amounts, even where only a few responses lack a charge.
export function referenceCosts(result, rates) {
  const {input,cached,output}=rates;
  assert.ok([input,cached,output].every(n=>Number.isFinite(n)&&n>=0) && input>0 && cached<=input);
  const quote=u=>+( (u.uncached*input + u.cached*cached + u.output*output)/1e6 ).toFixed(10);
  return {usdPerMillion:{input,cached,output},estimates:Object.fromEntries(arms.map(arm=>{
    const stats=result.byArm[arm];
    return [arm,{all:quote(stats.all),scored:quote(stats.jobs),firstHalf:quote(stats.firstHalf),
      secondHalf:quote(stats.secondHalf),warmup:quote(stats.warm)}];
  }))};
}
export function summarize(sessions) {
  const all=sessions.flatMap(s=>s.rows);
  const jobs=all.filter(r=>r.turn>0);
  const compressed=sessions.filter(s=>s.rows.some(r=>r.hasCard));
  const first=jobs.filter(r=>r.turn===1);
  const rest=jobs.filter(r=>r.turn>=2);
  const end=sessions.map(s=>s.rows.at(-1));
  const evidence=jobs.filter(r=>r.visible!=null);
  const recovered=evidence.filter(r=>r.recovered);
  const length=Math.max(0,...sessions.map(s=>s.rows.length-1));
  return {
    sessions:sessions.length, compressed:compressed.length, turns:jobs.length,
    done:sum(jobs,"done"), correct:sum(jobs,"correct"), constraints:sum(jobs,"constraint"),
    complete:sessions.filter(s=>s.rows.slice(1).every(r=>r.done)).length,
    exact:{asked:evidence.length,visible:sum(evidence,"visible"),recovered:recovered.length,
      recoveredCorrect:sum(recovered,"correct"),recoveredDelivered:sum(recovered,"done")},
    validJson:jobs.filter(r=>r.validJson).length, ticketOK:jobs.filter(r=>r.ticketOK).length,
    firstHalf:usage(jobs.filter(r=>r.turn<=6)), secondHalf:usage(jobs.filter(r=>r.turn>6)),
    probes:Array.from({length},(_,i)=>sum(jobs.filter(r=>r.turn===i+1),"done")),
    warm:usage(all.filter(r=>r.turn===0)), ready:sum(all.filter(r=>r.turn===0),"ready"),
    first:usage(first), rest:usage(rest), jobs:usage(jobs), all:usage(all),
    cardTurns:sum(jobs,"hasCard"), recall:end.reduce((n,r)=>n+(r.recall??0),0),
    recallRounds:jobs.filter(r=>r.inserted>0).length,
    recallCorrect:jobs.filter(r=>r.inserted>0&&r.done).length,
  };
}
export function report(sessions) {
  assert.equal(sessions.length,design.length*arms.length,"incomplete experiment");
  const count=sessions[0].rows.length;
  assert.ok(count===7||count===13,"invalid turn count");
  const extended=count===13;
  const trackHints=extended && sessions.some(s=>s.rows.some(r=>r.hintCount!==undefined));
  const windows=new Map();
  const ordered=design.flatMap((order,i)=>order.map((arm,pos)=>{
    const matched=sessions.filter(s=>s.round===i+1&&s.arm===arm);
    assert.equal(matched.length,1,"duplicate or missing arm");
    const session=matched[0];
    assert.equal(session.model,label);
    assert.equal(session.rows.length,count);
    if(extended) {
      assert.ok(Number.isSafeInteger(session.window)&&session.window>0);
      if(!windows.has(i))windows.set(i,session.window);
      assert.equal(session.window,windows.get(i),"window changed within round");
    }
    let recall=0;
    const rows=session.rows.map((row,turn)=>{
      assert.equal(row.turn,turn);
      for(const k of ["input","cached","uncached","output"])assert.ok(Number.isSafeInteger(row[k])&&row[k]>=0);
      assert.equal(row.input,row.cached+row.uncached);
      assert.ok(row.usd===null||Number.isFinite(row.usd)&&row.usd>=0);
      assert.equal(typeof row.hasCard,"boolean");
      if(!turn || arm==="off") assert.equal(row.hasCard,false);
      if(extended) {
        if(trackHints) {
          assert.ok(Number.isSafeInteger(row.hintCount) && row.hintCount>=0);
          assert.equal(row.formatHint,row.hintCount>0);
        }
        for(const k of ["formatHint","validJson","ticketOK"]) assert.equal(typeof row[k],"boolean");
        for(const k of ["visible","recovered"]) {
          if([4,7,11].includes(turn)) assert.equal(typeof row[k],"boolean");
          else assert.equal(row[k],null);
        }
        if(row.recovered)assert.ok(row.visible);
        if(row.done)assert.ok(row.validJson&&row.ticketOK);
        for(const k of ["payback","horizon"]) if(row[k]!=null) assert.ok(Number.isSafeInteger(row[k])&&row[k]>0);
      }
      if(turn) {
        for(const k of ["done","correct","constraint"])assert.equal(typeof row[k],"boolean");
        assert.equal(row.done,row.correct&&row.constraint);
      }else assert.equal(typeof row.ready,"boolean");
      const inserted=(row.recall??0)-recall;
      assert.ok(Number.isSafeInteger(inserted)&&inserted>=0);
      recall+=inserted;
      return {...row,inserted};
    });
    return {round:i+1,order:pos+1,arm,rows,window:session.window};
  }));
  const stability=Object.fromEntries(arms.map(arm=>{
    const subset=ordered.filter(s=>s.arm===arm);
    const failures=[];
    let longest=0, repairs=0, nextValid=0, usingHint=0;
    for(const {round,rows} of subset) {
      let streak=0;
      for(const r of rows.slice(1)){
        const previous=rows[r.turn-1];
        if (r.turn===1 && r.formatHint)usingHint++;
        if(r.turn>1 && !previous.constraint){
          repairs++;
          if(r.constraint)nextValid++;
        }
        streak=r.constraint?0:streak+1;
        longest=Math.max(longest,streak);
        if(!r.constraint)failures.push({round,turn:r.turn});
      }
    }
    return [arm,{longest,failures,repairs,nextValid,usingHint}];
  }));
  const byArm=Object.fromEntries(arms.map(arm=>[arm,summarize(ordered.filter(s=>s.arm===arm))]));
  // Identical round/turn keys across all arms. A missing amount excludes only
  // that matched set from cost comparisons, never from the correctness sample.
  const matched=new Set();
  for(const s of ordered) for(const r of s.rows) {
    if (r.turn && ordered.every(o=>o.round!==s.round || o.rows[r.turn].usd!==null))
      matched.add(s.round+"."+r.turn);
  }
  const comparable=Object.fromEntries(arms.map(arm=>[arm,usage(ordered.filter(s=>s.arm===arm)
    .flatMap(s=>s.rows.filter(r=>matched.has(s.round+"."+r.turn))))]));
  const pairs=ordered.map(s=>{
    const base=ordered.find(x=>x.arm==="off"&&x.round===s.round);
    const result=summarize([s]), off=summarize([base]);
    const cumulativeUSD=s.rows.slice(1).map((_,i)=>delta(costs(s.rows.slice(1,i+2)),costs(base.rows.slice(1,i+2))));
    const firstCut=s.rows.findIndex(r=>r.hasCard);
    const rewrite=firstCut>0 ? {
      turn:firstCut, before:usage([s.rows[firstCut-1]]), at:usage([s.rows[firstCut]]),
      control:usage([base.rows[firstCut]]), after:usage(s.rows.slice(firstCut+1)),
      addedMiss:s.rows[firstCut].uncached-base.rows[firstCut].uncached,
      laterMiss:s.rows.slice(firstCut+1).reduce((n,r)=>n+r.uncached-base.rows[r.turn].uncached,0),
    } : null;
    const breakEven=firstCut>0 ? cumulativeUSD.findIndex((v,i)=>i>=firstCut-1&&v!==null&&v<=0)+1 : 0;
    return {round:s.round,order:s.order,arm:s.arm,window:s.window,compressed:result.compressed,
      cumulativeUSD,rewrite,firstCut:firstCut>0?firstCut:null,breakEven:breakEven||null,
      ...result.jobs,done:result.done,correct:result.correct,constraints:result.constraints,
      firstMissDelta:result.first.uncached-off.first.uncached,
      uncachedDelta:result.jobs.uncached-off.jobs.uncached,
      inputAvoided:off.jobs.input-result.jobs.input, usdDelta:delta(result.jobs.usd,off.jobs.usd),
      allUSD:result.all.usd,recall:result.recall};
  });
  const csv=["model,round,order,strategy,turn,card,inserted_tokens,input,cached,uncached,output,reported_usd,correct,contract,done,ready"];
  if(extended)csv[0]+=",window,target_visible,target_in_recall,valid_json,ticket_ok,format_hint,payback_requests,horizon";
  const flag=x=>x==null?"":Number(x);
  if(trackHints)csv[0]+=",visible_hint_count";
  for(const s of ordered) for(const r of s.rows) csv.push([label,s.round,s.order,s.arm,r.turn,+r.hasCard,r.inserted,
    r.input,r.cached,r.uncached,r.output,r.usd===null?"":r.usd.toFixed(10),
    ...["correct","constraint","done"].map(k=>r.turn?+r[k]:""),r.turn?"":+r.ready,
    ...(extended?[s.window,flag(r.visible),flag(r.recovered),r.turn?+r.validJson:"",r.turn?+r.ticketOK:"",
      +r.formatHint,r.payback??"",r.horizon??""]:[]),...(trackHints?[r.hintCount]:[])].join(","));
  const groups = {
    compressed:summarize(ordered.filter(s=>s.rows.some(row=>row.hasCard))),
    retained:summarize(ordered.filter(s=>s.arm!=="off" && !s.rows.some(row=>row.hasCard))),
    control:byArm.off,
  };
  const failures = ordered.flatMap(s=>s.rows.filter(row=>row.turn && !row.done)
    .map(({turn,correct,constraint,inserted})=>({arm:s.arm,round:s.round,turn,correct,constraint,inserted})));
  return {model:label,byArm,stability,comparable,pairs,groups,failures,total:summarize(ordered),csv:csv.join("\n")+"\n"};
}
if(import.meta.main) {
  const [dir,csvPath,reference]=process.argv.slice(2);
  const sessions=design.flatMap((order,i)=>order.map(arm=>JSON.parse(readFileSync(join(dir,(i+1)+"-"+arm+".json"),"utf8"))));
  const {csv,...result}=report(sessions);
  if(reference) {
    const parts=reference.split(",");
    assert.ok(parts.length===3 && parts.every(value=>value.trim()),"Expected input,cached,output in USD per million");
    const [input,cached,output]=parts.map(Number);
    result.reference=referenceCosts(result,{input,cached,output});
  }
  if(csvPath) writeFileSync(csvPath,csv);
  console.log(JSON.stringify(result,null,2));
}
