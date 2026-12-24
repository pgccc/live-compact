// No raw dialogue, generated source, absolute path or routing metadata in exports.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stages } from "./dsh-coding.mjs";
import { arms, label } from "./report-dsh-strategies.mjs";

const sum=(rows,k)=>rows.reduce((n,r)=>n+(+r[k]||0),0);
const usd=n=>+n.toFixed(10);
const amount=rows=>!rows.length||rows.some(r=>r.usd==null)?null:usd(sum(rows,"usd"));
const number=n=>Number.isSafeInteger(n)&&n>=0;
const yes=b=>b==null?"":Number(b);
export function estimate(c) {
  return (c.uncached*.15+c.cached*.003+c.output*.6)/1e6;
}
function totals(rows) {
  const priced=rows.filter(r=>r.usd!=null);
  return {requests:rows.length,input:sum(rows,"input"),cached:sum(rows,"cached"),
    uncached:sum(rows,"uncached"),output:sum(rows,"output"),estimated:usd(sum(rows,"estimate")),
    priced:priced.length,reported:amount(rows),reportedSubtotal:amount(priced)};
}

export function validate(run) {
  const {model,arm,round,window,rows,calls}=run;
  assert.ok(model===label&&arms.includes(arm)&&[1,2].includes(round)&&number(window)&&window>0);
  if(run.native) assert.equal(run.protocol,"functions-v2","unverified tool transport");
  assert.equal(rows.length,31,"missing turns");
  let index=0;
  const turns=rows.map((r,turn)=>{
    assert.equal(turn,r.turn);
    assert.ok(number(r.step)&&r.step<=6);
    for(const k of ["stageWrites","builds","failed","passed"])assert.ok(number(r[k]));
    for(const k of ["read","delivered","evidence","syntax"])assert.equal(typeof r[k],"boolean");
    for(const k of ["payback","plan","cuts"])if(r[k]!=null)assert.ok(number(r[k]));
    assert.ok(r.override==null||typeof r.override==="boolean");
    const group=calls.slice(index,index+r.step+1);
    index+=group.length;
    assert.equal(group.length,r.step+1);
    for(const [i,c] of group.entries()){
      assert.equal(c.turn,turn);assert.equal(c.step,i);
      assert.equal(typeof c.card,"boolean");
      if(!turn||arm==="off")assert.equal(c.card,false);
      assert.ok([c.input,c.cached,c.uncached,c.output].every(number));
      assert.equal(c.input,c.cached+c.uncached);
      assert.ok(c.usd===null||Number.isFinite(c.usd)&&c.usd>=0);
      assert.ok(i===r.step?c.action==="answer":["read","write","build"].includes(c.action));
      if(run.native) assert.equal(typeof c.functionCall,"boolean");
      c.estimate=estimate(c);
    }
    assert.equal(group.filter(c=>c.action==="build").length,r.builds);
    assert.equal(r.failed+r.passed,r.builds);
    assert.ok(r.stageWrites<=group.filter(c=>c.action==="write").length);
    const code=stages.includes(turn);
    if(!code) assert.equal(r.checked,null);
    else assert.equal(typeof r.checked,"boolean");
    const evidence=code?r.stageWrites>0&&r.passed>0&&r.checked:turn===13?r.syntax&&r.failed>0:true;
    assert.equal(r.evidence,evidence);
    if(turn){
      for(const k of ["correct","constraint","done","success"])assert.equal(typeof r[k],"boolean");
      assert.equal(r.done,r.correct&&r.constraint);
      assert.equal(r.success,r.done&&evidence);
    }else assert.equal(typeof r.ready,"boolean");
    return {...r,...totals(group),card:group.some(c=>c.card),group};
  });
  assert.equal(index,calls.length);
  return {...run,turns};
}

