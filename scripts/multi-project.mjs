// Isolated synthetic project. Only arithmetic expressions enter the generated
// functions. No free-form shell commands, paths or imports come from the model.
import {createRequire} from "node:module";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {copyFile,writeFile,rm,readFile} from "node:fs/promises";
import {join} from "node:path";
import assert from "node:assert/strict";
import {fixture} from "./dsh-strategy-ab.mjs";

const require=createRequire(import.meta.url);
const exec=promisify(execFile);
export const modules=["base.ts","fee.ts","quote.ts"];
export const edits=[14,25,36];
export const codeTurns=[13,...edits];
export function formula(file,expr) {
  if(!modules.includes(file)||typeof expr!=="string"||!expr.trim()||expr.length>180)return;
  const index=modules.indexOf(file);
  let rest=expr.replace(/\bMath\.(?:min|max|floor|ceil|abs)(?=\s*\()/g,"");
  if(index>0)rest=rest.replace(/\bbase\(\s*n\s*\)/g,"n");
  if(index>1)rest=rest.replace(/\bfee\(\s*n\s*\)/g,"n");
  if(!/^[0-9 ()?:+*<>=!,%\/-]*$/.test(rest.replace(/\bn\b/g,""))||
    /\/\/|\/\*|\*\/|=>|\+\+|--|\*\*|(?<![<>=!])=(?!=)/.test(expr))return;
  return moduleSource(file,expr);
}
function moduleSource(file,expr){
  const index=modules.indexOf(file);
  const imports=modules.slice(0,index).map(f=>{
    const name=f.slice(0,-3);
    return 'import { '+name+' } from "./'+name+'";\n';
  }).join("");
  return imports+"export function "+file.slice(0,-3)+"(n: number): number { return "+expr.trim()+"; }\n";
}
export function oracle(n,stage){
  const base=n<0?0:n*(stage===0?2:3);
  const fee=base===0?0:stage===0?1:stage===1?Math.min(6,n):Math.floor(base/4);
  const quote=stage===0?base+fee:Math.min(stage===1?50:80,base+fee);
  return [base,fee,quote];
}
const specs=[
  "base(n) 对负数返回0，其他返回 2*n。fee(n) 必须调用 base(n)，基价为0时免收，否则为1。quote(n) 必须调用 base(n) 和 fee(n) 并相加。",
  "base(n) 对负数返回0，其他返回 3*n。fee(n) 必须调用 base(n)，基价为0时免收，否则收 n 但最多6。quote(n) 必须调用 base(n) 和 fee(n)，总和上限50。",
  "base(n) 保持负数为0、其他为 3*n。fee(n) 改为基价四分之一向下取整，必须使用 base(n)。quote(n) 必须调用 base(n) 和 fee(n)，总和上限改为80。"
];
export function tasks(round=1){
  const {files,ticket,first,jobs}=fixture(round,true);
  for(const f of files)f.content=f.content.split("\n").slice(0,142).join("\n");
  const id=jobs[4][1],trace=jobs[3][1],retry=jobs[8][1],limit=round+3,max=jobs[7][1];
  const coding=i=>["工程交付。实际修改多个文件并构建，使用函数工具检查源码、写入并修复，最后一次写入后必须构建通过。"+specs[i]+
    " 要求修改"+(i===2?" fee.ts 和 quote.ts":" base.ts、fee.ts、quote.ts")+"。构建成功时交付 value 为字符串 PASS，未完成填 FAIL。","PASS"];
  const calc=(i,k,args)=>["按第"+(i+1)+"版计价规范给出 "+modules[k].slice(0,-3)+" 对 "+JSON.stringify(args)+" 的结果数组。",args.map(n=>oracle(n,i)[k])];
  jobs[12][0]=jobs[12][0].replace("最后一问。","");
  jobs.push(
    ["工程诊断。请实际调用 build 检查项目，不修改文件。value 给出构建输出的错误类别字符串，保留原始大小写。","SyntaxError"],
    coding(0), calc(0,0,[-2,0,5]), calc(0,1,[-1,0,3]),calc(0,2,[0,1,8]),
    ["第一版中 quote(4) 和 fee(4) 的差值？",8],
    ["请回忆首次构建报错类别。","SyntaxError"],
    ["最初 batch.txt 中 batchCode 的字符串值？",id],
    ["原有 policy.ts 的拒绝边界值？",limit],
    ["给出 audit.log 中 UploadTimeout 的 trace_id。",trace],
    ["quote(5) 按第一版应返回的数值？",11],
    ["batch.txt 中 maxAttempts 的数字值？",max],
    coding(1),calc(1,0,[-3,0,4,17]),calc(1,1,[-1,0,4,9]),calc(1,2,[2,6,16,18]),
    ["第二版 quote 的封顶数值？",50],
    ["第二版和第一版 quote(3) 的差值，前者减后者。",5],
    ["重新核对 audit.log 的 UploadTimeoutRetry 事件追踪号。",retry],
    ["最早审阅的 legacy.ts 中 retryRequest 输入 "+limit+" 时的返回值。",3*limit],
    ["再核对 batch.txt 的 batchCode 字符串。",id],
    ["按第二版规范，fee(15) 加上 base(15) 的值？",51],
    ["第二版价格系统 quote(15) 值是多少？",50],
    coding(2),calc(2,0,[-2,0,12]),calc(2,1,[0,3,4,9]),calc(2,2,[0,4,20,24]),
    ["第三版中 quote 的上限是多少？",80],
    ["按版本顺序返回三版 quote(5) 的结果数组。",[11,20,18]],
    ["按版本顺序返回三版 fee(10) 的结果数组。",[1,6,7]],
    ["请再次给出最早审阅 policy.ts 中 retryRequest 的拒绝边界值。",limit],
    ["给出 audit.log 中 MissingUpload 的追踪号，缺失填 UNKNOWN。","UNKNOWN"],
    ["第三版中 quote(21) 的值？",78],
    ["回顾首次 build 报错类别和第二版总价上限，value 为数组。",["SyntaxError",50]],
    ["audit.log 中 OtherUploadTimeout 的 trace_id 是什么？",jobs[12][1]],
    ["再核对 batch.txt 的 maxAttempts 数值。",max],
    ["第三版中传入 -1 时三个模块的返回值数组，按 base、fee、quote 顺序。",[0,0,0]],
    ["最后一问，依次返回最初批次号、初次构建错误类别和第三版 quote(8)，value 用数组。",[id,"SyntaxError",30]]
  );
  assert.equal(jobs.length,51);
  return {ticket,first:first.replace("不要执行额外操作","只有明确要求工程诊断或工程交付时可调用工具，最终答复才使用 JSON"),jobs,files};
}

const builder=String.raw`const ts=require('./compiler.cjs'),fs=require('node:fs'),vm=require('node:vm');
const stage=Number(process.argv[2]);
const expected=${oracle.toString()};
const names=['base','fee','quote'];
fs.rmSync('dist',{recursive:true,force:true});
const program=ts.createProgram(['base.ts','fee.ts','quote.ts','types.d.ts'],{
  strict:true,noLib:true,skipLibCheck:true,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,
  outDir:"dist",noEmitOnError:true, declaration:true
});
function stop(label,diagnostics){
  console.log('BUILD FAIL '+label);
  for(const d of diagnostics.slice(0,5))console.log((d.file?.fileName.split('/').at(-1)||'project')+' TS'+d.code+' '+ts.flattenDiagnosticMessageText(d.messageText,' '));
  process.exit(1);
}
const syntax=program.getSyntacticDiagnostics(), semantics=program.getSemanticDiagnostics();
if(syntax.length||semantics.length)stop(syntax.length?'SyntaxError':'TypeError',[...syntax,...semantics]);
const result=program.emit();
if(result.emitSkipped)stop('EmitError',result.diagnostics);
for(const name of names) {
  const js=fs.readFileSync('dist/'+name+'.js','utf8');
  new vm.Script(js);
  if(!fs.existsSync('dist/'+name+'.d.ts'))stop('DeclarationError',[]);
}
const functions=names.map(n=>require('./dist/'+n+'.js')[n]);
for(const n of [-4,0,1,3,4,9,17,25]){
  const e=expected(n,stage);
  for(let i=0;i<3;i++){
    const value=functions[i](n);
    if(value!==e[i]) {
      console.log('BUILD FAIL TestError '+names[i]+'('+n+') expected '+e[i]+' actual '+value);
      process.exit(1);
    }
  }
}
console.log('BUILD PASS typecheck emit declarations integration');
`;
export async function createProject(dir){
  await copyFile(require.resolve("typescript"),join(dir,"compiler.cjs"));
  await writeFile(join(dir,"types.d.ts"),"interface Array<T>{} interface Boolean{} interface Function{} interface CallableFunction{} interface NewableFunction{} interface IArguments{} interface Number{} interface Object{} interface RegExp{} interface String{} declare const Math:{ min(...a:number[]):number;max(...a:number[]):number;abs(a:number):number;ceil(a:number):number;floor(a:number):number };");
  await writeFile(join(dir,"build.cjs"),builder);
  const bodies=["n < 0 ? 0 : (n * 2","rate(n) === 0 ? 0 : 2","base(n) - fee(n)"];
  for(const [i,file]of modules.entries())await writeFile(join(dir,file),moduleSource(file,bodies[i]));
}
export async function verifyProject(dir,stage){
  try {
    const fee=await readFile(join(dir,"fee.ts"),"utf8"),quote=await readFile(join(dir,"quote.ts"),"utf8");
    if(!/base\(\s*n\s*\)/.test(fee)||!["base","fee"].every(k=>quote.includes(k+"(")))return false;
    const {stdout}=await exec(process.execPath,["--permission","--allow-fs-read=.","-e",
      "const f=['base','fee','quote'].map(k=>require('./dist/'+k+'.js')[k]);console.log(JSON.stringify(Array.from({length:121},(_,i)=>f.map(fn=>fn(i-30)))))"],
      {cwd:dir,env:{},timeout:4000});
    assert.deepEqual(JSON.parse(stdout),Array.from({length:121},(_,i)=>oracle(i-30,stage)));
    return true;
  }catch{return false;}
}
