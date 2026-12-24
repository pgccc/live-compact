// Public read-only source fixtures. Nothing downloaded here is imported or run.
// The negative compiler cases below use only locally authored, inert inputs.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdir,writeFile,readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
const ts=createRequire(import.meta.url)("typescript");
export const corpus=join(".build","hand-100","corpus");
export const digests={
  "heapq.py":"6d43277e5c76fc0f073cd388fcff852d14d068f6bb6d4886c340f8b75a1229a9",
  "calendar.py":"0010004d32c694e4afa554db2434952040819c09c438e88d465dcf6d9fb63718",
  "fractions.py":"d52d1ab9d5be26924e4914a5e40069c992bbfa68f773694c2e5ee8452d0766a0"
};
const digest=s=>createHash("sha256").update(s).digest("hex");
export async function verifiedSource(file){
  assert.ok(Object.hasOwn(digests,file));
  const text=await readFile(join(corpus,file),"utf8");
  assert.equal(digest(text),digests[file]);
  return text;
}
const words=["Payment","Ledger","Retry","Cursor","Timeout","Shard","Region","Quota","Worker","Buffer","Version","Bucket"];
const suffix=["Flag","Value","Mode","State","Id","Result","Stage","Delta","Limit","Offset","Batch","Trace"];
const symbol=(i,n)=>words[(i+n)%words.length]+suffix[(Math.floor(i/words.length)+n)%suffix.length];
const childEnv={PATH:"/usr/bin:/bin",LANG:"C",LC_ALL:"C"};
function tsErrors(n){
  const path="src/contracts/validation.ts";
  const lines=Array.from({length:40},(_,i)=>{
    const key=symbol(i,n);
    return [
      "const check"+i+": number = '"+key+"';",
      "const "+key+"Value = unknown"+key+";",
      "const validate"+i+" = {enabled:true}."+key+";",
      "const field"+i+": { "+key+": string } = {};"
    ][i%4];
  });
  const at=8+n;
  lines.splice(at,0,"const alias = staleLedgerRetry;", "const entry = staleLedger;", "const other = staleLedgerExtra;");
  const src=ts.createSourceFile(path,lines.join("\n"),ts.ScriptTarget.ES2022,true);
  const opts={noLib:true,strict:true,noEmit:true};
  const host=ts.createCompilerHost(opts);
  host.getSourceFile=f=>f===path?src:undefined;
  host.fileExists=f=>f===path;host.readFile=f=>f===path?src.text:undefined;
  const program=ts.createProgram([path],opts,host);
  return program.getSemanticDiagnostics().map(d=>{
    const pos=src.getLineAndCharacterOfPosition(d.start);
    const detail=ts.flattenDiagnosticMessageText(d.messageText," ");
    return {path,line:pos.line+1,col:pos.character+1,kind:"TS"+d.code,detail,
      excerpt:lines[pos.line],target:pos.line===at+1};
  });
}
function cppErrors(n){
  const path="src/native/dispatch.cpp";
  const lines=Array.from({length:40},(_,i)=>{
    const key=symbol(i,n);
    return ["int slot"+i+" = missing"+key+";", "struct "+key+" { void bad() { return 3; } };",
      "int *ptr"+key+" = "+(i+1)+";", "using Type"+i+" = Unknown"+key+";"][i%4];
  });
  const at=11+n;
  lines.splice(at,0,"int old = absentQueueRetry;","int live = absentQueue;","int other = absentQueueLocal;");
  const input='#line 1 "'+path+'"\n'+lines.join("\n");
  let raw;
  try{
    execFileSync("clang",["-x","c++","-std=c++17","-nostdinc","-ferror-limit=0","-fsyntax-only","-fno-color-diagnostics","-"],{input,env:childEnv,stdio:"pipe"});
  }catch(e){if(e.status!==1)throw e;raw=e.stderr.toString();}
  assert.ok(raw);
  return raw.split("\n").flatMap(row=>{
    const m=/^src\/native\/dispatch\.cpp:(\d+):(\d+): error: (.+)$/.exec(row);
    return m?[{path,line:+m[1],col:+m[2],kind:"error",detail:m[3],excerpt:lines[+m[1]-1],target:+m[1]===at+2}]:[];
  });
}
function pyErrors(n){
  const examples=Array.from({length:40},(_,i)=>{
    const key=symbol(i,n);
    return ["def load"+key+"(arg, arg): pass", "if has"+key+"\n    pass", "return fetch"+key+"()",
      "class "+key+":\npass", "import "+key+" as", "def save"+key+"(flag=True, data): pass",
      "def move"+key+"():\n  nonlocal "+key, "break # "+key][i%8];
  });
  const at=7+n;
  examples.splice(at,0,"def restoreStateRetry(x) pass","def restoreState(flag=True, mode): pass","def restoreStateOld(x) pass");
  const path="src/services/restore.py";
  const code='import json,sys\nfor i,s in enumerate(json.load(sys.stdin)):\n try:compile("\\n"*(i*4)+s,"sample.py","exec")\n except SyntaxError as e:print(json.dumps([i,e.lineno,e.offset or 1,type(e).__name__,e.msg]))';
  const raw=execFileSync("python3",["-I","-S","-c",code],{input:JSON.stringify(examples),encoding:"utf8",env:childEnv});
  return raw.trim().split("\n").map(row=>{
    const [i,line,col,kind,detail]=JSON.parse(row);
    return {path,line,col,kind,detail,excerpt:examples[i].replaceAll("\n"," "),target:i===at+1};
  });
}
export function diagnostics(n,which){
  const parts=[tsErrors(n),cppErrors(n),pyErrors(n)];
  const rows=[];
  for(let j=0;j<Math.max(...parts.map(x=>x.length));j++)for(let i=0;i<3;i++){
    const part=parts[(j+i)%3];
    if(part[j])rows.push(part[j]);
  }
  const target=parts[which].find(x=>x.target);
  assert.ok(target&&target.col>0&&parts.every(p=>p.length>=36));
  const lines=rows.map(d=>d.path+":"+d.line+":"+d.col+": "+d.kind+": "+d.detail+" | "+d.excerpt);
  assert.ok(lines.every(l=>l.length<500&&!/\/Users\/|\/tmp\/|\/home\/|\/private\/|\\Users\\/.test(l)));
  const unique=new Set(lines.map(l=>l.replace(/\d+/g,"#"))).size;
  assert.ok(unique>=lines.length*.93);
  return {content:lines.join("\n"),answer:[target.kind,target.line,target.col],
    marker:["staleLedger;","absentQueue;","restoreState(flag"][which],unique,rows:lines.length};
}
if(import.meta.main){
  await mkdir(corpus,{recursive:true,mode:0o700});
  for(const [file,expected]of Object.entries(digests)){
    try{await verifiedSource(file);}catch(e){
      if(e.code!=="ENOENT")throw e;
      const r=await fetch("https://raw.githubusercontent.com/python/cpython/v3.12.8/Lib/"+file,{redirect:"error"});
      assert.ok(r.ok);
      const txt=await r.text();
      assert.equal(digest(txt),expected);
      await writeFile(join(corpus,file),txt,{flag:"wx",mode:0o600});
    }
    const s=await verifiedSource(file);
    console.log(file,s.trimEnd().split("\n").length,Buffer.byteLength(s));
  }
  for(let i=0;i<3;i++){
    const d=diagnostics(3+i,i);
    console.log(i,d.unique,d.rows,d.content.length,d.answer);
  }
}
