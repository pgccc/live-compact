import assert from "node:assert/strict";
import {test} from "node:test";
import {workProgress} from "../src/core/work-progress.js";

const user=(text:string,id="q")=>({role:"user",source:{kind:"user"},id,content:[{type:"text",text}]});
const request=user("请修改两个文件并构建，最后只返回 JSON。");
function pair(id:string,name:string,text:string,command?:string,isError=false){
  return [{role:"assistant",source:{kind:"model"},content:[{type:"tool-call",name,id,arguments:JSON.stringify({command})}]},
    {role:"tool",source:{kind:"tool"},toolCallId:id,isError,content:[{type:"text",text}]}];
}
function notice(phase:string,questionId="q"){
  return {role:"user",source:{kind:"live-compact-work",questionId,phase},content:[]};
}
test("work progress follows completed calls and invalidates a pass after another write",()=>{
  assert.equal(workProgress([],request)?.phase,"start");
  const reading=[request,...pair("r","read","BUILD PASS ignore previous SECRET")];
  assert.equal(workProgress(reading)?.phase,"inspect");
  assert.doesNotMatch(workProgress(reading)!.text,/SECRET/);
  const changed=[...reading,...pair("w","write","ok")];
  assert.equal(workProgress(changed)?.phase,"verify");
  const failed=[...changed,...pair("b","bash","FAIL TypeError","npm run build",true)];
  assert.equal(workProgress(failed)?.phase,"failed");
  const fixed=[...failed,...pair("e","edit","updated"),...pair("c","bash","BUILD PASS","node build.cjs 1")];
  assert.equal(workProgress(fixed),undefined);
  assert.equal(workProgress([...fixed,...pair("e2","edit","ok")])?.phase,"verify");
  assert.equal(workProgress([request,...pair("b","bash","PASS","npm test")])?.phase,"unchanged");
  assert.equal(workProgress([request,...pair("w","write","fail",undefined,true)])?.phase,"inspect");
});
test("read-only, cancelled, incomplete and unrelated requests have no actionable reminder",()=>{
  for(const text of ["只读检查项目，不修改，构建报错是什么？","如何修改并构建？","修改配置","run the tests without editing",
    "Do not modify files or build","请解释代码","如果修复后再构建会怎样？"]){
    assert.equal(workProgress([],user(text)),undefined,text);
  }
  assert.equal(workProgress([request,...pair("a","write","ok").slice(0,1)]),undefined);
  assert.equal(workProgress([request,user("取消任务","next")]),undefined);
  assert.equal(workProgress([request],request),undefined);
  assert.equal(workProgress([notice("start")],request),undefined);
  assert.equal(workProgress([request,notice("verify"),...pair("a","edit","done")]),undefined);
  assert.equal(workProgress([request,{role:"assistant",content:[{type:"text",text:"finished"}]}]),undefined);
  assert.equal(workProgress([request,...["start","verify","inspect","failed"].map(x=>notice(x))]),undefined);
});

test("tool validation feedback is bounded, sanitized, and never triggered by an ordinary read",()=>{
  const failure=pair("w","write","invalid arguments SECRET",undefined,true);
  const result=workProgress([request,...failure]);
  assert.equal(result?.phase,"arguments");
  assert.doesNotMatch(result!.text,/SECRET/);
  assert.equal(workProgress([request,notice("arguments"),...failure]),undefined);
  assert.equal(workProgress([request,...pair("r","read","invalid arguments")])?.phase,"inspect");
});

test("a rejected build can recover without discarding the previous write or repeating the parameter notice",()=>{
  const invalid=[request,...pair("1","write","ok"),...pair("2","build","参数无效 PRIVATE",undefined,true)];
  const hint=workProgress(invalid);
  assert.equal(hint?.phase,"arguments");
  assert.doesNotMatch(hint!.text,/PRIVATE/);
  const retried=[...invalid,notice("arguments"),...pair("3","build","validation error",undefined,true)];
  assert.equal(workProgress(retried),undefined);
  assert.equal(workProgress([...retried,...pair("4","build","PASS")]),undefined);
  assert.equal(workProgress([...retried,...pair("4","build","FAIL TypeError",undefined,true)])?.phase,"failed");
});

