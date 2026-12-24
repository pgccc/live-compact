// No source, answers, identifiers, tokens of text or transport details are exported.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {changes,shock} from "./rollback-project.mjs";
import {heavy} from "./recovery-project.mjs";
import {stateTurns} from "./state-project.mjs";
import {inspectFree} from "./report-dsh-free.mjs";
import {arms,label} from "./report-dsh-strategies.mjs";
import {estimate} from "./report-dsh-coding.mjs";
import {stages,audits,follow100,disruptions} from "./long-project.mjs";

const variants=[...arms,"previous"];
const projects=["pricing","queue"];
const bits=["hotPrefix","recoveredPrefix","hotDeferred","cautiousDeferred","compacted","capacityOverride"];
const numbers=["cards","forecastGrowth","forecastReserve","remainingSteps","paybackSteps","fullMissPayback","sustainedSteps",
  "coldReserve","coldRate","prefixRisk","futureRatio","cacheRatio","total","warmTokens","expectedNetTokens","preservedTokens"];
const valid=n=>Number.isSafeInteger(n)&&n>=0;
const bit=n=>n==null?"":+n;
const strict=t=>t.success&&!t.group.at(-1).rejected;
const valueError=t=>t.constraint&&!t.correct&&!t.group.at(-1).rejected;
const input=c=>50*c.uncached+c.cached;
const sum=(items,fn)=>items.reduce((n,i)=>n+Number(fn(i)),0);
const usd=ticks=>Number((ticks*3e-9).toFixed(10));
const cost=c=>input(c)+200*c.output;
export function artifactKind(turn,deep=false){
  const index=audits.indexOf(turn);
  if(deep&&index>=0)return index%2?"diagnostics":"handwritten";
  return index<0?"":["log","source","compiler"][index%3];
}
export function inspectLong(raw,p,r,v,renew=false,evolution=false,deep=false,state=false,rollback=false,recovery=false){
  assert.equal(raw.state??false,state);
  assert.equal(raw.rollback??false,rollback);
  assert.equal(raw.recovery??false,recovery);
  assert.ok(!recovery||rollback&&!raw.interrupt);
  assert.ok(!rollback||state);
  assert.ok(!state||deep&&renew&&evolution);
  const s=inspectFree(raw,p,r,renew&&!state&&v==="previous"?"balanced":v,true,evolution,deep);
  let cards=0,batches=0;
  for(const t of s.turns){
    for(const c of t.group){
      assert.ok(valid(c.notices));
      if(state){
        const limit=stateTurns.includes(t.turn)||recovery&&heavy.includes(t.turn)?2400:1200;
        if(recovery){
          assert.equal(typeof c.bindingCue,"boolean");
          assert.equal(typeof c.hostLimit,"boolean");
          // The first recovery run copied the older cap into the counters.
          // Keep that raw value separately. The request and classifier both
          // used 2400 for the predeclared rollback turns.
          assert.ok(c.limit===limit||heavy.includes(t.turn)&&c.limit===1200);
          assert.ok(c.output<=limit);
        }else assert.equal(c.limit,limit);
        assert.equal(typeof c.stateHint,"boolean");
        assert.ok(!c.stateHint||(stateTurns.includes(t.turn)||rollback&&[...changes,94].includes(t.turn))&&!c.step&&["auto","balanced"].includes(v));
        if(rollback){
          assert.equal(c.shock,!c.step&&shock(r,t.turn));
          assert.equal(typeof c.formatCue,"boolean");
          if(c.stateHint)assert.ok(c.formatCue);
          if(c.action==="empty")assert.ok(recovery&&c.delivery==="empty"&&c.input===0&&c.output===0);
          else if(c.action!=="answer"||!t.turn)assert.equal(c.delivery,"");
          else if(c.rejected)assert.equal(c.delivery,"tool");
          else if(t.formatStatus==="valid")assert.equal(c.delivery,"valid");
          else if(t.formatStatus!=="invalid-json")assert.equal(c.delivery,"schema");
          else if(c.output>=limit)assert.equal(c.delivery,"limit");
          else assert.ok(["empty","fence","object","other"].includes(c.delivery));
        }
      }
      if(c.forecast){
        const f=c.forecast;
        for(const k of bits)if(f[k]!=null)assert.equal(typeof f[k],"boolean");
        for(const k of ["coldReserve","sustainedSteps"])if(f[k]!=null)assert.ok(valid(f[k]));
        if(f.coldRate!=null)assert.ok(Number.isFinite(f.coldRate)&&f.coldRate>=0&&f.coldRate<=1);
        assert.ok(valid(f.cards)&&f.cards>=cards);
        assert.equal(f.cards>cards,f.compacted);
        for(const k of ["freshLog","pairPreserved","repeatDeferred"])if(f[k]!=null)assert.equal(typeof f[k],"boolean");
        if(f.freshLog){
          assert.ok(renew&&(state||v!=="previous")&&f.compacted&&f.pairPreserved&&f.warmTokens===0);
          assert.ok(batches>0&&f.cards===cards+1&&audits.includes(t.turn));
          assert.equal(t.group[t.group.indexOf(c)-1]?.action,"read");
        }
        if(f.pairPreserved)assert.ok(f.freshLog);
        if(evolution&&f.freshLog){
          if(deep){
            const kinds=artifactKind(t.turn,true)==="diagnostics"?["mixed"]:["focus","code"];
            assert.ok(kinds.includes(f.encoding));
            if(s.arm==="conservative")assert.notEqual(f.encoding,"focus");
          }else assert.equal(f.encoding,artifactKind(t.turn));
          assert.ok(valid(f.encodedRows)&&f.encodedRows>=(deep?1:32));
        }else assert.ok(f.encoding==null&&f.encodedRows==null);
        if(f.repeatDeferred)assert.ok(batches>0&&f.waiting&&!f.compacted);
        if(f.compacted)batches++;
        if(f.recoveredPrefix)assert.ok(f.hotPrefix&&f.coldRate>0);
        cards=f.cards;
      }
      assert.equal(c.card,cards>0);
      c.batches=batches;
    }
    t.batches=batches;
    if(v!=="off")assert.equal(t.cuts,cards);
  }
  return s;
}
function usage(calls){
  const total=sum(calls,c=>c.input),cached=sum(calls,c=>c.cached);
  return {requests:calls.length,input:total,cached,uncached:total-cached,output:sum(calls,c=>c.output),
    estimated:usd(sum(calls,cost)),hit:total?cached/total:null,zero:calls.filter(c=>!c.cached).length};
}
// Payback from each cut to session end includes later cuts. Also report
// whether it recovered before the next batch, without double billing calls.
export function cutCurves(s,off){
  assert.equal(s.project,off.project);
  assert.equal(s.round,off.round);
  assert.equal(off.arm,"off");
  const cuts=s.calls.filter(c=>c.forecast?.compacted);
  return cuts.map((c,i)=>{
    const next=cuts[i+1]?.turn??101;
    let delta=0,fees=0,requests=0;
    const curve=s.turns.slice(c.turn).map(t=>{
      const peer=off.turns[t.turn].group;
      delta+=sum(t.group,input)-sum(peer,input);
      fees+=sum(t.group,cost)-sum(peer,cost);
      requests+=t.group.length-(t.turn===c.turn?c.step:0);
      return {turn:t.turn,requests,delta,fees};
    });
    const stable=(key,end=101)=>{
      const range=curve.filter(t=>t.turn<end);
      return range.find((_,j)=>range.slice(j).every(t=>t[key]<=0));
    };
    const until=stable("fees",next);
    const interval=curve.filter(t=>t.turn<next).at(-1);
    // The closest counterfactual for a fresh fold is the change between a
    // matched read call and its immediately following, metered result.
    const ours=s.turns[c.turn],peer=off.turns[c.turn];
    const sameRead=c.forecast.freshLog && ours.evidence && peer.evidence &&
      c.step===1 && ours.group[0].action==="read" && peer.group[0].action==="read" && peer.group[1];
    const progress=sameRead ? {
      cacheKept:Math.min(ours.group[0].input,c.cached),
      priorInput:ours.group[0].input,
      growth:c.input-ours.group[0].input,offGrowth:peer.group[1].input-peer.group[0].input,
      inputDelta:usd(input(c)-input(peer.group[1]))
    }:null;
    return {turn:c.turn,step:c.step,input:c.input,cached:c.cached,uncached:c.uncached,progress,
      intervalEnd:interval?.turn??null,intervalDelta:interval?usd(interval.fees):null,
      horizons:[5,10,20].map(n=>curve.length>=n?usd(curve[n-1].fees):null),
      fresh:c.forecast.freshLog===true,firstCostDelta:usd(curve[0].fees),
      feeBeforeNext:until?.turn??null,remainingTurns:curve.length,estimated:c.forecast.sustainedSteps??null,
      first:curve.find(t=>t.delta<=0)?.requests??null,stable:stable("delta")?.requests??null,
      beforeNext:stable("delta",next)?.requests??null,totalStable:stable("fees")?.turn??null,
      terminal:usd(fees)};
  });
}
function summarize(s,off){
  const calls=s.calls.filter(c=>c.turn),turns=s.turns.slice(1);
  const checks=turns.filter(t=>stages.has(t.turn)),post=turns.filter(t=>t.batches>=2);
  const batch=turns.filter(t=>t.group.some(c=>c.forecast?.compacted));
  let streak=0,longest=0;
  for(const t of turns){streak=valueError(t)?streak+1:0;longest=Math.max(streak,longest);}
  return {bill:usage(s.calls),scored:usage(calls),ready:s.turns[0].ready,
    strict:sum(turns,strict),failed:turns.filter(t=>!strict(t)).map(t=>t.turn),longest,
    afterSecond:sum(post,strict),afterSecondN:post.length,
    edits:sum(checks,t=>t.evidence),audit:sum(turns,t=>t.inspected),
    follow:sum(turns.filter(t=>follow100.includes(t.turn)),strict),
    noBuild:checks.filter(t=>t.changed&&t.group.findLast(c=>["write","bash"].includes(c.action))?.action==="write").length,
    postCutQuestions:sum(batch,t=>t.turn<100&&strict(s.turns[t.turn+1])),
    cards:s.turns.at(-1).cuts??0,batches:calls.at(-1).batches,cuts:cutCurves(s,off)};
}
// A result can be attributed to the requested file only if a single read
// supplied the requested evidence. Keep omissions in the main denominator.
export function artifactMetrics(s,off,deep=false){
  const pair=t=>{
    if(!t.inspected||t.group.filter(c=>c.action==="read").length!==1)return;
    const i=t.group.findIndex(c=>c.action==="read");
    const before=t.group[i],after=t.group[i+1];
    if(!after)return;
    return {growth:after.input-before.input,readUSD:usd(input(after)),uncached:after.uncached,
      prior:before.input,kept:Math.min(before.input,after.cached)};
  };
  return audits.map(turn=>{
    const own=s.turns[turn],base=off.turns[turn],a=pair(own),b=pair(base);
    const folded=own.group.filter(c=>c.forecast?.freshLog);
    return {turn,kind:artifactKind(turn,deep),folded:folded.length,
      verified:own.inspected,strict:strict(own),changedHistory:own.group.some(c=>c.forecast?.compacted&&!c.forecast?.freshLog),
      inputUSD:usd(sum(own.group,input)),totalUSD:usd(sum(own.group,cost)),
      baselineUSD:usd(sum(base.group,cost)),growth:a?.growth,offGrowth:b?.growth,
      comparable:!!(a&&b),readUSD:a?.readUSD,offReadUSD:b?.readUSD,
      uncached:a?.uncached,offUncached:b?.uncached,prior:a?.prior,kept:a?.kept};
  });
}
export function artifactCsv(summary,deep=false){
  const lines=["model,project,round,variant,turn,kind,folds,verified,strict,history_cut,turn_input_usd,turn_usd,off_turn_usd,comparable,read_growth,off_growth,read_input_usd,off_read_input_usd,uncached,off_uncached,prior_input,cache_kept"];
  for(const p of projects)for(const v of variants)for(const [i,s] of summary[p][v].entries()){
    for(const a of s.artifacts){
      assert.ok(audits.includes(a.turn)&&a.kind===artifactKind(a.turn,deep));
      const row=[label,p,i+1,v,a.turn,a.kind,a.folded,+a.verified,+a.strict,+a.changedHistory,a.inputUSD,a.totalUSD,a.baselineUSD,
        +a.comparable,a.growth,a.offGrowth,a.readUSD,a.offReadUSD,a.uncached,a.offUncached,a.prior,a.kept];
      assert.ok(row.slice(6).every(n=>n==null||Number.isFinite(n)));
      lines.push(row.join(","));
    }
  }
  return lines.join("\n")+"\n";
}
export function longReport(read,renew=false,evolution=false,deep=false,state=false,rollback=false,recovery=false){
  const summary={};
  const headers=["model","project","round","variant","turn","step","action","rejected","new_prefix","batches","notices","build_cues",
    "input","cached","uncached","output","reported_usd","estimated_usd","format","correct","evidence","strict","value_error",
    "changed_files","passed_builds","failed_builds","verified","log_read",...bits,...numbers,...(renew?["fresh_log","pair_preserved","repeat_deferred"]:[]),
    ...(evolution?["artifact","encoding","encoded_rows","pinned","dependency_verified"]:[]),...(state?["max_output","state_hint"]:[]),...(rollback?["forced_cold","format_cue","delivery"]:[]),...(recovery?["recorded_limit","host_2400","binding_cue"]:[])];
  const csv=[headers.join(",")];
  const all=[];
  for(const p of projects)for(const r of [1,2]){
    let off;
    const stats=summary[p]??={};
    for(const v of variants){
      const session=inspectLong(read(p,r,v),p,r,v,renew,evolution,deep,state,rollback,recovery);
      if(v==="off")off=session;
      const result=summarize(session,off);
      if(evolution)result.artifacts=artifactMetrics(session,off,deep);
      (stats[v]??=[]).push(result);
      for(const t of session.turns)for(const c of t.group){
        const details=c.action==="answer"?[t.turn?t.formatStatus:t.ready?"ready":"other",bit(t.correct),t.turn?+t.evidence:"",
          t.turn?+strict(t):"",t.turn?+valueError(t):"",t.changed,t.passed,t.failed,
          stages.has(t.turn)?+t.verified:"",audits.includes(t.turn)?+t.inspected:""]:Array(10).fill("");
        const row=[label,p,r,v,t.turn,c.step,c.action==="bash"?"build":c.action,+c.rejected,
          +((r===1&&disruptions.includes(t.turn)||rollback&&c.shock)&&!c.step),c.batches,c.notices,c.cues,
          c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10),...details,
          ...bits.map(k=>bit(c.forecast?.[k])),...numbers.map(k=>c.forecast?.[k]??""),
          ...(renew?[bit(c.forecast?.freshLog),bit(c.forecast?.pairPreserved),bit(c.forecast?.repeatDeferred)]:[]),
          ...(evolution?[artifactKind(t.turn,deep),c.forecast?.encoding??"",c.forecast?.encodedRows??"",+c.pin,
            c.action==="answer"&&[60,80].includes(t.turn)?+t.dependency:""]:[]),...(state?[recovery&&heavy.includes(t.turn)?2400:c.limit,+c.stateHint]:[]),...(rollback?[+c.shock,+c.formatCue,c.delivery]:[]),...(recovery?[c.limit,+c.hostLimit,+c.bindingCue]:[])];
        assert.equal(row.length,headers.length);
        all.push(c);csv.push(row.join(","));
      }
    }
  }
  return {model:label,summary,all:usage(all),priced:sum(all,c=>c.usd!==null),csv:csv.join("\n")+"\n"};
}
// The recovery correction was exercised again on all deliberately cold
// adaptive groups. Conservative scheduling changed for both temperature arms.
const retested=(i,v)=>v==="conservative"||i===1&&["auto","balanced"].includes(v);
export function pilotCsv(csv){
  return csv.trimEnd().split("\n").filter((line,n)=>{
    if(!n)return true;
    const columns=line.split(",");
    return retested(Number(columns[2]),columns[3]);
  }).join("\n")+"\n";
}
export function cutCsv(summary){
  const lines=["model,project,round,variant,batch,method,turn,step,input,cached,uncached,forecast_requests,stable_input_requests,stable_total_turn,stable_before_next_turn,first_usd,through_5_usd,through_10_usd,through_20_usd,interval_end,interval_usd,through_100_usd,preceding_input,cache_kept,read_growth,off_read_growth,read_input_usd_delta"];
  for(const p of projects)for(const v of variants)for(const [i,session] of summary[p][v].entries()){
    for(const [b,cut]of session.cuts.entries()){
      const m=cut.progress;
      const values=[label,p,i+1,v,b+1,cut.fresh?"fresh":"rewrite",cut.turn,cut.step,cut.input,cut.cached,cut.uncached,
        cut.estimated,cut.stable,cut.totalStable,cut.feeBeforeNext,cut.firstCostDelta,...cut.horizons,cut.intervalEnd,cut.intervalDelta,
        cut.terminal,m?.priorInput,m?.cacheKept,m?.growth,m?.offGrowth,m?.inputDelta];
      assert.ok(values.slice(6).every(x=>x==null||Number.isFinite(x)));
      lines.push(values.join(","));
    }
  }
  return lines.join("\n")+"\n";
}

