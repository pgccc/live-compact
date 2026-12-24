// Aggregate only numeric/boolean fields and fixed enums. Never export raw
// source, dialogue, paths, routing IDs, commands or error text.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {arms,label} from "./report-dsh-strategies.mjs";
import {stages,audits} from "./long-project.mjs";
import {edits,codeTurns} from "./multi-project.mjs";
import {estimate} from "./report-dsh-coding.mjs";

const sum=(xs,key)=>xs.reduce((a,x)=>a+Number(x[key]??0),0);
const money=x=>Number(x.toFixed(10));
const numeric=n=>Number.isSafeInteger(n)&&n>=0;
const bit=b=>b==null?"":+b;
function usage(calls){
  const priced=calls.filter(c=>c.usd!==null);
  const input=sum(calls,"input"),cached=sum(calls,"cached");
  return {requests:calls.length,input,cached,uncached:input-cached,output:sum(calls,"output"),hit:input?cached/input:null,
    estimatedUSD:money(calls.reduce((n,c)=>n+estimate(c),0)),priced:priced.length,
    reportedSubtotal:priced.length?money(sum(priced,"usd")):null,
    reportedUSD:priced.length===calls.length&&priced.length?money(sum(priced,"usd")):null};
}

export function inspect(run,long=false,evolution=false,deep=false){
  assert.equal(run.deep??false,deep);
  assert.ok(!deep||long&&evolution);
  assert.equal(run.evolution??false,evolution);
  assert.equal(run.hundred??false,long);
  const editable=long?[...stages.keys()]:edits;
  const active=long?[13,...editable,...audits,...(run.state?[56,66]:[])]:codeTurns;
  const {model,arm,window,round,rows,calls,project="pricing"}=run;
  assert.ok(["pricing","queue"].includes(project));
  assert.ok(model===label&&arms.includes(arm)&&numeric(window)&&window>0&&[1,2].includes(round));
  assert.equal(rows.length,long?101:51,"incomplete session");
  let cursor=0;
  const turns=rows.map((r,turn)=>{
    assert.equal(turn,r.turn);
    for(const k of ["step","read","changed","failed","passed","reminders"])assert.ok(numeric(r[k]));
    for(const k of ["syntax","types","after","verified","evidence"])assert.equal(typeof r[k],"boolean");
    if(r.plan!=null)assert.ok(numeric(r.plan));
    if(r.override!=null)assert.equal(typeof r.override,"boolean");
    if(project==="queue"){
      if(turn){
        assert.ok(["valid","ticket","fields","invalid-json"].includes(r.formatStatus));
        assert.equal(r.constraint,r.formatStatus==="valid");
      }
      for(const n of [r.cuts,r.horizon,r.preserved])if(n!=null)assert.ok(numeric(n));
      if(r.risk!=null)assert.ok(Number.isFinite(r.risk)&&r.risk>=0&&r.risk<=1);
    }
    const migration=evolution&&[60,80].includes(turn);
    const need=migration?(turn===60?(deep?9:7):4):turn===36?2:3;
    const reserve=deep&&run.simulation&&run.quota===26&&!run.noReserve&&editable.includes(turn);
    assert.ok(r.step<=(reserve?27:deep?26:evolution?20:12)&&r.changed<=(migration?need:3));
    const group=calls.slice(cursor,cursor+r.step+1);
    cursor+=group.length;
    assert.equal(group.length,r.step+1);
    if(r.step===27)assert.ok(reserve&&(group[26].verify||group[26].hostCheck)&&group[26].action==="bash"&&
      group.slice(0,26).findLast(c=>c.action==="write"||c.action==="bash")?.action==="write");
    group.forEach((c,i)=>{
      assert.equal(c.turn,turn);assert.equal(c.step,i);
      for(const k of ["input","cached","uncached","output"])assert.ok(numeric(c[k]));
      assert.equal(c.input,c.cached+c.uncached);
      assert.ok(c.usd===null||Number.isFinite(c.usd)&&c.usd>=0);
      assert.equal(typeof c.rejected,"boolean");
      assert.equal(typeof c.card,"boolean");
      if(arm==="off"||!turn)assert.ok(!c.card);
      if(i===r.step)assert.equal(c.action,"answer");
      else if(c.action==="empty")assert.ok(run.recovery&&editable.includes(turn)&&c.input===0&&c.output===0);
      else assert.ok(active.includes(turn)&&["bash","read","write","correct"].includes(c.action));
    });
    const count=action=>group.filter(c=>c.action===action).length;
    assert.ok(count("correct")<=2);
    for(const c of group){
      if(c.action==="correct")assert.equal(c.rejected,true);
      if(c.hasDefinition!==undefined)assert.equal(typeof c.hasDefinition,"boolean");
    }
    assert.equal(count("bash"),r.passed+r.failed);
    assert.ok(r.changed<=count("write")&&r.read<=count("read"));
    assert.ok(!r.verified||r.after&&r.passed>0);
    if(turn===13)assert.equal(count("write"),0);
    if(evolution){
      assert.equal(typeof r.dependency,"boolean");
      for(const c of group){
        assert.equal(typeof c.pin,"boolean");
        if(c.pin)assert.ok(migration&&c.action==="write"&&!c.rejected);
      }
      if(r.dependency)assert.ok(migration&&group.some(c=>c.pin));
      if(r.verified){
        assert.equal(group.findLast(c=>["bash","write"].includes(c.action))?.action,"bash");
        if(migration)assert.ok(group.filter(c=>c.action==="write"&&!c.pin).length>=r.changed-Number(r.dependency));
      }
    }
    const audit=long&&audits.includes(turn);
    if(long){
      assert.equal(typeof r.inspected,"boolean");
      if(audit){
        assert.equal(count("write")+count("bash"),0);
        if(r.inspected)assert.ok(count("read")&&r.read);
      }else assert.equal(r.inspected,false);
    }
    const binding=run.state&&[56,66].includes(turn);
    if(binding){
      assert.equal(typeof r.bound,"boolean");
      assert.equal(count("bash")+count("write"),0);
      if(r.bound)assert.ok(r.read>=(turn===56?2:1));
    }
    const evidence=binding?r.bound:migration?r.verified&&r.dependency&&r.changed===need:audit?r.inspected:editable.includes(turn)?r.verified&&r.changed>=need:turn===13?r.syntax&&r.types&&r.failed>0:true;
    assert.equal(r.evidence,evidence);
    if(turn){
      for(const k of ["correct","constraint","done","success"])assert.equal(typeof r[k],"boolean");
      assert.equal(r.done,r.correct&&r.constraint);
      assert.equal(r.success,r.done&&evidence);
    }else assert.equal(typeof r.ready,"boolean");
    return {...r,group,writes:count("write"),reads:count("read"),builds:count("bash"),usage:usage(group)};
  });
  assert.equal(cursor,calls.length);
  return {turns,arm,window,round,calls,project};
}