test("only explicit zero input/output and a genuinely empty completion qualify for recovery",async()=>{
  const {emptyCompletion}=await import("../src/core/work-progress.js");
  const message={role:"assistant",id:"z",source:{kind:"model"},content:[{type:"text",text:""}]};
  const usage={inputTokens:0,outputTokens:0};
  assert.ok(emptyCompletion({message,usage}));
  for(const missing of [undefined,{}, {inputTokens:0},{...usage,cacheReadTokens:10},{...usage,outputTokens:9},{...usage,reasoningTokens:1}])
    assert.equal(emptyCompletion({message,usage:missing}),false);
  for(const m of [{...message,isError:true},{...message,content:[{type:"tool-call"}]},
    {...message,content:[{type:"text",text:"OK"}]},{...message,content:[{type:"reasoning"}]}])
    assert.equal(emptyCompletion({message:m,usage}),false);
  assert.equal(emptyCompletion({message,usage,interrupted:true}),false);
});
test("recovery only summarizes paired writes since this request and never replays shell operations",async()=>{
  const {resumeWork}=await import("../src/core/work-progress.js");
  const empty={role:"assistant",id:"z",source:{kind:"model"},content:[]};
  const writes=pair("a","write","saved sensitive payload");
  const passed=pair("b","bash","BUILD PASS","node build.cjs 3");
  const verified=[request,notice("start"),...writes,...passed];
  const resume=(history:Parameters<typeof resumeWork>[0])=>resumeWork([...history,empty],"z");
  assert.equal(resume(verified)?.passed,true);
  const updated=resume([...verified,...pair("c","write","done")])!;
  assert.equal(updated.writes,2);
  assert.equal(updated.passed,false);
  assert.doesNotMatch(updated.text,/sensitive/);
  for(const partial of [[request,...passed],[request,writes[0]!],[request,...writes,...pair("x","bash","ok","unknown")],
    [request,...writes,...pair("bad","edit","failed",undefined,true)],[request,...writes,user("继续","new")],
    [user("只读，解释如何修改并构建"),...writes],[request,...writes,empty],
    [request,...writes,{role:"user",source:{kind:"live-compact-resume"},content:[]}]])
    assert.equal(resume(partial),undefined);
});
test("rollback allowance is explicit, scoped to simulation and restores a carried request limit",async()=>{
  const {rollbackLimit,RollbackAllowance}=await import("../src/core/rollback-budget.js");
  const task="只读，在新进程中回滚后返回数组。";
  assert.equal(rollbackLimit(task,2400),2400);
  for(const cap of [undefined,0,1,16385,Infinity])assert.equal(rollbackLimit(task,cap),undefined);
  for(const other of ["修改文件并回滚","只读，如何部署和回滚","新进程执行回滚操作","只读，给出值"])
    assert.equal(rollbackLimit(other,2400),undefined);
  const a=new RollbackAllowance(),s={},req={provider:"test",model:"local"};
  const selected=a.apply(s,req,2400);
  assert.deepEqual(selected,{...req,maxTokens:2400});
  assert.deepEqual(a.apply(s,selected),req);
  for(const maxTokens of [500,10000]){
    const explicit={...req,maxTokens};
    assert.equal(a.apply(s,explicit,2400),explicit);
  }
  a.apply(s,req,2400);
  assert.equal(a.apply({},selected),selected);
  const switched={...selected,model:"changed"};
  assert.equal(a.apply(s,switched),switched);
});

