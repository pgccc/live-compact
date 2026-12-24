// Only publish counters, checked phase names and fixed grouping labels.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {arms,label} from "./report-dsh-strategies.mjs";
import {estimate} from "./report-dsh-coding.mjs";
import {editTurns,followups,probePlan} from "./fixed-trajectory.mjs";

const projects=["pricing","queue"], variants=[...arms,"previous"];
const sum=(xs,k)=>xs.reduce((n,x)=>n+Number(x[k]),0);
const dollars=amount=>Number(amount.toFixed(10));
const amount=xs=>dollars(xs.reduce((n,c)=>n+estimate(c),0));
const count=n=>Number.isSafeInteger(n)&&n>=0;
function validateUsage(c){
  for(const k of ["input","cached","uncached","output"])assert.ok(count(c[k]));
  assert.ok(c.input>0 && c.cached+c.uncached===c.input);
  assert.ok(c.usd===null||Number.isFinite(c.usd)&&c.usd>=0);
}
export function inspectFixed(s,project,round,variant){
  assert.ok(projects.includes(project)&&[1,2].includes(round)&&variants.includes(variant));
  assert.equal(s.project,project);assert.equal(s.round,round);assert.equal(s.model,label);
  assert.equal(s.fixed,true);assert.equal(s.window,32000);
  assert.equal(s.arm,variant==="previous"?"balanced":variant);
  assert.equal(s.calls.length,51);assert.equal(s.rows.length,51);
  let cues=0,streak=0,longest=0;
  const rows=s.rows.map((r,turn)=>{
    const c=s.calls[turn];
    validateUsage(c);
    assert.equal(r.turn,turn);assert.equal(c.turn,turn);
    assert.equal(c.action,"answer");assert.equal(typeof c.rejected,"boolean");
    // The model can still propose a call despite tool_choice=none. The
    // bridge blocks it and executes only the checked fixed trajectory.
    if(c.rejected)assert.ok(turn>0&&!r.success,"blocked action cannot pass");
    assert.equal(typeof c.card,"boolean");
    if(turn<14||variant==="off")assert.equal(c.card,false);
    const edit=editTurns.includes(turn),files=edit?(turn===36?[1,2]:[0,1,2]):[];
    const trace=files.flatMap(i=>["read"+i,"write"+i]);
    if(turn===13||edit)trace.push("build");
    assert.deepEqual(r.trace,trace);
    assert.equal(c.step,trace.length);assert.equal(r.step,c.step);
    for(const k of ["syntax","types","after","verified","evidence"])assert.equal(typeof r[k],"boolean");
    for(const k of ["read","changed","passed","failed","cues"])assert.ok(count(r[k]));
    assert.equal(r.read,files.length);
    assert.equal(r.changed,files.length);
    assert.equal(r.passed+r.failed,+(edit||turn===13));
    const proven=edit?r.after&&r.verified&&r.passed===1:turn===13?r.failed===1&&r.syntax&&r.types:true;
    assert.equal(r.evidence,proven);assert.ok(proven,"required trajectory did not execute");
    assert.ok(r.cues<=9&&r.cues>=cues&&r.cues-cues<=1);
    const cue=r.cues>cues;
    if(cue)assert.ok(variant==="balanced"&&followups.includes(turn)&&c.card);
    cues=r.cues;
    if(!turn)assert.equal(typeof r.ready,"boolean");
    else{
      for(const k of ["success","correct","constraint"])assert.equal(typeof r[k],"boolean");
      assert.ok(["valid","invalid-json","ticket","fields"].includes(r.formatStatus));
      assert.equal(r.constraint,r.formatStatus==="valid");
      assert.equal(r.success,r.constraint&&r.correct&&proven);
    }
    const valueError=!!r.constraint&&!r.correct;
    streak=valueError?streak+1:0;
    longest=Math.max(longest,streak);
    return {turn,c,r,cue,valueError};
  });
  assert.equal(s.probes.length,4);
  const phases=probePlan(round);
  for(const [i,c]of s.probes.entries()){
    assert.equal(c.phase,phases[i].phase);
    validateUsage(c);
  }
  return {project,round,variant,rows,longest,probes:s.probes};
}
function usage(calls){
  const priced=calls.filter(c=>c.usd!==null);
  return {requests:calls.length,input:sum(calls,"input"),cached:sum(calls,"cached"),uncached:sum(calls,"uncached"),
    output:sum(calls,"output"),hit:calls.length?sum(calls,"cached")/sum(calls,"input"):null,
    cold:calls.filter(c=>!c.cached).length,estimated:amount(calls),priced:priced.length,
    reported:priced.length===calls.length&&calls.length?dollars(sum(calls,"usd")):null};
}
export function fixedStats(session,off){
  assert.equal(off.variant,"off");assert.equal(session.project,off.project);assert.equal(session.round,off.round);
  const rows=session.rows.slice(1),post=rows.slice(13),x=post[0].c;
  let net=0;
  const curve=post.map(({turn,c})=>{
    net+=estimate(c)-estimate(off.rows[turn].c);
    return {turn,delta:dollars(net)};
  });
  const probes=Object.fromEntries(session.probes.map(c=>[c.phase,usage([c])]));
  return {
    ready:session.rows[0].r.ready,strict:rows.filter(t=>t.r.success).length,
    badValues:rows.filter(t=>t.valueError).map(t=>t.turn),longest:session.longest,
    badFormats:rows.filter(t=>!t.r.constraint).map(t=>t.turn),
    followups:rows.filter(t=>followups.includes(t.turn)&&t.r.success).length,
    cues:rows.filter(t=>t.cue).map(t=>t.turn),
    firstCard:rows.find(t=>t.c.card)?.turn??null,cacheAt14:x.cached,inputAt14:x.input,
    whole:usage(session.rows.map(t=>t.c)),scored:usage(rows.map(t=>t.c)),post:usage(post.map(t=>t.c)),
    stable:curve.find((_,i)=>curve.slice(i).every(p=>p.delta<=0))?.turn??null,
    curve,probes,probeCost:amount(session.probes)
  };
}
export function fixedReport(read){
  const csv=["model,project,round,variant,phase,turn,steps,reads,files,build_pass,build_fail,verified,card,new_cue,format,correct,strict,value_error,blocked_call,input,cached,uncached,output,reported_usd,estimated_usd"];
  const summary={},all=[];
  for(const project of projects)for(const round of [1,2]){
    const group=summary[project]??={};
    let off;
    for(const variant of variants){
      const s=inspectFixed(read(project,round,variant),project,round,variant);
      if(variant==="off")off=s;
      (group[variant]??=[]).push(fixedStats(s,off));
      const append=(phase,turn,fields,c)=>{
        all.push(c);
        csv.push([label,project,round,variant,phase,turn,...fields,c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10)].join(","));
      };
      for(const {r,c,cue,valueError,turn}of s.rows){
        append(turn?"scored":"setup",turn,[c.step,r.read,r.changed,r.passed,r.failed,
          editTurns.includes(turn)?+r.verified:"",+c.card,+cue,turn?r.formatStatus:(r.ready?"ready":"other"),
          turn?+r.correct:"",turn?+r.success:"",turn?+valueError:"",+c.rejected],c);
      }
      for(const c of s.probes)append(c.phase,c.phase==="prime"?13:14,Array(13).fill(""),c);
    }
  }
  return {model:label,summary,all:usage(all),csv:csv.join("\n")+"\n"};
}
export function interferenceReport(read){
  const csv=["model,project,round,variant,turn,origin,blocked_call,card,cues,format,correct,strict,input,cached,uncached,output,reported_usd,estimated_usd"];
  const all=[],results=[];
  for(const project of projects)for(const round of [1,2])for(const variant of ["previous","balanced"]){
    const s=read(project,round,variant);
    assert.ok(s.project===project&&s.round===round&&s.model===label&&s.window===32000);
    assert.ok(s.fixed===true&&s.interference===true&&s.arm==="balanced");
    assert.deepEqual(s.rows.map(r=>r.turn),[0,13,14,15,16,17]);
    assert.deepEqual(s.calls.map(c=>c.turn),[0,13,14,16,17]);
    assert.equal(s.probes.length,0);
    assert.ok(s.rows[1].syntax&&s.rows[1].types&&s.rows[2].verified&&s.rows[2].changed===3);
    assert.deepEqual(s.rows[2].trace,["read0","write0","read1","write1","read2","write2","build"]);
    let recovered=0;
    for(const r of s.rows){
      const c=s.calls.find(call=>call.turn===r.turn);
      assert.ok(count(r.cues)&&r.cues<=3);
      if(r.turn){
        assert.ok(["valid","invalid-json","ticket","fields"].includes(r.formatStatus));
        assert.equal(typeof r.correct,"boolean");
        assert.equal(r.success,r.formatStatus==="valid"&&r.correct&&r.evidence);
      }
      if(r.turn===15){
        assert.ok(r.injected===true&&!c&&r.formatStatus==="valid"&&!r.correct);
      }else{
        assert.ok(!r.injected&&c.action==="answer"&&typeof c.rejected==="boolean");
        if(c.rejected)assert.ok(r.turn>0&&!r.success);
        validateUsage(c);
        assert.equal(c.card,r.turn>=14);
        all.push(c);
        if(r.turn>15&&r.success)recovered++;
      }
      csv.push([label,project,round,variant,r.turn,c?"model":"synthetic",c?+c.rejected:"",c?+c.card:"",r.cues,
        r.turn?r.formatStatus:(r.ready?"ready":"other"),r.turn?+r.correct:"",r.turn?+r.success:"",
        ...(c?[c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10)]:Array(6).fill(""))].join(","));
    }
    results.push({project,round,variant,recovered});
  }
  return {model:label,results,all:usage(all),csv:csv.join("\n")+"\n"};
}

// Keep the first balanced trials available without billing the shared
// controls twice. All fields in the report are already checked scalar values.
export function balancedCsv(csv){
  return csv.trimEnd().split("\n").filter((line,i)=>i===0||line.split(",")[3]==="balanced").join("\n")+"\n";
}

if(import.meta.main){
  const [root,target,...args]=process.argv.slice(2);
  assert.ok(args.every(a=>["--interference","--lean","--balanced-only"].includes(a)));
  const fault=args.includes("--interference");
  const generate=fault?interferenceReport:fixedReport;
  const {csv,...report}=generate((project,round,variant)=>{
    const old=variant==="previous";
    const dir=old?"previous":variant==="balanced"&&args.includes("--lean")?"lean":"current";
    return JSON.parse(readFileSync(join(root,project,dir,(fault?"fault-":"")+round+"-"+(old?"balanced":variant)+".json"),"utf8"));
  });
  if(target)writeFileSync(target,args.includes("--balanced-only")?balancedCsv(csv):csv);
  console.log(JSON.stringify(report,null,2));
}
