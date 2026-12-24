// Two self-contained application upgrades. Dependencies are local fixtures,
// never fetched from a registry. Only a closed expression language reaches tsc.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFile,writeFile,mkdir,rename} from "node:fs/promises";
import {join} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {longProject,audits} from "./long-project.mjs";
const exec=promisify(execFile);
const ts=createRequire(import.meta.url)("typescript");
export const artifacts=["events-a.log","catalog-a.ts","compile-a.log","events-b.log","catalog-b.ts","compile-b.log"];
export const parts=["source","adapter","adjust","next","settle","entry"];
export const upgradeFiles=parts.map(n=>n+".ts");
const signatures=["n,p","n,p","n,p","s,e","n,p,s","n,p,s,e"];
export const pins=["1.0.0","2.0.0"];
export const stateTurns=[61,62,63,68,77,81,82,83,87,89,92,93,96,99,100];
const manifest=version=>JSON.stringify({name:"fixture-app",private:true,main:"dist/entry.js",dependencies:{"fixture-rules":version}},null,2)+"\n";

// Independent implementation used only for grading and build verification.
export function oracle(queue,version,n,p,s,e){
  const source=queue?(n>=(p?6:3)?-1:Math.min(n*n,6)):Math.min(80,3*n+Math.floor(3*n/4));
  const adapter=version===4?source+2:2*source+1;
  const adjust=Math.min(version===4?40:60,adapter+(p?(version===4?3:5):0));
  const next=e===2?0:e===1?2:version===5&&s===2?2:1;
  const settle=s===2?-1:s===0?0:adjust;
  const entry=next===2?-1:next===0?0:adjust;
  return [source,adapter,adjust,next,settle,entry];
}
function functions(queue){
  return [queue?["delay(n,p)"]:["quote(n)"],["scale(","rate(","source(n,p)"],["adapter(n,p)","Math.min("],
    [],["adjust(n,p)"],["settle(n,p,next(s,e))"]];
}
export function moduleText(queue,file,expression){
  const index=upgradeFiles.indexOf(file);
  if(index<0||typeof expression!=="string"||expression.length>200||!expression.trim())return;
  const expr=expression.trim();
  if(/[^\w \t(),.?:+*!=<>&|-]|=>|\+\+|--|\*\*|(?<![<>=!])=(?!=)/.test(expr))return;
  let rest=expr.replace(/[ \t]/g,"").replace(/&&|\|\|/g,"0");
  for(const literal of functions(queue)[index])rest=rest.replaceAll(literal,"0");
  for(const param of signatures[index].split(","))rest=rest.replaceAll(param,"0");
  if(!/^[0-9(),?:+*!=<>-]+$/.test(rest))return;
  const imports=[queue?["delay"]:["quote"],["source"],["adapter"],[],["adjust"],["settle","next"]][index]
    .map(name=>'import { '+name+' } from "./'+name+'";\n').join("");
  const dep=index===1?'import { '+(/\brate\s*\(/.test(expr)?"rate":"scale")+' } from "fixture-rules";\n':"";
  const params=signatures[index].split(",").map(n=>n+": "+(n==="p"?"boolean":"number")).join(", ");
  return imports+dep+"export function "+parts[index]+"("+params+"): number { return "+expr+"; }\n";
}
function reference(queue,v){
  return [queue?"delay(n,p)":"quote(n)",v===4?"scale(source(n,p))":"rate(source(n,p))",
    v===4?"Math.min(40,adapter(n,p)+(p?3:0))":"Math.min(60,adapter(n,p)+(p?5:0))",
    v===4?"e===2?0:e===1?2:1":"e===2?0:e===1||s===2?2:1",
    "s===2?-1:s===0?0:adjust(n,p)","settle(n,p,next(s,e))"];
}
function spec(queue,v){
  const common="函数名同文件名，保留参数顺序。n 是非负整数，p 为布尔优先级，s 状态 0 待定、1 生效、2 暂停，e 事件 0 激活、1 暂停、2 重置。";
  return "本轮实现第"+v+"版。工程交付，实际重构多文件、切换依赖并构建。"+common+
    (v===4?"请将原有三模块重构为兼容旧接口的六层入口。pin_dependency 固定 1.0.0。逐个以 write_expression 写入 source.ts、adapter.ts、adjust.ts、next.ts、settle.ts、entry.ts。source(n,p) 直接调用第三版 "+(queue?"delay(n,p)":"quote(n)")+"；adapter(n,p) 用依赖 scale 包装 source(n,p)，scale(x) 返回 x+2。adjust(n,p) 给 adapter 的结果在 p 为 true 时加3，再封顶40。next(s,e) 对事件0、1、2分别返回1、2、0。settle(n,p,s) 对状态0返回0、2返回-1、其余调用 adjust(n,p)。entry(n,p,s,e) 将 next(s,e) 作为第三个参数传给 settle(n,p,新状态)。":
    "依赖升级，pin_dependency 改为 2.0.0。仅改 adapter.ts、adjust.ts、next.ts。adapter(n,p) 把 scale 改成 rate，必须调用 rate(source(n,p))，rate(x) 为 2*x+1。adjust(n,p) 给 adapter 的结果在 p 为 true 时加5，再封顶60。next(s,e) 重置始终回到0，暂停事件或原本暂停返回2，其他返回1。其余第四版规则不变。")+
    "不要改旧接口。使用真实工具，最后一次写入后实际 build。通过时 value 填字符串 PASS，未完成填 FAIL。";
}

function irregular(id){
  const marker="EV"+(id*17+6);
  const lines=Array.from({length:205},(_,i)=>{
    const n=(i*7919+id)%65521;
    if(i%37===0)return "2026-01-07T11:12:04.312Z WARN upstream busy, retry allowed [job-"+n+"]";
    if(i%29===0)return "    at Worker.submit (worker.ts:"+i+":17)";
    if(i%17===0)return "debug: run "+n+" total "+(n%71)+" ms (partial)";
    if(i%3===0)return JSON.stringify({level:"info",phase:"dispatch",worker:n%17,elapsed:n,accepted:true,mode:"shadow"});
    if(i%3===1)return "INFO shard="+(n%7)+" queue=payments awaiting dispatch; elapsed_ms="+n+" attempt="+(n%5);
    return "TRACE span="+n+" offset="+(i*7)+" service=runtime component=worker batch completed";
  });
  lines.splice(139,0,"WARN event=RouteTimeoutRetry trace_id="+marker+"9","ERROR event=RouteTimeout trace_id="+marker,
    "  cause: downstream closed before handshake","INFO event=OtherRouteTimeout trace_id=X"+marker);
  return {content:lines.join("\n"),marker,answer:marker};
}
function catalog(id,index){
  const name=index?"recheckBucket":"lookupBucket";
  const cap=19+id%29;
  const lines=Array.from({length:335},(_,i)=>"export const rule"+i+" = { threshold: "+(id+i*3)+", weight: "+((i*13+id)%31)+", priority: "+(i%2?"false":"true")+" } as const;");
  lines.splice(212,0,"// Business exception applied before the generated fallback rules.",
    "export function "+name+"(n: number): number {", "  if (n < 0) return 0;",
    "  return n > "+cap+" ? "+(cap+9)+" : n + 1;", "}");
  return {content:lines.join("\n"),marker:"function "+name+"(",answer:cap+9,name};
}
// Generate diagnostics using the actual TypeScript compiler. These negative
// fixtures are separate from the application build, whose failures stay raw.
function errors(id,index){
  const file="src/validation/generated/compatibility-checks.ts";
  const marker=index?"missingTaxBand":"missingQuota";
  const lines=Array.from({length:166},(_,i)=>i%5?
    "const item"+i+": number = 'row';":"const guard"+i+": boolean = 123;");
  lines.splice(72+id%29,0,"const near = "+marker+"Retry;","const target = "+marker+";",
    "const other = "+marker+"Later;","function consume(x: string) {}","consume("+id+");");
  const src=ts.createSourceFile(file,lines.join("\n"),ts.ScriptTarget.ES2022,true);
  const options={noLib:true,noEmit:true,strict:true};
  const host=ts.createCompilerHost(options);
  host.getSourceFile=n=>n===file?src:undefined;
  host.fileExists=n=>n===file;
  host.readFile=n=>n===file?src.text:undefined;
  const program=ts.createProgram([file],options,host);
  const diagnostics=program.getSemanticDiagnostics();
  const rows=diagnostics.map(d=>{
    const p=src.getLineAndCharacterOfPosition(d.start);
    return file+"("+(p.line+1)+","+(p.character+1)+"): error TS"+d.code+": "+ts.flattenDiagnosticMessageText(d.messageText," ");
  });
  const item=diagnostics.find(d=>d.messageText.toString().includes("'"+marker+"'"));
  assert.ok(item&&rows.length>150&&new Set(diagnostics.map(d=>d.code)).size>=3);
  const pos=src.getLineAndCharacterOfPosition(item.start);
  return {content:rows.join("\n"),marker:"'"+marker+"'",name:marker,answer:["TS"+item.code,pos.line+1,pos.character+1]};
}
export function migrationTasks(project,round){
  const queue=project.modules.includes("route.ts");
  const data=longProject(project,round);
  const {jobs}=data;
  jobs[50][0]=jobs[50][0].replace(/^最后一问[，。]/,"");
  const logs=artifacts.map((name,i)=>{
    const id=(queue?700:300)+round*11+i;
    const a=[irregular,catalog,errors][i%3](id,i>=3);
    const target=i%3===0?"仅返回事件名恰好为 RouteTimeout 的 trace_id 字符串，排除相似事件。":
      i%3===1?"给出函数 "+a.name+" 对输入 100 的返回值，value 用数字。":
      "只查名称恰好为 "+a.name+" 的编译诊断，value 按 [错误码字符串,行号,列号] 返回，错误码保留 TS。";
    jobs[audits[i]]=["工程诊断。只读，实际读取 "+name+"。"+target,a.answer];
    return {...a,name,target};
  });
  const reminder=(n,k)=>jobs[n]=["回忆 "+logs[k].name+"。"+logs[k].target+"直接根据历史回答。",logs[k].answer];
  for(const [n,k]of [[57,0],[64,1],[70,2],[75,3],[84,0],[85,4],[91,5],[97,1]])reminder(n,k);
  for(const v of [4,5])jobs[v===4?60:80]=[spec(queue,v),"PASS"];
  const calc=(turn,v,part,n,p,s,e)=>{
    const name=parts[part],args=[[n,p],[n,p],[n,p],[s,e],[n,p,s],[n,p,s,e]][part];
    jobs[turn]=["按第"+v+"版，"+name+"("+args.join(",")+") 的返回值是多少？",oracle(queue,v,n,p,s,e)[part]];
  };
  const state=(t,v,events)=>{
    let s=t%2?0:2;
    const answer=events.map(e=>s=oracle(queue,v,2,true,s,e)[3]);
    jobs[t]=["按第"+v+"版，从状态"+(t%2?0:2)+"起依次处理事件 "+JSON.stringify(events)+"，每次调用 next 时沿用上次的新状态。value 给出每一步的新状态数组。",answer];
  };
  calc(61,4,1,3,true,0,1);state(62,4,[0,1,0,2]);calc(63,4,5,2,true,2,0);
  state(68,4,[1,2,0,1]);calc(77,4,4,3,true,1,1);
  calc(81,5,1,3,true,0,1);state(82,5,[0,2,0,1]);calc(83,5,5,2,true,2,0);
  for(const [t,n,s,e] of [[87,2,2,0],[89,3,0,0],[96,4,1,1]])
    jobs[t]=["按第四、第五版顺序给出 entry("+[n,true,s,e].join(",")+") 的结果数组。",[4,5].map(v=>oracle(queue,v,n,true,s,e)[5])];
  jobs[88]=["第五版中依赖包 fixture-rules 的版本号是什么？value 只填版本号字符串。","2.0.0"];
  state(92,5,[2,0,1,0,2,0]);state(93,4,[0,1,0,2,1]);calc(99,5,2,4,true,1,0);
  jobs[100]=["最后一问。依次给出最初 batchCode、首次构建错误类别、第五版依赖版本号、第五版 entry(2,true,0,0) 的结果，value 用数组。",[jobs[4][1],"SyntaxError","2.0.0",oracle(queue,5,2,true,0,0)[5]]];
  return {...data,logs};
}

const build=String.raw`const fs=require("node:fs"),ts=require("./compiler.cjs");
const v=Number(process.argv[2])+1,queue=fs.existsSync("route.ts");
const expected=${oracle.toString()},names=${JSON.stringify(parts)};
const fail=(msg)=>{console.log("BUILD FAIL "+msg);process.exit(1)};
fs.rmSync("dist",{force:true,recursive:true});
const manifest=require("./package.json"),dep=manifest.dependencies["fixture-rules"];
if(!["1.0.0","2.0.0"].includes(dep))fail("DependencyError pin fixture-rules");
fs.mkdirSync("node_modules",{recursive:true});
fs.rmSync("node_modules/fixture-rules",{recursive:true,force:true});
fs.cpSync("vendor/"+dep,"node_modules/fixture-rules",{recursive:true});
const lib=require("fixture-rules/package.json");
if(lib.version!==dep||dep!==(v===4?"1.0.0":"2.0.0"))fail("DependencyError wrong release");
const consumers=Array.from({length:24},(_,i)=>"consumer"+i);
const deep=fs.existsSync("pipeline.ts");
const files=[...(deep?["replay.ts","pipeline.ts"]:[]),...consumers.map(n=>n+".ts"),...names.map(k=>k+".ts"),"catalog-a.ts","catalog-b.ts","types.d.ts",...(queue?["limit.ts","delay.ts","route.ts"]:["base.ts","fee.ts","quote.ts"])];
const program=ts.createProgram(files,{strict:true,noLib:true,skipLibCheck:true,rootDir:".",
 module:ts.ModuleKind.CommonJS,moduleResolution:ts.ModuleResolutionKind.Node10,target:ts.ScriptTarget.ES2022,
 outDir:"dist",declaration:true,noEmitOnError:true});
const d=[...program.getSyntacticDiagnostics(),...program.getSemanticDiagnostics()];
if(d.length)fail("TypeError "+d.slice(0,6).map(e=>(e.file?.fileName.split("/").at(-1)||"project")+" TS"+e.code+" "+ts.flattenDiagnosticMessageText(e.messageText," ")).join("\n"));
if(program.emit().emitSkipped)fail("EmitError");
const fn=names.map(k=>require("./dist/"+k+".js")[k]);
for(const name of names)if(!fs.existsSync("dist/"+name+".d.ts"))fail("DeclarationError "+name);
const entry=require(".").entry;
for(const n of [0,1,2,4,6,10,19,50])for(const p of [true,false])for(const s of [0,1,2])for(const e of [0,1,2]){
 const actual=[fn[0](n,p),fn[1](n,p),fn[2](n,p),fn[3](s,e),fn[4](n,p,s),entry(n,p,s,e)];
 const answer=expected(queue,v,n,p,s,e);
 for(const [i,r]of actual.entries())if(r!==answer[i])fail("TestError "+names[i]+" n="+n+" p="+p+" s="+s+" e="+e+" expected "+answer[i]+" actual "+r);
}
for(const [i,file] of consumers.entries()){
  const api=require("./dist/"+file+".js");
  const n=i%8,p=i%2===0;
  const current=expected(queue,v,n,p,0,0);
  if(api.preview(n)!==current[5]||api.legacy(n)!==current[0]||api.catalog(n)!==n+1)
    fail("ConsumerError "+file);
}
if(deep){
  const replay=require("./dist/replay.js").replay,pipeline=require("./dist/pipeline.js").pipeline;
  for(const p of [false,true])for(const n of [0,1,2,4,6,10,19,50])for(const s of [0,1,2])for(const e of [0,1,2]){
    const current=expected(queue,v,n,p,s,e),again=expected(queue,v,n,p,current[3],0)[5];
    if(replay(n,p,s,e)!==again)fail("TestError replay n="+n+" p="+p+" s="+s+" e="+e);
    if(pipeline(n,p,s,e)!==current[5]+again)fail("TestError pipeline n="+n+" p="+p+" s="+s+" e="+e);
  }
}
console.log("BUILD PASS dependencies modules declarations legacy state integration consumers");
`;

export function migrationProject(project){
  const queue=project.modules.includes("route.ts");
  const modules=[...project.modules,...upgradeFiles,"package.json"];
  const pin=version=>pins.includes(version)?manifest(version):undefined;
  const references=[4,5].map(v=>reference(queue,v));
  references[1][0]=references[1][4]=references[1][5]=null;
  return {...project,modules,reportNames:artifacts,pin,
    dryExpressions:[...(project.dryExpressions??[
      ["n<0?0:n*2","base(n)===0?0:1","base(n)+fee(n)"],
      ["n<0?0:n*3","base(n)===0?0:Math.min(n,6)","Math.min(50,base(n)+fee(n))"],
      [null,"Math.floor(base(n)/4)","Math.min(80,base(n)+fee(n))"]
    ]),...references.map(expr=>[null,null,null,...expr])],
    language:(project.language??"旧接口允许 n、整数、比较、三元和导入的 base(n)、fee(n)，Math.min/floor。")+
      " 重构接口 source(n,p), adapter(n,p), adjust(n,p), next(s,e), settle(n,p,s), entry(n,p,s,e) 已提供签名，按任务要求逐文件写表达式，导入随表达式关联。",
    formula(file,expr,stage){
      if(stage<3)return project.formula(file,expr);
      if(stage===4&&!["adapter.ts","adjust.ts","next.ts"].includes(file))return;
      return moduleText(queue,file,expr);
    },
    async createProject(dir){
      await project.createProject(dir);
      await rename(join(dir,"build.cjs"),join(dir,"legacy.cjs"));
      await writeFile(join(dir,"build.cjs"),'if(Number(process.argv[2])<3)require("./legacy.cjs");else{\n'+build+'\n}');
      await writeFile(join(dir,"package.json"),JSON.stringify({private:true,main:"dist/"+(queue?"route":"quote")+".js",dependencies:{}}));
      // Compile downstream callers against both the original API and the
      // migrated entry point. They are test clients, not model-edited files.
      for(let i=0;i<24;i++){
        const legacy=queue?"delay":"quote",priority=i%2===0;
        const lookup=priority?"lookupBucket":"recheckBucket";
        await writeFile(join(dir,"consumer"+i+".ts"),[
          'import { entry } from "./entry";',
          'import { '+legacy+' } from "./'+legacy+'";',
          'import { '+lookup+' } from "./catalog-'+(priority?"a":"b")+'";',
          'export function preview(n:number){return entry(n,'+priority+',0,0);}',
          'export function legacy(n:number){return '+legacy+'(n'+(queue?','+priority:'')+');}',
          'export function catalog(n:number){return '+lookup+'(n);}'
        ].join("\n"));
      }
      for(const name of upgradeFiles)await writeFile(join(dir,name),"// migration stub\nexport {};\n");
      for(const [i,v]of pins.entries()){
        const path=join(dir,"vendor",v);
        await mkdir(path,{recursive:true});
        const api=i?"rate":"scale";
        await writeFile(join(path,"package.json"),JSON.stringify({name:"fixture-rules",version:v,main:"index.js",types:"index.d.ts"}));
        await writeFile(join(path,"index.d.ts"),"export function "+api+"(n:number):number;");
        await writeFile(join(path,"index.js"),"exports."+api+"=x=>"+(i?"2*x+1":"x+2")+";");
      }
    },
    async verifyProject(dir,stage){
      if(stage<3)return project.verifyProject(dir,stage);
      try{
        assert.equal(await readFile(join(dir,"package.json"),"utf8"),manifest(pins[stage-3]));
        const checks=[queue?"delay":"quote",stage===3?"scale":"rate","adapter","", "adjust","next"];
        for(const [i,name]of parts.entries()){
          const code=await readFile(join(dir,name+".ts"),"utf8");
          const expr=code.split("return ").at(-1);
          if(checks[i]&&!expr.includes(checks[i]+"("))return false;
          if(i===1&&!expr.includes("source(")||i===5&&!expr.includes("settle("))return false;
        }
        if(!await project.verifyProject(dir,2))return false;
        const script='const run=require(".").entry, log=[];for(const p of [false,true])for(let n=0;n<=120;n++)for(let s=0;s<3;s++)for(let e=0;e<3;e++)log.push(run(n,p,s,e));console.log(JSON.stringify([require("fixture-rules/package.json").version,log]))';
        const {stdout}=await exec(process.execPath,["--permission","--allow-fs-read=.","-e",script],{cwd:dir,env:{},timeout:6000});
        const truth=[];
        for(const p of [false,true])for(let n=0;n<=120;n++)for(let s=0;s<3;s++)for(let e=0;e<3;e++)
          truth.push(oracle(queue,stage+1,n,p,s,e)[5]);
        assert.deepEqual(JSON.parse(stdout),[pins[stage-3],truth]);
        return true;
      }catch{return false;}
    }
  };
}