export function autoRows(csv){
  return csv.trimEnd().split("\n").filter((line,i)=>!i||line.split(",")[3]==="auto").join("\n")+"\n";
}
if(import.meta.main){
  const [root,target,mode,cutTarget,artifactTarget]=process.argv.slice(2);
  assert.ok(!mode||["--guard","--pilot","--window","--intermediate","--renew","--evolution","--linked","--before-link","--deep"].includes(mode));
  const deep=mode==="--deep";
  const evolution=deep||["--evolution","--linked","--before-link"].includes(mode),renew=mode==="--renew"||evolution;
  const {csv,...result}=longReport((p,i,v)=>{
    const old=v==="previous";
    const revised=mode==="--guard"||mode==="--window"||mode==="--intermediate";
    const group=old?"previous":mode==="--linked"&&v==="auto"?"linked":mode==="--window"&&v==="conservative"?"window":
      revised&&retested(i,v)?"guard":"current";
    return JSON.parse(readFileSync(join(root,p,group,i+"-"+(old?(renew?"balanced":"conservative"):v)+".json"),"utf8"));
  },renew,evolution,deep);
  const evidence=mode==="--before-link"?autoRows(csv):mode==="--pilot"?pilotCsv(csv):mode==="--intermediate"?
    csv.trimEnd().split("\n").filter((s,i)=>!i||s.split(",")[3]==="conservative").join("\n")+"\n":csv;
  if(target)writeFileSync(target,evidence);
  const choose=mode==="--before-link"?autoRows:text=>text;
  if(cutTarget)writeFileSync(cutTarget,choose(cutCsv(result.summary)));
  if(evolution&&artifactTarget)writeFileSync(artifactTarget,choose(artifactCsv(result.summary,deep)));
  console.log(JSON.stringify(result,null,2));
}
