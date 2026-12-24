// Validate the free-choice transcript counters before exporting a fixed schema.
// This importer never writes prompts, source, IDs, error messages or routes.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {arms,label} from "./report-dsh-strategies.mjs";
import {inspect,compare} from "./report-dsh-multi.mjs";
import {estimate} from "./report-dsh-coding.mjs";
import {followups,editTurns} from "./fixed-trajectory.mjs";

const projects=["pricing","queue"];
const variants=[...arms,"previous"];
const sum=(xs,f)=>xs.reduce((n,x)=>n+Number(f(x)),0);
const count=x=>Number.isSafeInteger(x)&&x>=0;
const dollars=x=>Number(x.toFixed(10));
const bit=x=>x==null?"":+x;
const strict=t=>t.success&&!t.group.at(-1).rejected;
const business=t=>t.constraint&&!t.correct&&!t.group.at(-1).rejected;
const forecastCols=["hotPrefix","hotDeferred","waiting","compacted","capacityOverride","forecastGrowth","forecastReserve",
  "remainingSteps","paybackSteps","fullMissPayback","expectedNetTokens","preservedTokens","warmTokens","candidateStarts","prefixRisk","futureRatio","cacheRatio","total"];
function checkForecast(f){
  for(const k of forecastCols.slice(0,5))if(f[k]!=null)assert.equal(typeof f[k],"boolean");
  for(const k of forecastCols.slice(5)){
    if(f[k]==null)continue;
    if(["futureRatio","prefixRisk","cacheRatio"].includes(k))assert.ok(Number.isFinite(f[k])&&f[k]>=0&&f[k]<=1);
    else if(k==="expectedNetTokens")assert.ok(Number.isSafeInteger(f[k]));
    else assert.ok(count(f[k]));
  }
  if(f.hotDeferred)assert.ok(f.hotPrefix&&f.waiting&&!f.compacted&&f.total+f.forecastReserve<f.window);
}
export function inspectFree(raw,project,round,variant,long=false,evolution=false,deep=false){
  assert.ok(projects.includes(project)&&variants.includes(variant)&&raw.free===true&&!raw.fixed&&!raw.interference);
  const s=inspect(raw,long,evolution,deep);
  assert.equal(s.project,project);assert.equal(s.round,round);assert.equal(s.window,36000);
  assert.equal(s.arm,variant==="previous"?(long?"conservative":"balanced"):variant);
  let visible=0;
  for(const t of s.turns){
    if(t.turn){
      assert.ok(["ticket","valid","fields","invalid-json"].includes(t.formatStatus));
      assert.equal(t.constraint,t.formatStatus==="valid");
    }
    for(const [i,c]of t.group.entries()){
      assert.ok(count(c.cues)&&c.cues<=9);
      assert.ok(c.cues===visible||c.cues===visible+1);
      if(c.cues>visible){
        if(evolution&&s.arm==="auto")assert.ok(c.cues<=3&&c.card);
        else assert.equal(s.arm,"balanced");
      }
      visible=c.cues;
      if(s.arm==="off"||t.group[i-1]?.action==="correct")assert.equal(c.forecast,undefined);
      else{
        assert.ok(c.forecast&&typeof c.forecast==="object");
        checkForecast(c.forecast);
        if(c.forecast.compacted)assert.ok(c.card);
      }
    }
  }
  return s;
}
function measured(t){
  // Units: one uncached input token costs 50 cached reads. Use integer
  // ticks for the common reference prices so a tie cannot move payback.
  return sum(t.group,c=>c.uncached*50+c.cached);
}
function payback(s,off){
  const first=s.calls.find(c=>c.card);
  if(!first)return null;
  let balance=0,requests=0,fees=0;
  const curve=s.turns.slice(first.turn).map(t=>{
    const baseline=off.turns[t.turn];
    balance+=measured(t)-measured(baseline);
    fees+=measured(t)-measured(baseline)+200*(sum(t.group,c=>c.output)-sum(baseline.group,c=>c.output));
    requests+=t.group.length-(t.turn===first.turn?first.step:0);
    return {turn:t.turn,requests,inputDelta:dollars(balance*3e-9),totalDelta:dollars(fees*3e-9)};
  });
  const stable=field=>curve.find((_,i)=>curve.slice(i).every(row=>row[field]<=0));
  return {turn:first.turn,step:first.step,cached:first.cached,uncached:first.uncached,
    fullMiss:first.forecast?.fullMissPayback??null,projected:first.forecast?.paybackSteps??null,horizon:first.forecast?.remainingSteps??null,
    override:!!first.forecast?.capacityOverride,
    inputFirst:curve.find(p=>p.inputDelta<=0)?.requests??null,
    inputStable:stable("inputDelta")?.turn??null,inputRequests:stable("inputDelta")?.requests??null,
    totalStable:stable("totalDelta")?.turn??null,curve};
}
export function summarize(s,off){
  const base=compare(s,off);
  let streak=0,longest=0;
  const turns=s.turns.slice(1);
  for(const t of turns){streak=business(t)?streak+1:0;longest=Math.max(longest,streak);}
  const cuts=payback(s,off);
  const heat=s.calls.filter(c=>c.forecast?.hotDeferred);
  return {...base,payback:cuts,ready:s.turns[0].ready,
    strict:sum(turns,strict),blocked:sum(turns,t=>t.group.at(-1).rejected),
    failedTurns:turns.filter(t=>!strict(t)).map(t=>t.turn),badValues:turns.filter(business).map(t=>t.turn),longest,
    codeStrict:sum(turns.filter(t=>[13,...editTurns].includes(t.turn)),strict),
    follow:sum(turns.filter(t=>followups.includes(t.turn)),strict),
    valueFollow:sum(turns.filter(t=>followups.includes(t.turn)),business),
    late:sum(turns.filter(t=>[30,41,42,46,50].includes(t.turn)),strict),
    deferred:heat.length,firstDeferred:heat[0]?.turn??null,
    hotSamples:sum(s.calls,c=>!!c.forecast?.hotPrefix),notices:s.calls.at(-1).cues,
    horizons:[...new Set(s.calls.map(c=>c.forecast?.remainingSteps).filter(Number.isFinite))].sort((a,b)=>a-b)
  };
}
export function freeReport(read){
  const fields=["model","project","round","variant","turn","step","action","rejected","card","cues","input","cached","uncached","output",
    "reported_usd","estimated_usd","format","correct","evidence","strict","value_error","changed_files","builds_passed","builds_failed","verified","syntax_error","type_error",...forecastCols];
  const csv=[fields.join(",")],summary={};
  let requests=0,total=0,priced=0;
  for(const project of projects)for(const round of [1,2]){
    const section=summary[project]??={};
    let off;
    for(const variant of variants){
      const s=inspectFree(read(project,round,variant),project,round,variant);
      if(variant==="off")off=s;
      (section[variant]??=[]).push(summarize(s,off));
      for(const t of s.turns)for(const c of t.group){
        const details=c.action!=="answer"?Array(11).fill(""):[
          t.turn?t.formatStatus:(t.ready?"ready":"other"),bit(t.correct),t.turn?+t.evidence:"",
          t.turn?+strict(t):"",t.turn?+business(t):"",t.changed,t.passed,t.failed,
          editTurns.includes(t.turn)?+t.verified:"",+t.syntax,+t.types];
        const row=[label,project,round,variant,t.turn,c.step,c.action==="bash"?"build":c.action,+c.rejected,+c.card,c.cues,
          c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10),...details,
          ...forecastCols.map((k,i)=>i<5?bit(c.forecast?.[k]):c.forecast?.[k]??"")];
        assert.equal(row.length,fields.length);
        csv.push(row.join(","));
        requests++;total+=estimate(c);if(c.usd!==null)priced++;
      }
    }
  }
  return {model:label,summary,requests,priced,totalUSD:dollars(total),csv:csv.join("\n")+"\n"};
}
if(import.meta.main){
  const [root,target,mode]=process.argv.slice(2);
  assert.ok(!mode||mode==="--guard"||mode==="--pilot");
  const {csv,...report}=freeReport((project,round,variant)=>{
    const old=variant==="previous";
    const group=old?"previous":mode==="--guard"&&variant==="balanced"?"guard":"current";
    return JSON.parse(readFileSync(join(root,project,group,round+"-"+(old?"balanced":variant)+".json"),"utf8"));
  });
  // Export just the four earlier balanced sessions when reusing controls.
  const evidence=mode==="--pilot"?csv.trimEnd().split("\n")
    .filter((line,i)=>!i||line.split(",")[3]==="balanced").join("\n")+"\n":csv;
  if(target)writeFileSync(target,evidence);
  console.log(JSON.stringify(report,null,2));
}
