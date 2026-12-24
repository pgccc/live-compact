import {test} from "node:test";
import assert from "node:assert/strict";
import {dshItems} from "../src/adapters/dsh.js";
import {expandLayout,pythonFocus,sourceLayout} from "../src/core/source-layout.js";

function item(path:string,raw:string[]){
  const body=["<path>"+path+"</path>","<type>file</type>","<content>",
    ...raw.map((line,n)=>n+1+": "+line),"","(End of file - total "+raw.length+" lines)","</content>"].join("\n");
  return dshItems([
    {id:"assistant",role:"assistant",source:{kind:"model"},content:[{type:"tool-call",name:"read",id:"a",arguments:JSON.stringify({file_path:path})}]},
    {id:"tool",role:"tool",source:{kind:"tool"},toolCallId:"a",content:[{type:"text",text:body}]}
  ],[{seq:1,tokens:90,heuristicTokens:90},{seq:2,tokens:7000,heuristicTokens:7000}])[1]!;
}
const header=["\"\"\"The following lines are examples.","def target(n):","    return 123","\"\"\""];
const chain=["def inc(n):","    return n+1","", "def decorate(n):","    return inc(n)*2","",
  "def target(n):","    # this line must survive","    return decorate(n)+inc(n)","",
  "def ignore_me(n):","    return -7"];
const raw=[...header,...chain,...Array(120).fill("# data that does not define the target")];
const prompt="只读，读取 tasks.py，根据 target(3) 实现返回什么？";
test("only explicit scoped read-only questions may use a Python function slice",()=>{
  const original=item("tasks.py",raw);
  const whole=sourceLayout(original,prompt)!;
  assert.equal(whole.kind,"code");
  assert.deepEqual(whole.block.split("\n").slice(1),raw);
  const focus=sourceLayout(original,prompt,true)!;
  assert.equal(focus.kind,"focus");
  assert.match(focus.block,/L5–6\ndef inc/);
  assert.match(focus.block,/def decorate/);
  assert.match(focus.block,/def target\(n\):\n    # this line must survive/);
  assert.doesNotMatch(focus.block,/return 123|ignore_me/);
  assert.equal(sourceLayout(original,"inspect tasks.py",true)?.kind,"code");
  assert.equal(sourceLayout(original,prompt+"第 2 行",true),undefined);
  assert.equal(sourceLayout(original,prompt+"还要 inc",true)?.kind,"code");
  assert.equal(sourceLayout({...original,command:"other.py"},prompt,true),undefined);
  assert.equal(sourceLayout({...original,isError:true},prompt,true),undefined);
  assert.equal(sourceLayout({...original,text:original.text.replace("17: ","18: ")},prompt,true),undefined);
  assert.equal(sourceLayout(item("tasks.py",[...raw,"# password=private"]),prompt,true),undefined);
  assert.equal(pythonFocus([...raw,"def inc(n):","    return -9"],"tasks.py",prompt),undefined);
  assert.equal(pythonFocus([...raw,"\"\"\""],"tasks.py",prompt),undefined);
  assert.equal(pythonFocus(["@wrapped",...chain.slice(6)],"tasks.py",prompt),undefined);
});
test("mixed diagnostics preserve every message, location and uncommon context in sequence",()=>{
  const names=["lib/core/constraints.ts","src/engine/check.cpp","app/router/items.py"];
  const rows=Array.from({length:121},(_,i)=>names[i%3]+":"+i+":19: error: missing field "+i);
  rows.splice(51,0,"rare.j:1:3: single occurrence"," ^-- context","","   next line");
  const packed=sourceLayout(item("mixed.log",rows),"从诊断定位源文件行号")!;
  assert.equal(packed.kind,"mixed");
  const [, ...lines]=packed.block.split("\n");
  const paths=lines.slice(0,3).map(line=>line.split("=")[1]!);
  assert.deepEqual(expandLayout(lines.slice(3),paths),rows);
  assert.ok(lines.includes("rare.j:1:3: single occurrence"));
  assert.equal(sourceLayout(item("mixed.log",[...rows,"§1:spoof"]),"location"),undefined);
  assert.equal(sourceLayout(item("mixed.log",rows.map((r,i)=>i+"-"+r)),"location"),undefined);
  assert.equal(expandLayout(["§5:1:3"],[])[0],undefined);
});

test("nonlocal bindings, dispatch tables and reassignments retain complete source",()=>{
  for(const expr of [
    "return offset+n","return rules.load(n)","return handlers[n](n)",
    "return load(n)","return getattr(rules, name)(n)","return globals()['handler'](n)",
    "global offset\n    offset += n\n    return offset"
  ]){
    const code=["from rules import load","offset=3","def target(n):",...("    "+expr).split("\n"),...Array(115).fill("# example")];
    const result=sourceLayout(item("tasks.py",code),prompt,true)!;
    assert.equal(result.kind,"code");
    assert.deepEqual(result.block.split("\n").slice(1),code);
  }
  for(const suffix of ["inc = alternative","target = wrap(target)","from external import inc"]){
    assert.equal(pythonFocus([...raw,suffix],"tasks.py",prompt),undefined);
  }
  assert.equal(pythonFocus(raw,"tasks.py",prompt+" 考虑跨文件依赖"),undefined);
  assert.equal(pythonFocus(["def target(n, handler=registry):","    return handler(n)",...raw.slice(18)],"tasks.py",prompt),undefined);
});

test("rollback hooks, star imports and destructuring can replace an otherwise local function",()=>{
  for(const suffix of [["def restore():","    global inc","    inc = old"],
    ["globals()['target'] = replacement"],["target: Callable = new"],["inc, other = other, inc"],["from hooks import *"]]){
    assert.equal(pythonFocus([...raw,...suffix],"tasks.py",prompt),undefined);
  }
});
