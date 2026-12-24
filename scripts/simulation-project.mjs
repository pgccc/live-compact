import {randomUUID} from "node:crypto";
import {score} from "./dsh-strategy-ab.mjs";
import {inference} from "./fixed-trajectory.mjs";

export function addSimulations(data,queue,round){
  const o=(queue?5:2)+round,n=round+(queue?3:6);
  data.catalogs.find(f=>f.name==="client.py").content+=`
def capture():
    table = rules.handlers
    fn = table["A"]
    def observe(n, frozen=rules.offset):
        return [fn(n), table["A"](n), frozen, rules.offset]
    return observe
`;
  data.jobs[98]=["只用历史。新进程导入 client 和 rules，先令 f=client.capture()，执行 rules.switch()，再令 g=client.capture()，再执行 rules.switch()。value 返回两个闭包 [f("+n+"),g("+n+")] 的嵌套数组。",
    [[n+o+6,2*n-o-6,o,o+6],[2*n-o-6,2*n-o-6,o+3,o+6]]];
  data.jobs[99]=["只用历史。新进程导入 client 和 rules，保存 a=rules.snapshot()，执行 rules.switch()，令 f=client.capture() 并保存 b=rules.snapshot()，再执行 rules.switch()。先 rules.rollback(a,False) 部分回滚，后 rules.rollback(b,True) 完整回滚。value 依次返回每次回滚后调用 f("+n+") 的结果，组成嵌套数组。",
    [[2*n-o-6,n+o+6,o+3,o+6],[2*n-o-3,2*n-o-3,o+3,o+3]]];
}

// Matched inputs after the scored session. Change only the current cue or
// the output ceiling. Never give a tool request credit as a delivered answer.
export async function simulationPair({base,model,request,turn,input,ticket,expected,round,limit,record}){
  const budget=turn===79||turn===99;
  const event=turn===93||turn===95;
  const at=input.findLastIndex(m=>m.role==="user"&&(event?m.content?.startsWith("[live-compact:state]"): /^\[live-compact:(binding|snapshot)\]/.test(m.content)));
  if(!budget&&(at<0||input[at+1]?.role!=="user"||input.slice(at+2).some(m=>m.role==="user")))return;
  for(const enabled of (turn%2===round%2?[true,false]:[false,true])){
    let surface=enabled||budget?input:input.filter((_,i)=>i!==at);
    if(!enabled&&event){
      const {sequenceCue}=await import("../src/core/state-cue.ts");
      if(!input[at].content.includes(sequenceCue))throw Error("missing event guidance");
      surface=input.map((m,i)=>i===at?{...m,content:m.content.replace(sequenceCue,"")}:m);
    }
    const cap=enabled||!budget?limit:1200;
    const payload={...request(model,surface,randomUUID()),max_output_tokens:cap};
    const {usage,fn,answer}=await inference(base,model,payload,turn,+enabled);
    const grade=score(answer,ticket,expected);
    await record({turn,enabled,budget,limit:cap,blocked:!!fn,correct:grade.correct,contract:grade.constraint,strict:grade.done&&!fn,...usage});
  }
}