export function compare(current,baseline){
  assert.equal(current.project,baseline.project);
  assert.equal(current.round,baseline.round);assert.equal(current.window,baseline.window);
  const scored=current.turns.slice(1);
  const first=current.calls.find(c=>c.card)?.turn;
  const range=first?scored.filter(t=>t.turn>=first):[];
  let net=0,actual=0,complete=true;
  const curve=range.map(t=>{
    const peer=baseline.turns[t.turn].usage;
    net+=t.usage.estimatedUSD-peer.estimatedUSD;
    if(t.usage.reportedUSD===null||peer.reportedUSD===null)complete=false;
    if(complete)actual+=t.usage.reportedUSD-peer.reportedUSD;
    return {turn:t.turn,estimated:money(net),reported:complete?money(actual):null};
  });
  const stable=curve.find((_,i)=>curve.slice(i).every(p=>p.estimated<=0))?.turn??null;
  const code=edits.map(i=>current.turns[i]);
  const refused=t=>t.group.some(c=>c.rejected);
  const repairs=scored.filter(t=>t.group.some(c=>c.action==="correct"));
  const recovered=repairs.filter(t=>t.evidence && t.group.slice(t.group.findLastIndex(c=>c.action==="correct")+1)
    .some(c=>["read","write","bash"].includes(c.action)));
  return {invalidActions:code.filter(refused).length,repairTurns:repairs.length,
    repairCalls:current.calls.filter(c=>c.action==="correct").length,
    recovered:recovered.length,
    recoveredStrict:recovered.filter(t=>t.success).length,
    namedFunction:[9,32].map(turn=>({turn,done:current.turns[turn].success,
      visible:current.turns[turn].group.at(-1).hasDefinition??null})),
    noWriteIntent:code.filter(t=>!t.writes&&!refused(t)).length,
    noBuildAfterWrite:code.filter(t=>t.changed && t.group.findLast(c=>c.action==="bash"||c.action==="write")?.action==="write").length,
    done:sum(scored,"success"),format:sum(scored,"constraint"),questions:sum(scored.filter(t=>!codeTurns.includes(t.turn)),"success"),
    diagnosis:current.turns[13].evidence,writeOmissions:code.filter(t=>!t.changed).length,
    buildOmissions:code.filter(t=>!t.builds).length,unverified:code.filter(t=>!t.evidence).length,
    changed:sum(code,"changed"),writes:sum(code,"writes"),reads:sum(scored,"reads"),builds:sum(scored,"builds"),
    passed:sum(scored,"passed"),failed:sum(scored,"failed"),verified:sum(code,"evidence"),
    first:first??null,stable,curve,whole:usage(current.calls),scored:usage(current.calls.filter(c=>c.turn)),
    code:usage(scored.filter(t=>codeTurns.includes(t.turn)).flatMap(t=>t.group))};
}

