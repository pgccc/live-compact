import test from "node:test";
import assert from "node:assert/strict";
import { buildEvidence } from "../src/core/build-evidence.js";

type Entry=Parameters<typeof buildEvidence>[0][number];
const user=(text:string):Entry=>({role:"user",source:{kind:"user"},content:[{type:"text",text}]});
const card:Entry={role:"user",source:{kind:"compact-checkpoint"},content:[]};
const task=user("本轮实现第1版。请修改多个文件并构建。");
const ask="按第一版给出 compute 的返回值数组。";
const tool=(id:string,name:string,data:object,output:string):Entry[]=>[
  {role:"assistant",source:{kind:"model"},content:[{type:"tool-call",id,name,arguments:JSON.stringify(data)}]},
  {role:"tool",toolCallId:id,content:[{type:"text",text:output}]},
];
const write=(name:string,expr:string,file=name+".ts")=>tool(name,"write",{
  file_path:"/fixture/"+file,content:"export function "+name+"(n: number): number { return "+expr+"; }\n",
},"success");
const checked=tool("b","bash",{command:"npm run build"},"BUILD PASS");
const history=[card,task,...write("base","n*2"),...write("compute","base(n) + 1"),...checked];
const lookup=(messages:Entry[],query=ask)=>buildEvidence(messages,query,"q");
test("recent verified writes supply scoped evidence, never values guessed from a previous reply",()=>{
  const bad:Entry={role:"assistant",source:{kind:"model"},content:[{type:"text",text:"SECRET guessed result 4298"}]};
  const msg=lookup([...history,bad])!;
  assert.match(msg,/base\.ts.*return n\*2/);
  assert.match(msg,/compute\.ts.*return base\(n\) \+ 1/);
  assert.doesNotMatch(msg,/SECRET|fixture|4298/);
  const cue:Entry={role:"user",source:{kind:"live-compact-build",questionId:"first"},content:[]};
  const next=[...history,cue,user("第一版 base 对 [1,2] 的返回值数组？"),
    {...bad,content:[{type:"text",text:'{"value":[2]}'}]}];
  assert.match(lookup(next)!,/compute\.ts/);
  assert.doesNotMatch(lookup(next)!,/base\.ts/);
  assert.equal(buildEvidence(next,ask,"first"),undefined);
  assert.equal(lookup([...next,user("继续"),user("继续")]),undefined);
  assert.equal(lookup([...history,...Array(9).fill(cue)]),undefined);
});
test("version conflicts, missing or stale validation and unpaired tools cannot produce evidence",()=>{
  for(const q of ["第二版 compute 返回什么？","对比第一版和第二版 compute 返回值","请重新修改第1版 compute 返回值",
    "foo.ts 第1版 compute 的返回值","第1版 other 的返回值","compute 返回什么？"])assert.equal(lookup(history,q),undefined,q);
  assert.ok(lookup(history,"刚刚构建的 compute 返回什么？"));
  assert.equal(lookup([card,user("修改并构建"),...history.slice(2)]),undefined);
  for(const m of [history.slice(1),history.slice(0,-1),[...history,...write("more","n")],
    [...history,card],[...history,user("回滚上次改动")],[...history,...tool("e","edit",{},"ok")],
    [...history.slice(0,-2),...tool("b","bash",{command:"echo BUILD PASS"},"BUILD PASS")],
    [...history.slice(0,-2),...tool("b","build",{},"BUILD PASS\nFAIL error")],
    [...history.slice(0,-1),{...history.at(-1)!,isError:true}],
    [...history.slice(0,-1),{...history.at(-1)!,toolCallId:"unpaired"}],
    [card,task,...write("compute","1"),...write("compute","2","second.ts"),...checked],
    [card,task,...write("compute","n /* secret */"),...checked],
    [card,task,...write("compute","n + 1; another()"),...checked]
  ])assert.equal(lookup(m),undefined);
});

test("a plausible, well-formed previous result cannot replace evidence for another function",()=>{
  const cue:Entry={role:"user",source:{kind:"live-compact-build",questionId:"first"},content:[]};
  const prior=[...history,cue,user("第一版 base 对 [0,1] 的返回值数组")];
  const answer=(value:string):Entry=>({role:"assistant",source:{kind:"model"},content:[{type:"text",text:value}]});
  const note=lookup([...prior,answer('{"value":[0,2]}')]);
  assert.match(note!,/compute\.ts/);
  assert.doesNotMatch(note!,/base\.ts/);
  assert.equal(lookup([...prior,answer('{"value":[0,8]}')]),note);
  assert.equal(lookup([...prior,answer('{"value":["SECRET"]}')]),note);
});

