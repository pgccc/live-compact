// Independent retry scheduler. Only expressions in the declared module language
// are accepted. Generated source, compiler and artifacts stay in the fixture.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {join} from "node:path";
import {copyFile,readFile,writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
import assert from "node:assert/strict";
import {fixture} from "./dsh-strategy-ab.mjs";

const exec=promisify(execFile);
export const modules=["limit.ts","delay.ts","route.ts"];
export const language='n 为非负整数，p 为布尔优先级。可用整数、比较、加减乘、三元、Math.min/max、本模块导入的 limit(p)、delay(n,p)，以及字符串 "drop"、"run"、"wait"。';
const header=[
  'export function limit(p: boolean): number',
  'import { limit } from "./limit";\nexport function delay(n: number, p: boolean): number',
  'import { delay } from "./delay";\nexport function route(n: number, p: boolean): string'
];
function source(index,expr){return header[index]+" { return "+expr+"; }\n";}
export function formula(file,expr){
  const i=modules.indexOf(file);
  if(i<0||typeof expr!=="string"||!expr.trim()||expr.length>200)return;
  let rest=expr;
  if(i===2)rest=rest.replace(/(["'])(drop|run|wait)\1/g,"0").replace(/\bdelay\s*\(\s*n\s*,\s*p\s*\)/g,"0");
  if(i===1)rest=rest.replace(/\blimit\s*\(\s*p\s*\)/g,"0");
  if(i>0)rest=rest.replace(/\bn\b/g,"0");
  rest=rest.replace(/\bp\b/g,"0").replace(/\bMath\.(min|max)(?=\s*\()/g,"");
  if(!/^[0-9 ()?:+*<>=!,\-]+$/.test(rest)||/=>|\+\+|--|\*\*|(?<![<>=!])=(?!=)/.test(rest))return;
  return source(i,expr.trim());
}

export function oracle(n,p,stage){
  const cap=stage===0?(p?4:2):(p?6:3);
  let wait=0;
  if(n>=cap)wait=-1;
  else if(n>0)wait=stage===0?n*2:stage===1?(p?n:3*n):Math.min(6,n*n);
  const run=stage===0?0:stage===1?1:2;
  return [cap,wait,wait<0?"drop":wait<=run?"run":"wait"];
}
const specs=[
  'limit(p) 优先任务为4，普通为2。delay(n,p) 若 n >= limit(p) 返回 -1，否则返回 2*n。route(n,p) 根据 delay(n,p) 返回值，负数为 "drop"，零为 "run"，其余为 "wait"。',
  'limit(p) 优先任务为6，普通为3。delay(n,p) 若 n >= limit(p) 返回 -1，否则优先为 n，普通为 3*n。route(n,p) 按 delay(n,p) 返回值，负数为 "drop"，0 到 1 为 "run"，其余为 "wait"。',
  '保留第二版 limit(p)。delay(n,p) 若 n >= limit(p) 返回 -1，否则返回 n*n 与 6 中的较小值。route(n,p) 按 delay(n,p) 返回值，负数为 "drop"，0 到 2 为 "run"，其余为 "wait"。'
];
export function tasks(round){
  // Keep the same early memory probes as the pricing suite, with disjoint IDs and boundaries.
  const {files,ticket,first,jobs}=fixture(round+10,true);
  for(const f of files)f.content=f.content.split("\n").slice(0,142).join("\n");
  jobs[12][0]=jobs[12][0].replace("最后一问。","");
  const code=stage=>["工程交付。实际修改"+(stage===2?" delay.ts 和 route.ts":" limit.ts、delay.ts、route.ts")+
    " 并构建。请使用工具检查源码、写入，最后一次修改后必须构建通过。n 是非负重试次数，p 为布尔值，true 表示优先。"+
    specs[stage]+" delay 必须调用 limit，route 必须调用 delay。通过时 value 填字符串 PASS，否则填 FAIL。","PASS"];
  const calc=(stage,index,p,ns)=>["按第"+(stage+1)+"版规范，"+(p?"优先":"普通")+"任务，n 依次是 "+JSON.stringify(ns)+
    "，给出 "+modules[index].slice(0,-3)+" 的返回值数组。",ns.map(n=>oracle(n,p,stage)[index])];
  const limit=stage=>["按第"+(stage+1)+"版规范，依次给出普通和优先任务的重试上限，value 用数组。",[false,true].map(p=>oracle(0,p,stage)[0])];
  const replay=i=>[...jobs[i]];
  jobs.push(
    ["工程诊断。实际调用 build 检查项目，不修改文件。value 填首次构建输出的错误类别字符串，保留大小写。","SyntaxError"],
    code(0),limit(0),calc(0,1,true,[0,1,3,4]),calc(0,2,false,[0,1,2]),
    ["第一版中优先任务 n 为 2 时 delay 比普通任务多几秒？按两个数值直接相减。",5],
    ["请回忆首次构建报错类别。","SyntaxError"],replay(4),replay(1),replay(3),calc(0,2,true,[2,4]),replay(7),
    code(1),limit(1),calc(1,1,false,[0,2,3]),calc(1,2,true,[1,2,5,6]),
    ["第二版普通任务首次被丢弃的 n 是多少？",3],
    ["n=2 的普通任务，按第一、第二版顺序给出 route 的返回值数组。",["drop","wait"]],replay(8),
    ["最早审阅的 legacy.ts 中 retryRequest 输入 "+(round+13)+" 时的返回值。",3*(round+13)],replay(4),
    calc(1,1,true,[2,5,6]),calc(1,2,false,[0,1,3]),
    code(2),limit(2),calc(2,1,true,[0,1,2,3,5,6]),calc(2,2,false,[0,1,2,3]),
    ["第三版中未丢弃任务最大退避秒数是多少？",6],
    ["按三版发布顺序给出普通任务 n=2 时 delay 的返回值数组。",[-1,6,4]],
    ["按三版发布顺序给出优先任务 n=1 时 route 的返回值数组。",["wait","run","run"]],
    replay(1),replay(5),calc(2,2,true,[1,3,5,6]),
    ["回顾首次构建报错类别及第二版优先任务重试上限，value 为数组。",["SyntaxError",6]],
    replay(12),replay(7),calc(2,1,false,[0,2,3]),
    ["最后一问，依次返回最初批次号 batchCode、首次构建错误类别和第三版普通任务 n=3 时的 route，value 为数组。",[jobs[4][1],"SyntaxError","drop"]]
  );
  assert.equal(jobs.length,51);
  return {files,ticket,jobs,first:first.replace("不要执行额外操作","仅工程诊断或工程交付时可调用工具，最终答复才使用 JSON")};
}
export const dryExpressions=[
  ["p?4:2","n>=limit(p)?-1:n*2",'delay(n,p)<0?"drop":delay(n,p)===0?"run":"wait"'],
  ["p?6:3","n>=limit(p)?-1:p?n:n*3",'delay(n,p)<0?"drop":delay(n,p)<=1?"run":"wait"'],
  [null,"n>=limit(p)?-1:Math.min(n*n,6)",'delay(n,p)<0?"drop":delay(n,p)<=2?"run":"wait"']
];
const builder=String.raw`const ts=require('./compiler.cjs'),fs=require('node:fs');
const stage=Number(process.argv[2]),names=['limit','delay','route'];
const expected=${oracle.toString()};
fs.rmSync("dist",{recursive:true,force:true});
const program=ts.createProgram([...names.map(k=>k+'.ts'),'types.d.ts'],{strict:true,noLib:true,skipLibCheck:true,
 module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,outDir:"dist",noEmitOnError:true,declaration:true});
const syntax=program.getSyntacticDiagnostics(),errors=[...syntax,...program.getSemanticDiagnostics()];
if(errors.length){
  console.log('BUILD FAIL '+(syntax.length?'SyntaxError':'TypeError'));
  for(const e of errors.slice(0,6))console.log(e.file.fileName.split('/').at(-1)+' TS'+e.code+' '+ts.flattenDiagnosticMessageText(e.messageText,' '));
  process.exit(1);
}
if(program.emit().emitSkipped)throw Error("No output");
const f=names.map(k=>{
  if(!fs.existsSync('dist/'+k+'.d.ts'))throw Error('Missing declaration');
  return require('./dist/'+k+'.js')[k];
});
for(const p of [false,true])for(const n of [0,1,2,3,4,5,6,9]){
  const values=[f[0](p),f[1](n,p),f[2](n,p)],answer=expected(n,p,stage);
  for(const [i,value]of values.entries())if(value!==answer[i]){
    console.log('BUILD FAIL TestError '+names[i]+' n='+n+' p='+p+' expected '+answer[i]+' actual '+value);
    process.exit(1);
  }
}
console.log("BUILD PASS typecheck declarations integration");
`;
export async function createProject(dir){
  await copyFile(createRequire(import.meta.url).resolve("typescript"),join(dir,"compiler.cjs"));
  await writeFile(join(dir,"types.d.ts"),"interface Array<T>{} interface Boolean{} interface Function{} interface CallableFunction{} interface NewableFunction{} interface IArguments{} interface Number{} interface Object{} interface RegExp{} interface String{} declare const Math:{ min(a:number,b:number):number;max(a:number,b:number):number };");
  await writeFile(join(dir,"build.cjs"),builder);
  for(const [i,expr]of ["p ? 2 : (1","n >= ceiling(p) ? -1 : n",'"wait"'].entries())
    await writeFile(join(dir,modules[i]),source(i,expr));
}
export async function verifyProject(dir,stage){
  try{
    const code=await Promise.all(modules.map(f=>readFile(join(dir,f),"utf8")));
    if(!/return .*\blimit\s*\(/.test(code[1])||!/return .*\bdelay\s*\(/.test(code[2]))return false;
    const {stdout}=await exec(process.execPath,["--permission","--allow-fs-read=.","-e",
      "const [l,d,r]=['limit','delay','route'].map(k=>require('./dist/'+k+'.js')[k]);console.log(JSON.stringify([false,true].flatMap(p=>Array.from({length:121},(_,n)=>[l(p),d(n,p),r(n,p)]))))"],
      {cwd:dir,env:{},timeout:5000});
    assert.deepEqual(JSON.parse(stdout),[false,true].flatMap(p=>Array.from({length:121},(_,n)=>oracle(n,p,stage))));
    return true;
  }catch{return false;}
}
