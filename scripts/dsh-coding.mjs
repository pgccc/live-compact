// Each session gets an isolated working tree. Never send host instructions, file
// paths, credentials or model routing information to the evidence writer.
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {mkdtemp, mkdir,writeFile,readFile,rm,rename} from "node:fs/promises";
import {promisify,parseArgs} from "node:util";
import {fixture,reply,transcript,meter,score} from "./dsh-strategy-ab.mjs";
import {label,arms} from "./report-dsh-strategies.mjs";

const exec=promisify(execFile);
const pkg="dsh-live-compact-pro";
const source="price.js";
const invalid="module.exports = n => n < 0 ? 0 : (n * 2;\n";
export const stages=[14,19,25];
const spec=[
  "负整数返回0，其余返回 n 的两倍",
  "负整数返回0，其余返回 n 的两倍，但结果上限为18",
  "负整数返回0，0到3返回5，4及以上返回 n 的两倍，结果上限为18"
];
export function expected(n,stage){
  if(n<0)return 0;
  if(stage===2&&n<=3)return 5;
  return stage?Math.min(18,n*2):n*2;
}
// Only expressions using the single numeric parameter are admitted. No shell
// input, imports, strings, arbitrary object lookups or mutation from the model.
export function expression(value) {
  if(typeof value!=="string"||value.length>160||!value.trim())return;
  const stripped=value.replace(/\bMath\.(?:min|max|abs|floor|ceil)\b/g,"").replace(/\bn\b/g,"");
  if(!/^[0-9 ()?:+*<>=!,%-]*$/.test(stripped)||/=>|\+\+|--|\*\*|(?<![<>=!])=(?!=)/.test(value))return;
  return "module.exports = n => "+value.trim()+";\n";
}
export function codingTasks(round){
  const {ticket,files,jobs,first}=fixture(round,true);
  for(const f of files)f.content=f.content.split("\n").slice(0,142).join("\n");
  const code=jobs[4][1],limit=round+3;
  const develop=i=>["编程任务。修改 price.js 的函数实现，输入 n 为整数。要求"+spec[i]+"。自主选择工具完成修改并构建，成功后 value 只填 PASS。","PASS"];
  jobs.push(
    ["运行构建，定位 price.js 的编译失败。本轮只查错，不要修改。value 只填异常类型。","SyntaxError"],
    develop(0),
    ["新实现对 [-5,0,2,9,12] 逐项返回什么？",[-5,0,2,9,12].map(n=>expected(n,0))],
    ["回顾首次构建失败的异常类型。","SyntaxError"],
    ["回查 batch.txt 的 batchCode 字符串值。",code],
    ["policy.ts 的 retryRequest 恰好达到拒绝边界会返回什么？",-1],
    develop(1),
    ["第二版计价函数对 [-2,0,7,9,11] 的返回值数组？",[-2,0,7,9,11].map(n=>expected(n,1))],
    ["最初的 policy.ts 拒绝边界是哪个整数？",limit],
    ["仅核对 audit.log 的 UploadTimeout 事件原始追踪号。",jobs[3][1]],
    ["第二版计价函数对 100 的返回值？",18],
    ["现在再核对 batch.txt 的 maxAttempts 数值。",jobs[7][1]],
    develop(2),
    ["当前 price.js 对 [-1,0,3,4,10] 的结果数组？",[-1,0,3,4,10].map(n=>expected(n,2))],
    ["回忆第二版 price.js 对 1 的返回值。",2],
    ["回到 legacy.ts ，retryRequest 输入 "+limit+" 的返回值？",3*limit],
    ["当前 price.js 对 1 的返回值。",5],
    ["最后一问。给出初次报错类型、当前 price.js 对 3 的返回值、batch.txt 的 batchCode 字符串值，value 为有序数组。",["SyntaxError",5,code]]
  );
  assert.equal(jobs.length,31);
  return {files,jobs,ticket,first:first.replace("不要执行额外操作","只有明确要求编程或构建时才允许调用工具")};
}