test("a verified caller keeps its identity while an imported callee changes across two builds",async()=>{
  const {linkedBuildEvidence}=await import("../src/core/build-evidence.js");
  const wrote=(id:string,path:string,content:string)=>tool(id,"write",{file_path:"app/"+path,content},"done");
  const caller='import { advance } from "./transition";\nexport function apply(s: number, e: number): number { return advance(s,e); }';
  const before="export function advance(s: number, e: number): number { return e===0?1:0; }";
  const after="export function advance(s: number, e: number): number { return e===2?0:e===1||s===2?2:1; }";
  const one=[card,user("本轮实现第4版。修改并构建"),...wrote("one","entry.ts",caller),
    ...wrote("two","transition.ts",before),...checked];
  const two=[user("本轮实现第5版。修改并构建，其余第四版规则保持。"),
    ...wrote("three","transition.ts",after),...tool("build5","bash",{command:"npm run build"},"BUILD PASS")];
  const all=[...one,...two];
  const ask=(messages:Entry[],q="按第5版，apply(2,0) 返回值是多少？")=>linkedBuildEvidence(messages,q,"target");
  assert.match(ask(all)!,/advance\(s,e\).*\n.*s===2/);
  assert.doesNotMatch(ask(all)!,/app\/|e===0\?1:0/);
  assert.equal(ask(all,"按第四版，apply(2,0) 的返回值？"),undefined);
  assert.equal(ask(all,"按第四、第五版对比 apply(2,0) 返回值"),undefined);
  assert.equal(ask(all.slice(0,-1)),undefined);
  assert.equal(ask([...all,user("回滚刚才的修改")]),undefined);
  assert.equal(ask([...all,...wrote("later","transition.ts",before)]),undefined);
  assert.equal(ask([...one,two[0]!,...wrote("x","other/transition.ts",after),...two.slice(-2)]),undefined);
});

test("nested unchanged modules map distinct callee revisions by path, not transcript order or old answers",async()=>{
  const {linkedBuildEvidence}=await import("../src/core/build-evidence.js");
  const wrote=(name:string,content:string)=>tool(name,"write",{file_path:"lib/"+name+".ts",content},"ok");
  const outer='import { middle } from "./middle";\nexport function caller(s: number, e: number): number { return middle(s,e)+1; }';
  const middle='import { inner } from "./inner";\nexport function middle(s: number, e: number): number { return inner(s,e)*2; }';
  const inner=(n:number)=>"export function inner(s: number, e: number): number { return s+e+"+n+"; }";
  const one=[card,user("本轮实现第4版。修改并构建"),...wrote("inner",inner(4)),...wrote("middle",middle),
    ...wrote("caller",outer),...checked];
  const two=[user("本轮实现第5版。修改并构建"),...wrote("inner",inner(5)),...checked];
  const all=[...one,...two];
  const current="按第5版，caller(1,2) 返回值是多少？",both="对比第四、第五版，caller(1,2) 的结果数组？";
  const ask=(h:Entry[],q=both)=>linkedBuildEvidence(h,q,"target");
  assert.match(ask(all,current)!,/caller[\s\S]*middle[\s\S]*inner[\s\S]*s\+e\+5/);
  assert.doesNotMatch(ask(all,current)!,/s\+e\+4/);
  assert.match(ask(all)!,/第4版[\s\S]*s\+e\+4[\s\S]*第5版[\s\S]*s\+e\+5/);
  assert.equal(ask(all,"对比第三、第五版，caller(1,2) 的结果数组？"),undefined);
  assert.equal(ask([...one,...two.slice(0,-1)]),undefined);
  const stale=[...all,user("撤销旧版本，回滚")];
  assert.equal(ask(stale),undefined);
  assert.equal(ask([card,one[1]!,...wrote("middle",middle.replace("./inner","./alias")),
    ...wrote("inner",inner(4)),...wrote("caller",outer),...checked,...two]),undefined);
  const cycle='import { caller } from "./caller";\nexport function inner(s: number, e: number): number { return caller(s,e); }';
  assert.equal(ask([...one,two[0]!,...wrote("inner",cycle),...checked]),undefined);
});