// Compare from the exact request that first carries a card. For extra tool
// calls the uncompressed peer may have no matching step, so align by user
// turn for cumulative spend and retain separate per-request measurements.
export function pair(run,off) {
  assert.equal(run.window,off.window);assert.equal(run.round,off.round);
  const first=run.calls.find(c=>c.card);
  const jobs=run.turns.slice(1);
  const before=off.turns.slice(1);
  let diff=0,reported=0,complete=true;
  const curve=[];
  if(first)for(let i=first.turn-1;i<jobs.length;i++){
    diff+=jobs[i].estimated-before[i].estimated;
    if(jobs[i].reported===null||before[i].reported===null)complete=false;
    if(complete)reported+=jobs[i].reported-before[i].reported;
    curve.push({turn:i+1,estimate:usd(diff),reported:complete?usd(reported):null});
  }
  const stable=curve.find((_,i)=>curve.slice(i).every(v=>v.estimate<=0));
  return {round:run.round,arm:run.arm,window:run.window,
    done:sum(jobs,"success"),contract:sum(jobs,"constraint"),syntax:jobs[12].evidence,
    edits:sum(jobs,"stageWrites"),verified:stages.filter(i=>run.turns[i].evidence).length,
    warm:totals(run.turns[0].group),whole:totals(run.calls),scored:totals(run.calls.filter(c=>c.turn)),
    cut:first?.turn??null,step:first?.step??null,firstCached:first?.cached??null,
    firstMiss:first?.uncached??null,firstPayback:first?run.turns[first.turn].payback??null:null,
    override:first?run.turns[first.turn].override??false:false,
    candidates:first?run.turns[first.turn].plan??null:null,
    breakEven:curve.find(x=>x.estimate<=0)?.turn??null,stable:stable?.turn??null,
    excess:curve.at(-1)?.estimate??null,curve};
}
export function report(sessions,previous) {
  const native=sessions[0]?.native===true;
  const rounds=native?[1]:[1,2];
  assert.equal(sessions.length,arms.length*rounds.length);
  assert.equal(previous.length,rounds.length);
  assert.ok([...sessions,...previous].every(x=>!!x.native===native),"mixed tool protocols");
  const list=sessions.map(validate),old=previous.map(validate);
  const unique=(rows,r,arm)=>{
    const matches=rows.filter(x=>x.round===r&&x.arm===arm);
    assert.equal(matches.length,1,"duplicate or missing session");
    return matches[0];
  };
  const csv=["model,round,version,strategy,window,turn,step,action,card,input,cached,uncached,output,reported_usd,estimated_usd,format_hint,contract,correct,success,write_verified,builds,failed_builds,passed_builds,syntax_failure_seen,hidden_tests,cut_candidates,payback_steps,capacity_override"];
  if(native)csv[0]+=",function_call";
  const stats=[];
  for(const round of rounds){
    const control=unique(list,round,"off");
    for(const arm of [...arms,"previous"]){
      const earlier=arm==="previous";
      const s=earlier?unique(old,round,"balanced"):unique(list,round,arm);
      stats.push({...pair(s,control),version:earlier?"previous":"current"});
      for(const t of s.turns)for(const c of t.group) {
        const final=c.action==="answer";
        csv.push([label,round,earlier?"previous":"current",s.arm,s.window,c.turn,c.step,c.action,+c.card,
          c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",c.estimate.toFixed(10),
          ...(final?[+t.delivered,yes(t.constraint),yes(t.correct),yes(t.success),t.stageWrites,t.builds,t.failed,t.passed,
            +t.syntax,yes(t.checked),t.plan??"",t.payback??"",yes(t.override)]:Array(13).fill("")),...(native?[+c.functionCall]:[])].join(","));
      }
    }
  }
  return {csv:csv.join("\n")+"\n",model:label,native,stats,
    primary:totals(list.flatMap(s=>s.calls)),previous:totals(old.flatMap(s=>s.calls))};
}
if(import.meta.main){
  const [root,file]=process.argv.slice(2);
  const load=(dir,r,arm)=>JSON.parse(readFileSync(join(root,dir,r+"-"+arm+".json"),"utf8"));
  const rounds=load("results",1,"off").native?[1]:[1,2];
  const {csv,...result}=report(rounds.flatMap(r=>arms.map(a=>load("results",r,a))),rounds.map(r=>load("previous",r,"balanced")));
  if(file)writeFileSync(file,csv);
  console.log(JSON.stringify(result,null,2));
}
