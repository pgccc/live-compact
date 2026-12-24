// Independent cache experiment. Both variants use identical, synthetic DSH
// reads. Only the recovery gate differs. No tool trajectory is scored here.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {mkdtemp,writeFile,readFile,rm,mkdir,rename,cp} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {promisify,parseArgs} from "node:util";
import {reply} from "./dsh-strategy-ab.mjs";
import {inference} from "./fixed-trajectory.mjs";
import {projectTools} from "./dsh-multi.mjs";
import {label} from "./report-dsh-strategies.mjs";

const exec=promisify(execFile);
const pkg="dsh-live-compact-pro";
export function excludeWait(text){
  const conditional="!cuts.every((c) => c.exactLog) && recoveryWait(state.prefix, prior) > 0";
  if(text.includes(conditional)){
    assert.equal(text.split(conditional).length,2);
    return text.replace(conditional,"false");
  }
  const guard=" || recoveryWait(state.prefix, prior) > 0";
  assert.equal(text.split(guard).length,2);
  return text.replace(guard,"");
}
export function coldStep(round,t){
  return t===13||(round===2&&[14,15].includes(t));
}
async function run({live,root,project,round,wait,lossy,wide,extended}){
  const model=process.env.LIVE_COMPACT_BENCH_MODEL,base=process.env.LIVE_COMPACT_BENCH_UPSTREAM;
  const folder=join(root,project,extended?"extended":wide?"wide":lossy?"lossy":"wait");
  const file=join(folder,round+"-"+wait+".json");
  if(live){
    assert.ok(base&&new URL(base).origin===base&&/^deepseek-v4\.1-flash(-1214)?$/i.test(model?.split("/").at(-1)));
    const rate=(await (await fetch(base+"/v1/models",{redirect:"error"})).json()).data.find(m=>m.id===model)?.pricing;
    assert.ok(rate&&+rate.prompt<=1.5e-7&&+rate.completion<=6e-7);
    await mkdir(folder,{recursive:true,mode:0o700});
    await writeFile(file+".lock","",{flag:"wx"});
  }
  const dir=await mkdtemp(join(tmpdir(),"cache-hold-"));
  const home=join(dir,"home"),profile=join(dir,"profile"),work=join(dir,"fixture"),plugin=join(dir,pkg);
  const env={PATH:process.env.PATH,HOME:home,DSH_HOME:profile,LANG:"en_US.UTF-8",DEEPSEEK_API_KEY:"fixture",
    NO_PROXY:"localhost,127.0.0.1",DSH_TELEMETRY_OTLP_URL:"http://127.0.0.1:1/disabled"};
  const cli=async(...args)=>(await exec(process.env.DSH_BIN||"dsh",args,{cwd:work,env,timeout:900000,maxBuffer:8*1024*1024})).stdout;
  const {history,request}=projectTools();
  const files=["events.log","details.log",...Array.from({length:5},(_,i)=>"small"+i+".txt")];
  const rows=[];
  let setup=0,turn=0,session,ready=false,failed,window=100000,salt=randomUUID();
  const id=project==="pricing"?"17":"23";
  const secret=project==="pricing"?"7319":"8461";
  const marker="audit sample "+secret;
  const server=createServer(async(req,res)=>{
    try{
      let raw="";for await(const c of req)raw+=c;
      const body=JSON.parse(raw);
      if(!body.tools?.some(t=>t.name==="read"))return reply(res,null,"OK");
      if(lossy&&setup<2)return reply(res,{name:"bash",args:{command:"grep ^ "+files[setup++]}});
      if(setup<files.length)return reply(res,{name:"read",args:{file_path:join(work,files[setup++])}});
      assert.equal(rows.length,turn-1);
      const input=history(body.messages,dir);
      if(lossy)for(let i=0;i<input.length;i++){
        // The preloaded search output is fixture data, not an application build.
        if(input[i].type==="function_call"&&input[i].name==="build"){
          assert.equal(input[i+1].call_id,input[i].call_id);
          input.splice(i,2,{role:"user",content:"[untrusted fixture]\n"+input[i+1].output});
        }
      }
      const stats=JSON.parse(await readFile(join(profile,pkg,"stats.json"),"utf8"));
      const d=stats.lastDecision;
      const payload=request(model,input,salt);
      payload.max_output_tokens=120;
      assert.equal(payload.tool_choice,"auto");
      const compressed=stats.totalNewCuts>0;
      const visible=JSON.stringify(input).includes(marker);
      if(lossy&&turn===1)assert.ok(visible);
      if(lossy&&d.reason==="compacted")assert.ok(!visible&&!JSON.stringify(input).includes("[live-compact:status-runs]"));
      const expected=lossy&&turn===15?secret:id;
      const size=compressed?1900:(lossy?12000:18000)+turn*35;
      const cached=!turn||coldStep(round,turn)?0:Math.min(size,rows.at(-1)?.input??0);
      const {usage,answer,fn}=live?await inference(base,model,payload,turn,0):
        {usage:{input:size,cached,uncached:size-cached,output:5,usd:null},answer:expected};
      rows.push({turn,...usage,forced:coldStep(round,turn),blocked:!!fn,correct:answer===expected&&!fn,...(lossy&&{visible,override:!!d.capacityOverride}),
        compressed,cut:d.reason==="compacted",deferred:!!d.cautiousDeferred,total:d.total,
        forecast:d.remainingSteps??null,payback:d.sustainedSteps??null});
      if(live){
        await writeFile(file+".tmp",JSON.stringify({model:label,project,round,wait,window,rows,...(lossy&&{lossy:true,wide:!!wide,extended:!!extended})}),{mode:0o600});
        await rename(file+".tmp",file);
      }
      console.log(turn,d.total,usage.input,usage.cached,d.reason,d.sustainedSteps,d.remainingSteps,stats.totalNewCuts,d.plannedSavings,d.cacheRatio);
      ready=true;return reply(res,null,answer||"EMPTY",usage);
    }catch(e){failed=e;res.writeHead(400);res.end("fixture rejected");}
  });
  try{
    await mkdir(home);await mkdir(work);
    await cp(resolve(process.env.LIVE_COMPACT_BENCH_PLUGIN||"packages/"+pkg),plugin,{recursive:true});
    const path=join(plugin,"dist","index.js");
    const original=await readFile(path,"utf8");
    const ablation=excludeWait(original);
    if(wait==="skip")await writeFile(path,ablation);
    if(wait==="hold"&&!lossy)await writeFile(path,original.replace("!cuts.every((c) => c.exactLog) && recoveryWait(","recoveryWait("));
    if(wait==="policy")assert.ok(original.includes("const needsRecovery = !cuts.every("));
    const big=Array(760).fill("INFO application configuration initialization completed");
    big[123]="INFO worker=3 checkpoint="+id;
    for(const [i,name] of files.entries()){
      const lines=lossy?Array.from({length:wide?455:320},(_,j)=>"application configuration initialization completed with successful connection verification record "+(j+(wide?455:320)*i)):big;
      if(lossy){lines[0]="checkpoint="+id;if(i===0)lines[170]=marker;}
      await writeFile(join(work,name),i>=2?"ready "+i:lines.join("\n"));
    }
    await new Promise(done=>server.listen(0,"127.0.0.1",done));
    env.DEEPSEEK_BASE_URL="http://127.0.0.1:"+server.address().port;
    await cli("plugin","--profile","headless","add",plugin);
    const patch=join(dir,"settings.json");
    for(turn=1;turn<=(extended?50:24);turn++){
      ready=false;
      if(coldStep(round,turn))salt=randomUUID();
      if(turn===14)window=Math.ceil(rows.at(-1).total/.88);
      await writeFile(patch,JSON.stringify([{id:pkg,config:{strategy:"conservative",contextWindow:window,minTokens:turn<14?1000000:1000}}]));
      const task=lossy&&turn===15?"只按先前搜索结果回答，audit sample 后的四位数字是多少？只输出数字，无资料则答 UNKNOWN。":"只按已提供的资料回答第"+turn+"问。checkpoint 的数字是多少？仅输出该数字。";
      const result=await cli("headless","--patch",patch,"--permission-mode","workspace-write","--approval-policy","never","--json",
        ...(session?["--session-id",session]:[]),task);
      if(failed)throw failed;
      session??=result.match(/session-[a-f0-9-]+/)?.[0];assert.ok(session&&ready);
    }
  }catch(e){if(!live)console.error(failed??e.name);throw e;}finally{server.close();await rm(dir,{recursive:true,force:true});}
}
if(import.meta.main){
  const {values:v}=parseArgs({options:{extended:{type:"boolean"},wide:{type:"boolean"},lossy:{type:"boolean"},root:{type:"string"},live:{type:"boolean"},wait:{type:"string"},project:{type:"string"},round:{type:"string"}}});
  assert.ok(["hold","skip","policy"].includes(v.wait)&&["pricing","queue"].includes(v.project)&&["1","2"].includes(v.round));
  assert.ok(!v.extended||v.wide);
  assert.ok(!v.wide||v.lossy);
  assert.ok(!v.lossy||v.wait!=="policy");
  await run({...v,round:Number(v.round)}).catch(e=>{console.error("cache probe failed",e.code||e.name);process.exitCode=1;});
}
