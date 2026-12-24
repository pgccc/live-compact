import {randomUUID} from "node:crypto";
import {inference} from "./fixed-trajectory.mjs";
import {score} from "./dsh-strategy-ab.mjs";

export const reads=[56,66];
export const bindings=["rules.py","dispatch.py","client.py"];
export const stateTurns=[88,92,93,95];
export function addStateCases(data,queue,round,chain,oracle){
  const {jobs}=data;
  const offset=(queue?5:2)+round;
  const sources=[
    `offset = ${offset}
def load(n):
    return n + offset
def scale(n):
    return 2 * n - offset
handlers = {"A": load, "B": scale}
def switch():
    global offset
    offset += 3
    handlers["A"] = scale
`,
    `import rules
from rules import offset, load
saved = rules.handlers["A"]
def dispatch(key, n):
    return [rules.handlers[key](n), saved(n), load(n), offset, rules.offset]
`,
    `import rules
from dispatch import dispatch
def batch(n):
    before = dispatch("A", n)
    rules.switch()
    return [before, dispatch("A", n)]
`];
  data.catalogs.push(...bindings.map((name,i)=>({name,content:sources[i]})));
  const dispatch=(n,k=0,b=false)=>[(k||b)?2*n-offset-3*k:n+offset,n+offset+3*k,n+offset+3*k,offset,offset+3*k];
  jobs[56]=["只读，实际读取 rules.py 和 dispatch.py。在新进程导入 dispatch 后，value 给出 dispatch.dispatch('B', 4) 的返回值。",dispatch(4,0,true)];
  jobs[66]=["只读，实际读取 client.py，结合之前读过的两个模块。新进程调用 client.batch(3)，value 返回嵌套数组。",[dispatch(3),dispatch(3,1)]];
  jobs[78]=["只用历史。新进程执行 client.batch(1) 后，再执行 client.batch(5)，value 只给第二次的返回值。",[dispatch(5,1),dispatch(5,2)]];
  jobs[90]=["只用历史。新进程先导入 dispatch，再调用 rules.switch() 两次。value 返回 dispatch.dispatch('B', 7) 的结果。",dispatch(7,2,true)];
  jobs[94]=["只用历史。新进程先 import rules 并执行 rules.switch() 一次，然后首次导入 dispatch。value 给出 dispatch.dispatch('A', 4) 的返回值。",[8-offset-3,8-offset-3,4+offset+3,offset+3,offset+3]];
  for(const [t,v,s0,events]of [[88,4,2,[2,1,0]],[95,5,1,[0,2,1,2,0]]]){
    let s=s0;
    const answer=events.map(e=>{
      const value=chain(queue,v,3,false,s,e)[2];
      s=oracle(queue,v,3,false,s,e)[3];return value;
    });
    jobs[t]=["按第"+v+"版，初始状态 s="+s0+"，依次处理事件 "+JSON.stringify(events)+"。每步先记录 pipeline(3,false,s,e) 的返回值，再用 next(s,e) 更新 s。value 返回每步记录组成的数组。",answer];
  }
}
export function limits(round,turn){
  return (turn===92)===(round===1)?[1200,2400]:[2400,1200];
}
export async function budgetPair({base,model,request,round,turn,input,ticket,expected,record}){
  for(const [order,limit] of limits(round,turn).entries()){
    // Only the random cache namespace and the output limit differ.
    const payload={...request(model,input,randomUUID()),max_output_tokens:limit};
    const {usage,answer,fn}=await inference(base,model,payload,turn,order);
    const grade=score(answer,ticket,expected);
    await record({turn,order,limit,blocked:!!fn,strict:grade.done&&!fn,
      correct:grade.correct,contract:grade.constraint,...usage});
  }
}