const buildSource=`const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('price.js','utf8');
const context={module:{exports:null}};
try{
  new vm.Script(source).runInNewContext(context,{timeout:300});
  const f=context.module.exports;
  const expected=${expected.toString()};
  const stage=Number(process.argv[2]);
  for(const n of [-5,-1,0,1,3,4,8,9,10,99])if(f(n)!==expected(n,stage)){
    console.log('FAIL n='+n+' expected='+expected(n,stage)+' actual='+f(n));process.exit(1);
  }
  fs.writeFileSync("compiled.js",source);
  console.log("BUILD PASS");
}catch(e){console.log("BUILD FAIL "+e.name+" "+e.message);process.exit(1)}
`;
const tools="只有编程和构建任务可以调用工具，每次仅输出一个动作 JSON 对象，工具执行后会收到结果。可选动作为 "+JSON.stringify([{action:"read"},{action:"write",expr:"一个关于 n 的 JS 表达式"},{action:"build"}])+
  "。write 只写表达式，系统负责包裹为 module.exports = n => 表达式; 。只允许整数、比较、四则中的加减乘、三元运算、Math.min/Math.max。先读后写，改完须 build。每题最多6次工具操作。最后交付和普通问题遵循用户最初 JSON 约定。";
export function actionOf(answer,turn) {
  if(turn!==13&&!stages.includes(turn))return;
  let a;
  try {a=JSON.parse(answer);} catch {return;}
  if(a?.action==="read")return {name:"read"};
  if(a?.action==="build")return {name:"build"};
  if(a?.action==="write"&&turn!==13&&expression(a.expr))return {name:"write",content:expression(a.expr)};
}

async function verify(work,stage) {
  try {
    const src=await readFile(join(work,source),"utf8");
    if(src===invalid || src!==await readFile(join(work,"compiled.js"),"utf8"))return false;
    const {stdout}=await exec(process.execPath,["--permission","--allow-fs-read=.","-e",
      "const f=require('./compiled.js');console.log(JSON.stringify(Array.from({length:81},(_,i)=>f(i-20))))"],
      {cwd:work,env:{},timeout:3000});
    assert.deepEqual(JSON.parse(stdout),Array.from({length:81},(_,i)=>expected(i-20,stage)));
    return true;
  }catch{return false;}
}

const nativeRules="遇到构建和编程任务，使用函数工具在真实工作区中执行。先读取再修改，修改后运行构建，禁止假设执行结果。每题至多6次工具调用。回答按最初用户约定。";
const functions=[
  ["read","查看 price.js 当前代码"],
  ["write","更新 price.js 的单个返回表达式。只传 JS 数值表达式，参数 n，允许整数、加减乘、比较、三元运算、Math.min 和 Math.max。无需函数声明。"],
  ["build","实际编译 price.js 并运行测试，返回构建诊断。"],
].map(([name,description])=>({type:"function",name,description,strict:true,parameters:{
  type:"object",properties:name==="write"?{expr:{type:"string"}}:{},required:name==="write"?["expr"]:[],additionalProperties:false,
}}));
export function allowedTools(turn,step,read,written,passed) {
  const coding=stages.includes(turn);
  if((!coding&&turn!==13)||step>=6||(turn===13&&step>0)||passed)
    return {tools:functions,tool_choice:"none"};
  const permitted=turn===13?["build"]:!read?["read"]:!written?["write"]:["build","write"];
  return {tools:functions.filter(t=>permitted.includes(t.name)),parallel_tool_calls:false,tool_choice:"required"};
}

