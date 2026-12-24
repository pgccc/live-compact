import {randomUUID} from "node:crypto";
import {strict as assert} from "node:assert";
import {inference} from "./fixed-trajectory.mjs";
import {score} from "./dsh-strategy-ab.mjs";

// Keep a transient snapshot only when the host actually delivered the new
// notice. Never construct a "helpful" answer or use a previous model reply.
export function snapshotPair(input,turn,round){
  if(![83,87].includes(turn))return;
  const marker=turn===83?"嵌套调用":"版本对照";
  const index=input.findLastIndex(m=>m.role==="user"&&m.content?.includes("[live-compact:build-evidence] "+marker));
  if(index<0||index!==input.length-2||input.at(-1)?.role!=="user")return;
  const without=input.filter((_,i)=>i!==index);
  assert.deepEqual([...without.slice(0,index),input[index],...without.slice(index)],input);
  const pair=[{enabled:false,input:without},{enabled:true,input}];
  return (turn===83)===(round===1)?pair:pair.reverse();
}
export async function probePair({base,model,request,round,turn,input,ticket,expected,record}){
  const pair=snapshotPair(input,turn,round);
  if(!pair)return;
  for(const [order,sample]of pair.entries()){
    const payload=request(model,sample.input,randomUUID());
    assert.equal(payload.tool_choice,"auto");
    const {usage,answer,fn}=await inference(base,model,payload,turn,order);
    const grade=score(answer,ticket,expected);
    await record({turn,order,enabled:sample.enabled,blocked:!!fn,strict:grade.done&&!fn,
      correct:grade.correct,contract:grade.constraint,...usage});
  }
}
