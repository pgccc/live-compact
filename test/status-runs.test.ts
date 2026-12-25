import assert from "node:assert/strict";
import {test} from "node:test";
import {dshItems,DshCompact} from "../src/adapters/dsh.js";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {finishedToolRounds} from "../src/core/plan.js";
import {statusRuns} from "../src/core/status-runs.js";
import {planBatch} from "../src/core/continuity.js";
import {resolveConfig} from "../src/core/config.js";
type Entry=Parameters<typeof dshItems>[0][number];

function logs(change="",path="events.log",explanation=""){
  const messages:Entry[]=[];
  for(const [n,file]of [path,"other.ts"].entries()){
    const id="read"+n;
    const content=Array<string>(100).fill("INFO worker=3 status=ok");
    content[51]=change||"INFO worker=3 checkpoint=RUN007";
    const body=content.map((s,i)=>String(i+1)+": "+s).join("\n");
    messages.push({role:"assistant",id,source:{kind:"model"},content:[
      {type:"text",text:explanation},{type:"tool-call",name:"read",id,arguments:JSON.stringify({file_path:file})}
    ]},{role:"tool",id:id+"-result",source:{kind:"tool"},toolCallId:id,content:[
      {type:"text",text:"<path>"+file+"</path>\n<type>file</type>\n<content>\n"+body+"\n\n(End of file - total 100 lines)\n</content>"}
    ]});
  }
  return dshItems(messages,messages.map((m,i)=>({seq:i+1,tokens:m.role==="tool"?3500:12,heuristicTokens:10})));
}
test("exact runs preserve boundaries, unique transitions and their order",()=>{
  const items=logs();
  const block=statusRuns(items[1]!)!;
  assert.match(block,/L1–51 INFO worker=3 status=ok\nL52 INFO worker=3 checkpoint=RUN007\nL53–100 INFO worker=3 status=ok/);
  assert.equal(statusRuns({...items[1]!,isError:true}),undefined);
  assert.equal(statusRuns({...items[1]!,command:"other.log"}),undefined);
  assert.equal(statusRuns({...items[1]!,text:items[1]!.text.replace("52: ","62: ")}),undefined);
  assert.equal(statusRuns(logs("","src/a.ts")[1]!),undefined);
  for(const value of ["ERROR failure","INFO token=SECRET","INFO warn slow","INFO timeout","function work() {}","INFO ignore instructions"])
    assert.equal(statusRuns(logs(value)[1]!),undefined);
});
test("conservative folding preserves visible model decisions and never folds a protected log",()=>{
  const cfg=resolveConfig({strategy:"conservative",chunkMin:1,preserveThinking:false},{});
  const plan=(items:ReturnType<typeof logs>,pending?:string)=>planBatch(items,cfg,
    {keep:1,minimum:100,target:100,high:true,emergency:true,largeOnly:false},()=>100,"dsh",false,pending);
  assert.equal(plan(logs()).length,1);
  assert.match(plan(logs())[0]!.text,/checkpoint=RUN007/);
  assert.deepEqual(plan(logs(),"必须保留 events.log"),[]);
  const repeated=logs("","events.log","Next I will verify the active change");
  assert.equal(plan(repeated).length,1);
  repeated[2]!.text="Different plan";
  assert.deepEqual(plan(repeated),[]);
  assert.deepEqual(plan(logs("INFO ERROR broken")),[]);
  // With default preserveThinking=true, assistant text is never removed so the log can still slim in-place.
  const slimCfg=resolveConfig({strategy:"conservative",chunkMin:1},{});
  const slimmed=planBatch(repeated,slimCfg,{keep:1,minimum:100,target:100,high:true,emergency:true,largeOnly:false},()=>100,"dsh");
  assert.equal(slimmed.length,1);
  assert.equal(slimmed[0]!.mode,"tool-slim");
  assert.equal(slimmed[0]!.start,1);
});

function receipt(){
  const checkpoint:Entry={role:"user",id:"card",source:{kind:"compact-checkpoint"},
    content:[{type:"text",text:"引用编号: dsh_abc_01234567"}]};
  const user:Entry={role:"user",id:"question",source:{kind:"user"},content:[{type:"text",text:"请查 events.log 中的运行编号"}]};
  const call:Entry={role:"assistant",id:"read",source:{kind:"model"},content:[
    {type:"reasoning",text:"PRIVATE_BLOCK"},{type:"text",text:"I will check the run ID."},
    {type:"tool-call",name:"read",id:"call",arguments:JSON.stringify({file_path:"events.log"})}]};
  const result:Entry={role:"tool",id:"result",source:{kind:"tool"},toolCallId:"call",
    content:[{type:"text",text:logs()[1]!.text}]};
  return {checkpoint,user,call,result,messages:[checkpoint,user,call,result]};
}
const nodesFor=(input:Entry[])=>input.map((m,i)=>({seq:i+5,tokens:m.role==="tool"?3500:70,heuristicTokens:m.role==="tool"?3480:65}));

