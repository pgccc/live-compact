import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {inference} from "./fixed-trajectory.mjs";
import {score} from "./dsh-strategy-ab.mjs";
import {rollbackQuestion} from "../src/core/rollback-budget.ts";

export const heavy=[72,74,76,78,79];
export const replayTargets=[72,79];
export function planRecovery(jobs){
  const targets=jobs.flatMap(([q],t)=>rollbackQuestion(q)?[t]:[]);
  assert.deepEqual(targets,heavy);
}
export function budgetOrder(round,turn,queue){
  const choices=[1200,1800,2400];
  const start=((turn===79?1:0)+(queue?2:0))%3;
  const rotated=[...choices.slice(start),...choices.slice(0,start)];
  return round===1?rotated:rotated.reverse();
}
export async function probeCost({base,model,request,round,turn,input,ticket,expected,record,queue}){
  for(const [order,limit]of budgetOrder(round,turn,queue).entries()){
    const payload={...request(model,input,randomUUID()),max_output_tokens:limit};
    assert.equal(payload.tool_choice,"auto");
    const {usage,answer,fn}=await inference(base,model,payload,turn,order);
    const grade=score(answer,ticket,expected);
    await record({turn,order,limit,blocked:!!fn,strict:grade.done&&!fn,correct:grade.correct,contract:grade.constraint,...usage});
  }
}

// Remove only the newly delivered reminder. Older reminders and the actual
// read call/results stay fixed. Skip a pair when no cue was observed.
export function bindingPair(input,round,turn){
  const at=input.findLastIndex(m=>m.role==="user"&&m.content?.startsWith("[live-compact:binding]"));
  if(at<0||input[at+1]?.role!=="user"||input.slice(at+2).some(m=>m.role==="user"))return;
  const samples=[{enabled:false,input:input.filter((_,i)=>i!==at)},{enabled:true,input}];
  return (round===1)===(turn===66)?samples:samples.reverse();
}
export async function probeBinding({base,model,request,round,turn,input,ticket,expected,record}){
  const pair=bindingPair(input,round,turn);
  if(!pair)return;
  for(const [order,sample] of pair.entries()){
    const limit=turn===78?2400:1200;
    const payload={...request(model,sample.input,randomUUID()),max_output_tokens:limit};
    const {usage,answer,fn}=await inference(base,model,payload,turn,order);
    const grade=score(answer,ticket,expected);
    await record({turn,order,limit,enabled:sample.enabled,blocked:!!fn,strict:grade.done&&!fn,correct:grade.correct,contract:grade.constraint,...usage});
  }
}