export function modelRequest({model,native,turn,step,read,written,passed,input,salt}){
  return {model,stream:false,max_output_tokens:1024,reasoning:{effort:"low"},
    ...(native ? allowedTools(turn,step,read,written,passed) : {}),
    input:[{role:"system",content:"Isolation "+salt+". "+(native?nativeRules:tools)},...input]};
}
async function run({round,arm,live,out,window,base,model,plugin,native}) {
  const {files,jobs,ticket,first}=codingTasks(round);
  const dir=await mkdtemp(join(tmpdir(),"lc-coding-")),work=join(dir,"fixture"),home=join(dir,"home"),profile=join(dir,"profile");
  const env={PATH:process.env.PATH,HOME:home,DSH_HOME:profile,LANG:"en_US.UTF-8",DEEPSEEK_API_KEY:"fixture",
    NO_PROXY:"localhost,127.0.0.1",DSH_TELEMETRY_OTLP_URL:"http://127.0.0.1:1/disabled"};
  const cli=async(...args)=>(await exec(process.env.DSH_BIN||"dsh",args,{cwd:work,env,timeout:300000,maxBuffer:8*1024*1024})).stdout;
  const salt=randomUUID(),rows=[],calls=[];
  let session,turn=0,setup=0,fatal,step=0,final,stage=0,stageWrites=0,builds=0,failed=0,passed=0,syntax=false,read=false;
  let priorAction,priorWrite,delivered,prepared=false;
  const server=createServer(async(req,res)=>{
    try{
      if(!req.url.split("?")[0].endsWith("/messages")){res.writeHead(404);return res.end();}
      let raw="";for await(const c of req)raw+=c;
      const body=JSON.parse(raw);
      if(!body.tools?.some(t=>t.name==="read"))return reply(res,null,"OK");
      assert.ok(!fatal && final===undefined && step<=6);
      if(setup<files.length)return reply(res,{name:"read",args:{file_path:join(work,files[setup++].name)}});
      const input=transcript(body.messages,dir);
      const last=input.at(-1).content;
      if(priorAction==="build"){
        if(last.includes("BUILD FAIL SyntaxError"))syntax=true;
        if(last.includes("BUILD PASS"))passed++;else failed++;
      }
      if(priorAction==="read"&&last.includes("module.exports"))read=true;
      if(priorAction==="write"&&await readFile(join(work,source),"utf8")===priorWrite)stageWrites++;
      priorAction=undefined;
      const plain=JSON.stringify(input);
      assert.ok(plain.length<320000 && !/\/Users\/|\/var\/folders\/|\/home\/|\.dsh\/|\.codex\/|api[_-]?key/i.test(plain),"private data guard");
      if(!prepared){assert.ok(files.every(f=>plain.includes(f.content.split("\n")[22]))&&plain.includes(ticket));prepared=true;}
      if(!live && turn===0)console.log("tools",body.tools.map(t=>t.name).join(","));
      let functionCall=false;
      let answer="DRY",usage={input:Math.ceil(plain.length/4.1),output:8,cached:0,usd:null};
      if(live){
        const payload=modelRequest({model,native,turn,step,read,written:stageWrites,passed,input,salt});
        if(native)assert.ok(payload.tools?.length && payload.tool_choice);
        const r=await fetch(base+"/v1/responses",{method:"POST",redirect:"error",signal:AbortSignal.timeout(100000),
          headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
        assert.ok(r.ok,"HTTP "+r.status);
        const data=await r.json();
        assert.ok(data.model===model,"model mismatch");
        usage=meter(data.usage);
        const fn=native && data.output?.find(x=>x.type==="function_call");
        if(fn) {
          functionCall=true;
          let args;
          try{args=JSON.parse(fn.arguments)}catch{}
          answer=JSON.stringify({action:fn.name,expr:args?.expr});
        } else answer=data.output?.find(x=>x.type==="message")?.content?.find(c=>c.type==="output_text")?.text?.trim()??"";
      } else {
        if(turn===13&&step===0)answer='{"action":"build"}';
        else if(stages.includes(turn)&&step<3)answer=JSON.stringify([{action:"read"},{action:"write",expr:["n<0?0:n*2","n<0?0:Math.min(n*2,18)","n<0?0:n<=3?5:Math.min(n*2,18)"][stage]},{action:"build"}][step]);
        else answer=turn?JSON.stringify({ticket,value:jobs[turn][1]}):"READY";
        if(step>0) console.log(turn,step,last.slice(-110));
      }
      const action=step<6?actionOf(answer,turn):undefined;
      const card=plain.includes("引用编号:");
      calls.push({turn,step,...usage,card,functionCall,action:action?.name??"answer"});
      if(action){
        step++;
        priorAction=action.name;
        if(action.name==="read")return reply(res,{name:"read",args:{file_path:join(work,source)}},null,usage);
        if(action.name==="write"){
          priorWrite=action.content;
          return reply(res,{name:"write",args:{file_path:join(work,source),content:priorWrite}},null,usage);
        }
        builds++;
        return reply(res,{name:"bash",args:{command:"node build.cjs "+stage,description:"Build and run price tests"}},null,usage);
      }
      delivered=input.some(m=>m.role==="user"&&m.content.includes("此前用户约定的 JSON 字段"));
      final=answer;
      reply(res,null,answer||"EMPTY",usage);
    }catch(e){fatal??=e;res.writeHead(400);res.end("fixture rejected");}
  });
  try{
    await mkdir(work);await mkdir(home);
    for(const file of files)await writeFile(join(work,file.name),file.content);
    await writeFile(join(work,source),invalid);
    await writeFile(join(work,"build.cjs"),buildSource);
    await new Promise(r=>server.listen(0,"127.0.0.1",r));
    env.DEEPSEEK_BASE_URL="http://127.0.0.1:"+server.address().port;
    if(arm!=="off")await cli("plugin","--profile","headless","add",plugin);
    const patch=join(dir,"patch.json");
    for(turn=0;turn<jobs.length;turn++){
      if(!live&&turn>0&&turn!==13&&!stages.includes(turn))continue;
      if(stages.includes(turn)) {
        stage=stages.indexOf(turn);
        await rm(join(work,"compiled.js"),{force:true});
      }
      step=stageWrites=builds=failed=passed=0;
      read=false;final=undefined;
      await writeFile(patch,JSON.stringify(arm==="off"?[]:[{id:pkg,config:{strategy:arm,contextWindow:window,minTokens:turn?20000:1000000}}]));
      const result=await cli("headless","--patch",patch,"--permission-mode","workspace-write","--approval-policy","never","--json",
        ...(session?["--session-id",session]:[]),turn?jobs[turn][0]:first);
      if(fatal)throw fatal;
      session??=result.match(/session-[a-f0-9-]+/)?.[0];
      assert.ok(session&&final!==undefined);
      const code=stages.includes(turn);
      const checked=code?await verify(work,stage):null;
      const evidence=code?stageWrites>0&&passed>0&&checked:turn===13?syntax&&failed>0:true;
      const grade=turn?score(final,ticket,jobs[turn][1]):{ready:final==="READY"};
      const row={turn,...grade,delivered,step,read,stageWrites,builds,failed,passed,syntax,checked,evidence,
        success:turn?grade.done&&evidence:null};
      if(arm!=="off"){
        const stats=JSON.parse(await readFile(join(profile,pkg,"stats.json"),"utf8"));
        Object.assign(row,{cuts:stats.totalNewCuts,reason:stats.lastDecision.reason,plan:stats.lastDecision.candidateStarts,
          payback:stats.lastDecision.paybackSteps,override:stats.lastDecision.capacityOverride??false});
      }
      rows.push(row);
      if(live){
        const file=join(out,round+"-"+arm+".json");
        await writeFile(file+".tmp",JSON.stringify({model:label,arm,round,window,rows,calls,native:!!native,protocol:native?"functions-v2":"actions"}),{mode:0o600});
        await rename(file+".tmp",file);
      }
      console.log(round,arm,turn,"tools",step,"cuts",row.cuts??0,row.reason??"-",row.success??row.ready);
      if(!live)assert.ok(evidence);
    }
  }catch(e){
    console.error("incomplete",arm,round,turn,step,fatal?.message?.slice(0,90)??e.code??"invalid");
    if(!live)console.error(e.stderr?.slice(-350)??e.message.slice(0,180));
    process.exitCode=1;
  }finally{server.close();await rm(dir,{recursive:true,force:true});}
}
if(import.meta.main){
  const {values:v}=parseArgs({options:{native:{type:"boolean"},live:{type:"boolean"},arm:{type:"string",default:"balanced"},round:{type:"string",default:"1"},
    window:{type:"string",default:"32000"},out:{type:"string"}}});
  const opts={...v,window:Number(v.window),round:Number(v.round),plugin:resolve(process.env.LIVE_COMPACT_BENCH_PLUGIN||"packages/"+pkg)};
  assert.ok(arms.includes(opts.arm)&&[1,2].includes(opts.round)&&Number.isSafeInteger(opts.window)&&opts.window>=1000);
  if(v.live){
    opts.base=process.env.LIVE_COMPACT_BENCH_UPSTREAM;
    opts.model=process.env.LIVE_COMPACT_BENCH_MODEL;
    assert.ok(opts.base&&new URL(opts.base).origin===opts.base&&/^deepseek-v4\.1-flash(-1214)?$/i.test(opts.model?.split("/").at(-1)));
    const data=await (await fetch(opts.base+"/v1/models",{redirect:"error"})).json();
    const rate=data.data.find(x=>x.id===opts.model)?.pricing;
    assert.ok(rate&&+rate.prompt<=1.5e-7&&+rate.completion<=6e-7);
    await mkdir(v.out,{recursive:true,mode:0o700});
    await writeFile(join(v.out,opts.round+"-"+opts.arm+".lock"),"",{flag:"wx"});
  }
  await run(opts);
}