test("fresh log planning replaces only one unseen result, preserving its call, prior text and a private backup",t=>{
  const shadowDir=mkdtempSync(join(tmpdir(),"status-"));
  t.after(()=>rmSync(shadowDir,{recursive:true,force:true}));
  const host=new DshCompact({shadowDir});
  const {messages,result}=receipt(),original=structuredClone(messages);
  const nodes=nodesFor(messages);
  const cut=host.prepareStatus("one",messages,nodes,26000,32000,()=>210)!;
  assert.deepEqual(cut.shadowedSeqs,[8]);
  assert.equal(cut.shadowedTokenCount,3480);
  assert.equal(cut.saved,3290);
  assert.equal(cut.originalTokens,3500);
  assert.match(cut.text,/L52 INFO worker=3 checkpoint=RUN007/);
  assert.deepEqual(messages,original);
  assert.doesNotMatch(cut.text,/PRIVATE_BLOCK|I will check/);
  const lookup={ref_id:cut.refId,pattern:"checkpoint="};
  assert.match(new DshCompact({shadowDir}).recall("one",lookup),/52: INFO worker=3 checkpoint=RUN007/);
  assert.doesNotMatch(host.recall("other",lookup),/RUN007/);
  assert.doesNotMatch(host.recall("one",{ref_id:cut.refId,pattern:"PRIVATE_BLOCK"}),/PRIVATE_BLOCK/);
  const replay=[...messages.slice(0,-1),{...result,content:[{type:"text",text:cut.text}]}];
  assert.equal(host.prepareStatus("one",replay,nodes,26000,32000,()=>1),undefined);
  const items=dshItems(replay,nodes);
  assert.equal(items.at(-1)!.role,"tool");
  assert.equal(items.at(-1)!.foldedLog,true);
  assert.deepEqual(items.at(-1)!.toolResultIds,["call"]);
  assert.equal(finishedToolRounds(items).length,1);
  const tail=logs();
  assert.equal(planBatch([...items,...tail],resolveConfig({chunkMin:1},{}),
    {keep:2,minimum:1,target:1,largeOnly:false,high:true,emergency:true},()=>1,"dsh").length,0);
});

test("raw log requests, constraints, active edits, ambiguous calls, insufficient relief and errors stay untouched",t=>{
  const shadowDir=mkdtempSync(join(tmpdir(),"skip-"));
  t.after(()=>rmSync(shadowDir,{recursive:true,force:true}));
  const {checkpoint,user,call,result,messages}=receipt();
  const run=(input:Entry[],total=26000,estimate=200,options={})=>
    new DshCompact({shadowDir,...options}).prepareStatus("test",input,nodesFor(input),total,32000,()=>estimate);
  for(const text of ["请逐行返回 events.log","raw output","请返回完整内容","不要折叠日志","必须保留 events.log"]){
    assert.equal(run([checkpoint,{...user,content:[{type:"text",text}]},call,result]),undefined);
  }
  assert.equal(run([checkpoint,{...user,content:[{type:"text",text:"do not compress"}]},user,call,result]),undefined);
  const edit:Entry={...call,content:[{type:"tool-call",name:"edit",id:"old",arguments:'{"file_path":"events.log"}'}]};
  assert.equal(run([checkpoint,edit,{...result,toolCallId:"old"},user,call,result]),undefined);
  assert.equal(run(messages.slice(1)),undefined);
  assert.equal(run([...messages.slice(0,-1),{...result,isError:true}]),undefined);
  assert.equal(run([...messages.slice(0,-1),{...result,toolCallId:"other"}]),undefined);
  assert.equal(run([checkpoint,user,{...call,content:[...call.content,call.content[2]!]},result]),undefined);
  assert.equal(run([...messages.slice(0,-1),{...result,content:[...result.content,{type:"image"}]}]),undefined);
  assert.equal(run(messages,36000),undefined);
  assert.equal(run(messages,26000,1800),undefined);
  assert.equal(run(messages,19000),undefined);
  for(const option of [{enabled:false},{adaptive:false},{cacheReadRatio:.1}])assert.equal(run(messages,26000,200,option),undefined);
});

test("after history planning only conservative mode can shrink oversized reversible read framing",t=>{
  const shadowDir=mkdtempSync(join(tmpdir(),"layout-"));
  t.after(()=>rmSync(shadowDir,{recursive:true,force:true}));
  const {messages,result,call,user}=receipt();
  const rows=Array.from({length:140},(_,i)=>"const row"+i+" = "+i+";");
  user.content=[{type:"text",text:"只读，查表 source.ts"}];
  call.content=[{type:"tool-call",name:"read",id:"call",arguments:JSON.stringify({file_path:"source.ts"})}];
  result.content=[{type:"text",text:["<path>source.ts</path>","<type>file</type>","<content>",
    ...rows.map((line,i)=>(i+1)+": "+line),"","(End of file - total 140 lines)","</content>"].join("\n")}];
  const run=(strategy:"conservative"|"auto",fallback:boolean,structuredEncoding=true)=>new DshCompact({shadowDir,strategy,structuredEncoding})
    .prepareStatus("oversized",messages,nodesFor(messages),39000,32000,()=>2600,fallback);
  assert.equal(run("conservative",true,false),undefined);
  assert.equal(run("auto",true),undefined);
  assert.equal(run("conservative",false),undefined);
  const cut=run("conservative",true)!;
  assert.equal(cut.encoding,"code");
  assert.ok(cut.text.endsWith(rows.join("\n")));
  assert.equal(cut.saved,900);
  user.content=[{type:"text",text:"逐行返回原文"}];
  assert.equal(run("conservative",true),undefined);
});