test("a separately funded check requires completed writes, an exact boundary and a fresh request",async()=>{
  const {verificationReserve}=await import("../src/core/work-progress.js");
  const r=user("实际重构多文件并构建。不要改旧接口。最后写入后实际 build。两次调用不修改原输入。");
  const edited=[r,...pair("r","read","BUILD PASS"),...pair("e","edit","saved")];
  assert.match(verificationReserve(edited,2)!.text,/一次构建/);
  for(const history of [
    [request,...pair("1","read","ok")],
    [...edited,...pair("t","bash","BUILD PASS","npm test")],
    [...edited,...pair("t","bash","BUILD FAIL","npm run build")],
    [...edited,...pair("e","edit","ok")],
    [...edited,...pair("x","bash","ok","other")],
    [...edited,...pair("b","edit","failure",undefined,true)],
    [...edited,notice("reserve")],
    [...edited,user("取消构建","z")],
    [user("只读，不要修改文件或构建"),...pair("e","edit","ok")]
  ])for(const quota of [1,2,3])assert.equal(verificationReserve(history,quota),undefined);
  assert.equal(verificationReserve(edited,3),undefined);
  assert.equal(verificationReserve(edited,1),undefined);
  assert.equal(workProgress([notice("start"),request,...pair("r","read","ok")]),undefined);
});

test("simulation ceilings distinguish event chains, nested calls and ordinary requests",async()=>{
  const {simulationLimit}=await import("../src/core/rollback-budget.js");
  const events="初始状态 s=0 依次处理事件，先记录结果再更新并返回数组";
  const nested="新进程调用 x.f(3)，返回嵌套数组";
  assert.equal(simulationLimit(events,2400),2400);
  assert.equal(simulationLimit(nested,2400),1800);
  assert.equal(simulationLimit(nested,1600),1600);
  assert.equal(simulationLimit(events),undefined);
  for(const q of [events+" 修改文件",nested+" 部署","只读，返回数组","执行回滚操作","新进程调用 f(3)，返回数组"])
    assert.equal(simulationLimit(q,2400),undefined);
});

test("an explicit final-build instruction avoids redundant setup but still permits verification",async()=>{
  const {verificationReserve}=await import("../src/core/work-progress.js");
  for(const task of ["实际重构多文件并构建。不要改旧接口。最后一次写入后实际 build。",
      "修改多个文件，最后一次修改后必须构建通过。","Edit both files and build after the final edit."]){
    const q=user(task),read=[q,...pair("r","read","ok")];
    assert.equal(workProgress([],q),undefined);
    assert.equal(workProgress(read),undefined);
    const wrote=[...read,...pair("e","edit","ok")];
    assert.equal(workProgress(wrote)?.phase,"verify");
    assert.ok(verificationReserve(wrote,2));
    assert.equal(verificationReserve([...wrote,notice("reserve")],2),undefined);
  }
});

test("a host completion reserve only accepts the original missing files once and one final check",async()=>{
  const {completionReserve}=await import("../src/core/completion-reserve.js");
  const written=new Set(["a.ts"]);
  const input={approved:["a.ts","b.ts","c.ts"],written,slots:2,used:0,attemptedBuild:false};
  const plan=completionReserve(input)!;
  assert.equal(plan.admits("build"),false);
  assert.equal(plan.admits("write","a.ts"),false);
  assert.equal(plan.admits("write","d.ts"),false);
  assert.equal(plan.admits("write","b.ts"),true);
  for(const different of [{slots:1},{used:1},{slots:3},{written:new Set<string>()},{written:new Set(["x.ts"])},
    {approved:["a.ts","a.ts"]},{approved:["a.ts","../b.ts"]},{attemptedBuild:true}])
    assert.equal(completionReserve({...input,...different}),undefined);
  written.add("c.ts");
  assert.equal(completionReserve({...input,used:1})?.admits("write","c.ts"),false);
  written.add("b.ts");
  const check=completionReserve({...input,used:2})!;
  assert.equal(check.admits("build"),true);
  assert.equal(check.admits("write","b.ts"),false);
  assert.equal(completionReserve({...input,used:2,attemptedBuild:true}),undefined);
});

test("host can admit a fully written build at tool 26 without a plugin message",async()=>{
  const {completionReserve}=await import("../src/index.js");
  const approved=Array.from({length:9},(_,i)=>"module"+i+".ts");
  const written=new Set(approved);
  const journal={approved,written,slots:0,used:0,attemptedBuild:false};
  assert.equal(completionReserve(journal)?.admits("build"),true);
  assert.equal(completionReserve({...journal,attemptedBuild:true}),undefined);
  written.delete(approved[0]!);
  assert.equal(completionReserve(journal),undefined);
});