export function report(runs,previous,followup=false){
  assert.equal(runs.length,5);
  const sessions=arms.map(arm=>inspect(runs.find(r=>r.arm===arm)));
  const control=sessions[0];
  const groups=sessions.map(session=>({session,version:followup?"guarded":"current"}));
  if(followup)assert.equal(previous,undefined);
  else{
    assert.equal(previous.arm,"balanced");
    groups.push({session:inspect(previous),version:"previous"});
  }
  const stats=Object.fromEntries(groups.map(({session,version})=>[
    version==="previous"?"previous":session.arm,compare(session,control)
  ]));
  const versioned=runs.some(r=>r.calls.some(c=>c.hasDefinition!==undefined));
  return {model:label,stats,csv:sessionCsv(followup?groups.slice(1):groups,versioned)};
}

// The follow-up uses the same evidence schema without duplicating control requests.
function sessionCsv(groups,versioned){
  const csv=["model,version,strategy,window,turn,step,action,card,rejected,input,cached,uncached,output,reported_usd,estimated_usd,contract,correct,success,reads,changed_files,failed_builds,passed_builds,syntax_error,type_error,latest_build_pass,independent_tests,task_evidence,visible_reminders,plans,capacity_override"];
  if(versioned)csv[0]+=",round,scoped_source_visible,warmup_ready";
  const queue=groups[0].session.project==="queue";
  if(queue)csv[0]+=",format_status,cumulative_cuts,prefix_risk,forecast_requests,preserved_tokens";
  for(const {session:s,version} of groups){
    assert.ok(["current","previous","guarded"].includes(version));
    for(const t of s.turns)for(const c of t.group){
      const details=c.action==="answer"?[bit(t.constraint),bit(t.correct),bit(t.success),t.read,t.changed,t.failed,t.passed,
        +t.syntax,+t.types,+t.after,edits.includes(t.turn)? +t.verified:"",codeTurns.includes(t.turn)? +t.evidence:"",
        t.reminders,t.plan??"",bit(t.override)]:Array(15).fill("");
      csv.push([label,version,s.arm,s.window,c.turn,c.step,c.action==="bash"?"build":c.action,+c.card,+c.rejected,
        c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10),...details,...(versioned?[s.round,[9,32].includes(t.turn)?bit(c.hasDefinition):"",t.turn===0?bit(t.ready):""]:[]),
        ...(queue?(c.action==="answer"?[t.turn?t.formatStatus:"",t.cuts??"",t.risk??"",t.horizon??"",t.preserved??""]:Array(5).fill("")):[])].join(","));
    }
  }
  return csv.join("\n")+"\n";
}
if(import.meta.main){
  const [root,target,r="1"]=process.argv.slice(2);
  const read=(dir,arm)=>JSON.parse(readFileSync(join(root,dir,r+"-"+arm+".json"),"utf8"));
  const {csv,...result}=report(arms.map(a=>read("results",a)),read("previous","balanced"));
  if(target)writeFileSync(target,csv);
  console.log(JSON.stringify(result,null,2));
}
