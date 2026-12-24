import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {inference} from "./fixed-trajectory.mjs";
import {score} from "./dsh-strategy-ab.mjs";
import {sequenceCue,bindingCue} from "../src/core/state-cue.ts";

export const comparisons=[79,93];
export const changes=[72,74,76,79];
export function addRollback(data,queue,round){
  const o=(queue?5:2)+round;
  const file=name=>data.catalogs.find(f=>f.name===name);
  file("rules.py").content+=`
def snapshot():
    return offset, handlers.copy()
def rollback(image, full):
    global offset
    handlers.clear()
    handlers.update(image[1])
    if full:
        offset = image[0]
`;
  file("dispatch.py").content+=`
live = rules.handlers
def compare(n):
    return [saved(n), live["A"](n), offset, rules.offset]
`;
  file("client.py").content+=`
import dispatch as view
def replay(n, full):
    outer = rules.snapshot()
    rules.switch()
    inner = rules.snapshot()
    rules.switch()
    first = view.compare(n)
    rules.rollback(inner, True)
    second = view.compare(n)
    rules.rollback(outer, full)
    return [first, second, view.compare(n)]
`;
  // Independent closed-form oracle. The saved handler shares the live
  // module dict. Imported offset is fixed at first import.
  const snap=(n,d,changed,late=false)=>[late?2*n-d:n+d,changed?2*n-d:n+d,late?o+3:o,d];
  const replay=(n,full)=>[snap(n,o+6,true),snap(n,o+3,true),snap(n,full?o:o+3,false)];
  const n=(queue?4:7)+round;
  data.jobs[72]=["只用历史。新进程导入 client，调用 client.replay("+n+", True) 做跨模块回滚。value 返回三次观察的嵌套数组。",replay(n,true)];
  data.jobs[74]=["只用历史。新进程调用 client.replay("+n+", False) 部分回滚，再执行 dispatch.compare(3)。value 给出最后一次 compare 的返回数组。",snap(3,o+3,false)];
  data.jobs[76]=["只用历史。新进程先 import rules，令 image=rules.snapshot()，执行 rules.switch()，再首次导入 dispatch，然后执行 rules.rollback(image, True) 回滚。value 返回 dispatch.compare(2) 的数组。",snap(2,o,false,true)];
  data.jobs[79]=["只用历史。新进程先导入 client，再依次调用 client.replay(1, False)、client.replay("+n+", True)。两次回滚之间不重载模块。value 只给第二次 replay 的返回数组。",
    [snap(n,o+9,true),snap(n,o+6,true),snap(n,o+3,false)]];
}
export function shock(round,turn){
  return turn===81||round===2&&[82,83].includes(turn);
}
export function classify(answer,blocked,format,output,limit){
  if(blocked)return "tool";
  if(format==="valid")return "valid";
  if(format!=="invalid-json")return "schema";
  if(output>=limit)return "limit";
  if(!answer.trim())return "empty";
  if(/^```/.test(answer))return "fence";
  if(answer.startsWith("{"))return "object";
  return "other";
}
export function cueInputs(input,turn,round,ticket){
  assert.ok(comparisons.includes(turn)&&[1,2].includes(round)&&/^[a-z0-9]{8}$/.test(ticket));
  const task=input.at(-1);
  assert.equal(task.role,"user");
  const prior=input.slice(0,-1);
  // Remove only the notice attached to this pending question. Older turns
  // are identical, including any notices that were already committed.
  if(prior.at(-1)?.role==="user"&&prior.at(-1).content.startsWith("[live-compact:state]"))prior.pop();
  const common="只交付一个合法 JSON 对象，字段仅 ticket、value。ticket="+JSON.stringify(ticket);
  const cue=turn===79?bindingCue:sequenceCue;
  const enabledFirst=(round===1)===(turn===79);
  return [enabledFirst,!enabledFirst].map(enabled=>({enabled,input:[...prior,
    {role:"user",content:"[live-compact:state] "+(enabled?cue:"")+common},task]}));
}
export async function reminderPair({base,model,request,round,turn,input,ticket,expected,record,confirm=false}){
  const limit=confirm||turn===93?2400:1200;
  for(const [order,sample]of cueInputs(input,turn,round,ticket).entries()){
    const payload={...request(model,sample.input,randomUUID()),max_output_tokens:limit};
    assert.equal(payload.tool_choice,"auto");
    const {usage,answer,fn}=await inference(base,model,payload,turn,order);
    const grade=score(answer,ticket,expected);
    await record({turn,order,enabled:sample.enabled,limit,blocked:!!fn,strict:grade.done&&!fn,
      correct:grade.correct,contract:grade.constraint,...usage});
  }
}
