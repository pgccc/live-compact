// All evidence is reconstructed from scored fields, enums and meter counters.
// No dialogue, source, routes, identifiers or service-specific usage fields.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {estimate} from "./report-dsh-coding.mjs";
import {inspectFree} from "./report-dsh-free.mjs";
import {arms,label} from "./report-dsh-strategies.mjs";
import {coldStep} from "./dsh-recovery-wait.mjs";

const money="input,cached,uncached,output,reported_usd,estimated_usd";
const count=x=>Number.isSafeInteger(x)&&x>=0;
const bit=b=>{assert.equal(typeof b,"boolean");return Number(b);};
function usage(c){
  assert.ok([c.input,c.cached,c.uncached,c.output].every(count)&&c.input===c.cached+c.uncached);
  assert.ok(c.usd===null||Number.isFinite(c.usd)&&c.usd>=0);
  return [c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10)];
}
function csv(header){
  const rows=["model,project,round,"+header+","+money];
  return {
    push:(p,r,fields,c)=>rows.push([label,p,r,...fields,...usage(c)].join(",")),
    text:()=>rows.join("\n")+"\n"
  };
}

export function simulationReport(root,lean=false,allowPartialPairs=false){
  const main=csv("strategy,turn,step,action,rejected,limit,host_matches,binding,snapshot,format_hint,visible_notices,work_notices,reserve,host_check,cut,fresh,forced_cold,delivery,ready,event_hint,probe_records,correct,contract,evidence,strict,changed,verified,passes");
  const probes=csv("strategy,turn,order,pair_complete,budget,enabled,limit,blocked,correct,contract,strict");
  const wait=csv("duration,rows_per_search,gate,turn,window,forced,blocked,correct,detail_visible,cut,deferred,override,total,horizon,payback");
  const recovery=csv("scenario,strategy,window,turn,step,action,blocked,quota,reserve,host_check,reserved_write,reserved_build,stream_frame,retry,repeat_writes,changed,passes,verified,strict");
  for(const p of ["pricing","queue"])for(const r of [1,2]){
    function read(dir,key){
      const a=JSON.parse(readFileSync(join(root,p,dir,r+"-"+key+".json"),"utf8"));
      assert.ok(a.model===label&&a.project===p&&a.round===r);
      return a;
    }
    for(const arm of arms.filter(a=>a!=="off")){
      const data=read(lean?"final":"main",arm);
      assert.equal(!!data.lean,lean);
      assert.ok(data.simulation&&data.quota===26&&!data.network&&!data.noReserve&&data.recovery&&data.state&&data.rollback);
      const {turns}=inspectFree(data,p,r,arm,true,true,true);
      for(const t of turns)for(const c of t.group){
        assert.ok([1200,1800,2400].includes(c.limit)&&c.output<=c.limit&&count(c.reminderCount));
        assert.ok(["","valid","tool","schema","limit","empty","fence","object","other"].includes(c.delivery));
        if(c.verify)assert.equal(c.step,26);
        if(c.forecast?.freshLog)assert.ok(c.forecast.compacted&&c.forecast.pairPreserved);
        if(c.turn&&c.action==="answer"){
          if(c.rejected)assert.equal(c.delivery,"tool");
          else if(t.constraint)assert.equal(c.delivery,"valid");
          else if(c.output>=c.limit&&t.formatStatus==="invalid-json")assert.equal(c.delivery,"limit");
        }
        const end=c.step===t.step&&t.turn;
        main.push(p,r,[arm,c.turn,c.step,c.action,bit(c.rejected),c.limit,bit(c.hostBudget),bit(c.bindingCue),
          bit(c.snapshotCue),bit(c.formatCue),c.reminderCount,t.reminders,bit(c.verify),+!!c.hostCheck,+!!c.forecast?.compacted,
          +!!c.forecast?.freshLog,bit(c.shock),c.delivery,!c.turn&&c.action==="answer"?bit(t.ready):"",bit(c.stateHint),end?data.probes.filter(q=>q.turn===c.turn).length:"",...(end?[bit(t.correct),bit(t.constraint),bit(t.evidence),
            bit(t.success&&!c.rejected),t.changed,bit(t.verified),t.passed]:Array(7).fill(""))],c);
      }
      const targets=lean?[93,95]:[66,72,76,78,79,98,99];
      assert.ok(data.probes.every(c=>targets.includes(c.turn)));
      for(const turn of targets){
        const pair=data.probes.filter(x=>x.turn===turn),budget=[79,99].includes(turn);
        if(!pair.length&&!budget){
          if(lean&&!allowPartialPairs)assert.ok(!turns[turn].group[0].stateHint);
          continue;
        }
        if(lean&&allowPartialPairs)assert.ok(pair.length===1||pair.length===2);
        else assert.equal(pair.length,2);
        if(lean)assert.ok(turns[turn].group[0].stateHint);
        for(const [order,c] of pair.entries()){
          assert.equal(c.budget,budget);
          assert.equal(c.enabled,(turn%2===r%2)===(order===0));
          assert.equal(c.limit,c.enabled||!budget?turns[turn].group[0].limit:1200);
          assert.ok(c.output<=c.limit);
          assert.equal(c.strict,c.correct&&c.contract&&!c.blocked);
          probes.push(p,r,[arm,turn,order,+(pair.length===2),bit(c.budget),bit(c.enabled),c.limit,bit(c.blocked),
            bit(c.correct),bit(c.contract),bit(c.strict)],c);
        }
      }
    }
    if(!lean)for(const folder of ["lossy","wide","extended"])for(const w of ["hold","skip"]){
      const a=read(folder,w);
      assert.ok(a.lossy&&!!a.wide===(folder!=="lossy")&&!!a.extended===(folder==="extended")&&a.wait===w&&a.rows.length===(a.extended?50:24)&&count(a.window));
      let cut=false;
      for(const [i,c] of a.rows.entries()){
        assert.equal(c.turn,i+1);
        if(c.cut)assert.ok(!cut&&c.turn>=14);
        cut||=c.cut;
        assert.ok(c.compressed===cut&&c.visible===!cut&&c.forced===coldStep(r,c.turn));
        assert.ok(count(c.total)&&[c.forecast,c.payback].every(n=>n===null||count(n)));
        wait.push(p,r,[a.rows.length,a.wide?455:320,w,c.turn,a.window,bit(c.forced),bit(c.blocked),
          bit(c.correct),bit(c.visible),bit(c.cut),bit(c.deferred),bit(c.override),c.total,c.forecast,c.payback],c);
      }
    }
    for(const kind of ["noreserve","quota","migration",...(lean?["finish","tight","pressure6","pressure18"]:[]),...(r===1?["reset","stream"]:[])]){
      const pressure=kind.startsWith("pressure"),arm=pressure?"conservative":"balanced";
      const finish=kind==="finish"||kind==="tight",migration=kind==="migration"||finish||kind==="pressure18";
      const a=read(lean&&!finish&&!pressure?"final-"+kind:kind,arm);
      assert.equal(a.window,pressure?8000:36000);
      assert.equal(!!a.finish,finish);
      const network=kind==="reset"||kind==="stream",x=a.transport;
      assert.ok(a.simulation&&a.arm===arm&&a.quota===(network?26:kind==="tight"?16:migration?18:6));
      assert.equal(!!a.noReserve,kind==="noreserve");
      assert.deepEqual(a.rows.map(t=>t.turn),migration?[0,13,14,25,36,60]:[0,13,14]);
      if(network){
        assert.ok(a.network===kind&&x.mode===kind&&x.retried&&count(x.step)&&count(a.replayed));
        assert.equal(x.received,kind==="stream");
        assert.equal(!!x.discarded,x.received);
        assert.ok(a.calls.filter(c=>c.turn===14&&c.step<x.step&&c.action==="write").length>=2);
        assert.ok(a.calls.some(c=>c.turn===14&&c.step===x.step));
        if(x.discarded)recovery.push(p,r,[kind,arm,a.window,14,x.step,"discarded",0,a.quota,0,0,0,0,1,0,"","","","",""],x.discarded);
      }
      let cursor=0;
      for(const t of a.rows){
        assert.ok(count(t.step)&&t.step<=a.quota+(finish?3:1)&&count(t.changed)&&count(t.passed));
        const group=a.calls.slice(cursor,cursor+t.step+1);
        cursor+=group.length;
        assert.equal(group.length,t.step+1);
        assert.equal(group.filter(c=>c.action==="bash").length,t.failed+t.passed);
        assert.ok(!t.verified||t.after&&t.passed>0&&group.findLast(c=>["bash","write"].includes(c.action))?.action==="bash");
        if([14,25,36,60].includes(t.turn)){
          assert.equal(t.evidence,t.verified&&(t.turn===60?t.dependency&&t.changed===9:t.changed>=(t.turn===36?2:3)));
          assert.ok(group.filter(c=>c.action==="write").length>=t.changed);
        }
        assert.ok(!t.success||t.correct&&t.constraint&&t.evidence);
        for(const [i,c]of group.entries()){
          const end=i===t.step,retry=network&&t.turn===14&&i===x.step;
          assert.ok(c.turn===t.turn&&c.step===i&&["answer","read","write","bash","correct","empty"].includes(c.action));
          assert.equal(c.action==="answer",end);
          if(c.verify)assert.ok(i===a.quota&&!a.noReserve&&group.slice(0,i).findLast(v=>
            v.action==="write"||v.action==="bash")?.action==="write");
          if(c.reservedWrite||c.reservedCheck)assert.ok(finish&&t.turn===60&&i>=a.quota&&!end&&(group[a.quota].verify||kind==="tight"));
          if(c.reservedWrite)assert.ok(i<a.quota+2&&c.action==="write"&&!c.rejected);
          if(c.reservedCheck)assert.ok(c.action==="bash"&&!c.rejected&&i===t.step-1);
          if(c.hostCheck)assert.ok(!c.verify&&i===a.quota&&!a.noReserve&&
            group.slice(0,i).filter(x=>x.action==="write").length>=(t.turn===60?9:t.turn===36?2:3));
          if(i>=a.quota&&!end)assert.ok((c.verify||c.hostCheck)&&c.action==="bash"||c.reservedWrite||c.reservedCheck);
          recovery.push(p,r,[kind,arm,a.window,t.turn,i,c.action,bit(c.rejected),a.quota,bit(c.verify),+!!c.hostCheck,+!!c.reservedWrite,+!!c.reservedCheck,retry?bit(x.received):"",+retry,
            network&&end&&t.turn===14?a.replayed:"",...(end&&t.turn?[t.changed,t.passed,bit(t.verified),bit(t.success&&!c.rejected)]:Array(4).fill(""))],c);
        }
      }
      assert.equal(cursor,a.calls.length);
    }
  }
  return {"":main.text(),"-pairs":probes.text(),...(!lean&&{"-wait":wait.text()}),"-recovery":recovery.text()};
}
if(import.meta.main){
  const [root,prefix,mode,partial]=process.argv.slice(2);
  assert.ok(!partial||mode==="--lean"&&partial==="--allowPartialPairs");
  assert.ok(root&&prefix&&(!mode||mode==="--lean"));
  for(const [key,body]of Object.entries(simulationReport(root,mode==="--lean",!!partial)))writeFileSync(prefix+key+".csv",body);
}
