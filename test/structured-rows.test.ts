import {test} from "node:test";
import assert from "node:assert/strict";
import {structuredRows,expandRows} from "../src/core/structured-rows.js";
import {dshItems} from "../src/adapters/dsh.js";

function input(file:string,lines:string[]){
  const text=["<path>"+file+"</path>","<type>file</type>","<content>",
    ...lines.map((line,i)=>i+1+": "+line),"","(End of file - total "+lines.length+" lines)","</content>"].join("\n");
  return dshItems([
    {role:"assistant",id:"read",source:{kind:"model"},content:[{type:"tool-call",name:"read",id:"c",arguments:JSON.stringify({file_path:file})}]},
    {role:"tool",id:"out",source:{kind:"tool"},toolCallId:"c",content:[{type:"text",text}]},
  ],[{seq:1,tokens:50,heuristicTokens:50},{seq:2,tokens:5000,heuristicTokens:5000}])[1]!;
}
const table=Array.from({length:200},(_,i)=>"export const code"+i+" = { region: "+(i%5)+", units: "+i+", enabled: true } as const;");
const logs=Array.from({length:160},(_,i)=>i%3?
  "INFO service=example operation=check run="+String(i).padStart(5,"0")+" jitter="+(i*7919%65521):
  '{"level":"info","message":"received batch","id":'+i+'}');
const diagnostics=table.map((_,i)=>"packages/generated/maps/schema-"+(i%5)+".ts("+(i+1)+",11): error TS2322: Type 'string' is not assignable to type 'number'.");
test("numeric row templates restore every byte of the numbered content without extrapolating IDs",()=>{
  for(const [file,lines,kind] of [["events.log",logs,"log"],["generated.ts",table,"source"],["compile.log",diagnostics,"compiler"]] as const){
    const data=[...lines];
    data.splice(51,0,"WARN mismatched ID 0050","ERROR failure at tokenization","  at app.ts:53:1","", "export function lookup(n:number){return n+1;}");
    const packed=structuredRows(input(file,data),"check lookup and region")!;
    assert.equal(packed.kind,kind);
    assert.ok(packed.encoded>100);
    assert.deepEqual(expandRows(packed.block.slice(packed.block.indexOf("\n")+1)),data);
    assert.match(packed.block,/52: WARN mismatched ID 0050/);
    assert.match(packed.block,/56: export function lookup/);
    if(kind==="log")assert.match(packed.block,/00001/);
    if(kind==="compiler")assert.match(packed.block,/error TS2322/);
  }
});
test("requested symbols and neighboring declarations remain verbatim, unrelated high-entropy data stays raw",()=>{
  const packed=structuredRows(input("generated.ts",table),"Read code151")!;
  for(const i of [150,151,152])assert.ok(packed.block.includes((i+1)+": "+table[i]));
  assert.equal(structuredRows(input("app.ts",table.map((_,i)=>"export function unit"+i+"(){return "+i+";}")),"read"),undefined);
  assert.equal(structuredRows(input("records.log",table.map((_,i)=>String(i)+"-unique-unstructured")),"read"),undefined);
  const raw=input("events.log",logs);
  for(const patch of [{isError:true},{hasAttachment:true},{toolName:"bash"},{command:"else.log"},
    {text:raw.text.replace("1: ","8: ")},{text:raw.text.replace("INFO","INFO password=abc")},
    {text:raw.text.replace("INFO","INFO ¤")},{text:raw.text.slice(0,-20)}])
    assert.equal(structuredRows({...raw,...patch},"read"),undefined);
  for(const text of ["@1 hi¤\n1@1 5","@0 xx¤\n2@0 1","1@0 2","@0 hi¤\n1@0 1 2","@0 test¤\n1@0 ?"])
    assert.equal(expandRows(text),undefined);
});
