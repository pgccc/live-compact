// Paired comparisons use every billed call from each user turn. CSV columns
// and aggregate labels are allowlisted in report-dsh-multi.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {repeated} from "./report-dsh-repeat.mjs";
import {arms} from "./report-dsh-strategies.mjs";

const total=(values,key)=>values.reduce((n,v)=>n+v[key],0);
const hit=calls=>total(calls,"input")?total(calls,"cached")/total(calls,"input"):null;
const delta=(value,base)=>base>0?value/base-1:null;
function details(sessions,stats){
  const rows=sessions.flatMap(s=>s.rows.slice(1));
  const calls=sessions.flatMap(s=>s.calls.slice(1));
  const format={};
  for(const k of ["valid","invalid-json","fields","ticket"])
    format[k]=rows.filter(r=>r.formatStatus===k).length;
  const allTurns=turns=>rows.filter(r=>turns.includes(r.turn));
  const completed=list=>list.filter(r=>r.success).length;
  const first=sessions.map(s=>s.calls.find(c=>c.card));
  const sameName=allTurns([9,32]);
  const cuts=sessions.map(s=>s.rows.find(r=>r.cuts>0));
  const refused=sessions.flatMap(s=>s.calls.filter(c=>c.turn&&c.rejected&&![13,14,25,36].includes(c.turn)));
  return {
    hit:hit(calls),cold:calls.filter(c=>!c.cached).length,
    missesWithCard:total(first.filter(Boolean),"uncached"),
    first:first.map((c,i)=>c?{turn:c.turn,step:c.step,input:c.input,cached:c.cached,uncached:c.uncached,
      // End-of-turn diagnostics are not necessarily those of a mid-turn cut.
      risk:cuts[i]?.step===0&&cuts[i].turn===c.turn?cuts[i].risk??null:null}:null),
    warmups:sessions.filter(s=>s.rows[0].ready).length,format,
    diagnosis:allTurns([13]).filter(r=>r.evidence).length,
    strictCode:completed(allTurns([13,14,25,36])),scope:completed(sameName),
    crossStage:completed(allTurns([30,41,42,46])),last:completed(allTurns([50])),
    blockedOutsideCode:refused.length,
    failed:sessions.map(s=>s.rows.filter(r=>r.turn&&!r.success).map(r=>r.turn)),
    payback:stats.map(s=>s.stable)
  };
}
export function queueReport(runs){
  const result=repeated(runs);
  assert.ok(runs.every(batch=>batch.current.every(s=>s.project==="queue")&&batch.previous.project==="queue"));
  const {summary,batches}=result;
  for(const k of [...arms,"previous"]){
    const pair=runs.map(b=>k==="previous"?b.previous:b.current.find(s=>s.arm===k));
    const item=summary[k];
    Object.assign(item,details(pair,batches.map(b=>b[k])),{
      vsOff:delta(item.scored.estimatedUSD,summary.off.scored.estimatedUSD)
    });
  }
  const a=summary.balanced,b=summary.previous;
  result.balancedVsPrevious={
    costChange:delta(a.scored.estimatedUSD,b.scored.estimatedUSD),
    uncachedChange:delta(a.scored.uncached,b.scored.uncached),
    hitPointChange:a.hit==null||b.hit==null?null:100*(a.hit-b.hit),
    perRound:batches.map(({balanced,previous})=>({
      estimate:delta(balanced.scored.estimatedUSD,previous.scored.estimatedUSD),
      uncached:balanced.scored.uncached-previous.scored.uncached,
      hitPointChange:balanced.scored.hit==null||previous.scored.hit==null?null:100*(balanced.scored.hit-previous.scored.hit)
    }))
  };
  return result;
}
export function resumedCsv(csv){
  // All fields have been checked as numeric values or fixed enums. Export
  // only newly billed calls when comparing a follow-up to the same controls.
  return csv.split("\n").flatMap((line,i)=>{
    if(!i)return [line];
    const cells=line.split(",");
    if(cells[1]!=="current"||!["auto","balanced"].includes(cells[2]))return [];
    cells[1]="resumed";
    return [cells.join(",")];
  }).join("\n")+"\n";
}

if(import.meta.main){
  const [root,target,mode]=process.argv.slice(2);
  assert.ok(!mode||mode==="--resumed");
  const read=(round,dir,arm)=>JSON.parse(readFileSync(join(root,dir,round+"-"+arm+".json"),"utf8"));
  const {csv,...result}=queueReport([1,2].map(i=>({
    current:arms.map(a=>read(i,mode&&["balanced","auto"].includes(a)?"resumed":"results",a)),previous:read(i,"previous","balanced")
  })));
  const evidence=mode?resumedCsv(csv):csv;
  if(target)writeFileSync(target,evidence);
  console.log(JSON.stringify(result,null,2));
}
