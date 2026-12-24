// Retain a separately requested replication without replacing primary results.
import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {label} from "./report-dsh-strategies.mjs";
import {inspectLong} from "./report-dsh-long.mjs";
import {validateProbes} from "./report-dsh-state.mjs";
import {estimate} from "./report-dsh-coding.mjs";

export function supplement(raw){
  const {project,round,arm}=raw;
  assert.ok(["pricing","queue"].includes(project)&&[1,2].includes(round));
  assert.ok(["off","auto","conservative","balanced","economy"].includes(arm));
  const s=inspectLong(raw,project,round,arm,true,true,true,true,true);
  validateProbes(raw.probes,round,true);
  const out=["model,project,round,variant,phase,turn,step,action,blocked,enabled,max_output,state_hint,delivery,format_ok,correct,evidence,strict,changed_files,passed_builds,failed_builds,verified,input,cached,uncached,output,reported_usd,estimated_usd"];
  const add=(phase,fields,c)=>out.push([label,project,round,arm,phase,...fields,c.input,c.cached,c.uncached,c.output,c.usd?.toFixed(10)??"",estimate(c).toFixed(10)].join(","));
  for(const row of s.turns)for(const c of row.group){
    const final=c.action==="answer"&&row.turn>0;
    add(row.turn?"scored":"setup",[row.turn,c.step,c.action==="bash"?"build":c.action,+c.rejected,"",c.limit,+c.stateHint,c.delivery,
      ...(final?[+row.constraint,+row.correct,+row.evidence,+(row.success&&!c.rejected),row.changed,row.passed,row.failed,+row.verified]:Array(8).fill(""))],c);
  }
  for(const p of raw.probes)add("probe",[p.turn,p.order,"answer",+p.blocked,+p.enabled,p.limit,"","",+p.contract,+p.correct,"",+p.strict,"","","",""],p);
  return out.join("\n")+"\n";
}
if(import.meta.main){
  const [source,target]=process.argv.slice(2);
  const data=supplement(JSON.parse(readFileSync(source,"utf8")));
  writeFileSync(target,data);
}
