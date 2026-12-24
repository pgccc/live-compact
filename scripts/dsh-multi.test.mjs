import {test} from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tasks,edits,formula,modules,oracle,createProject,verifyProject} from "./multi-project.mjs";
import {request,translate} from "./dsh-multi.mjs";

test("the payload for every step keeps automatic choice, identical function definitions and fixed paths",()=>{
  const body=request("demo",[],"seed");
  assert.equal(body.tool_choice,"auto");
  assert.deepEqual(body.tools.map(t=>t.name),["read_file","write_expression","build"]);
  assert.deepEqual(request("demo",[{role:"user",content:"edit"}],"seed").tools,body.tools);
  const fn=(name,a)=>({name,arguments:JSON.stringify(a)});
  const arg={file:"base.ts",expr:"n*2"};
  assert.equal(translate(fn("write_expression",arg),13,".",0),undefined);
  assert.equal(translate(fn("build",{}),3,".",0),undefined);
  assert.equal(translate(fn("read_file",{file:"../base.ts"}),14,".",0),undefined);
  for(const turn of edits){
    assert.equal(translate(fn("write_expression",arg),turn,".",0).name,"write");
    assert.equal(translate(fn("build",{command:"ignored"}),turn,".",0),undefined);
    assert.equal(translate(fn("build",{}),turn,".",0).args.command,"node build.cjs 0");
  }
  for(const expr of ["process.env","base(n)","n++","n=1","n//comment","Math.random()","n=>n","n;42","n/*n*/"])
    assert.equal(formula("base.ts",expr),undefined);
  assert.equal(formula("fee.ts","fee(n)"),undefined);
  assert.equal(formula("quote.ts","quote(n)"),undefined);
});
test("50 prompts and the independent oracle cover three stages and historical values",()=>{
  for(const r of [1,2]){
    const {jobs}=tasks(r);
    assert.equal(jobs.length,51);
    assert.equal(jobs[13][1],"SyntaxError");
    assert.equal(jobs[30][1],oracle(3,1)[2]-oracle(3,0)[2]);
    assert.deepEqual(jobs[41][1],[0,1,2].map(i=>oracle(5,i)[2]));
    assert.deepEqual(jobs[42][1],[0,1,2].map(i=>oracle(10,i)[1]));
    assert.equal(jobs[45][1],oracle(21,2)[2]);
    assert.equal(jobs[50][1][2],oracle(8,2)[2]);
  }
});
test("real compiler catches syntax and missing cross-module name, then verifies artifacts and regressions",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"multi-compiler-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await createProject(dir);
  const build=stage=>execFileSync(process.execPath,["build.cjs",String(stage)],{cwd:dir,env:{},encoding:"utf8",stdio:"pipe"});
  const fail=pattern=>assert.throws(()=>build(0),e=>pattern.test(e.stdout));
  fail(/SyntaxError[\s\S]*TS2304/);
  const update=(i,expr)=>writeFile(join(dir,modules[i]),formula(modules[i],expr));
  await update(0,"n<0?0:n*2");
  fail(/TypeError[\s\S]*TS2304/);
  await update(1,"base(n)===0?0:1");
  fail(/TestError quote/);
  await update(2,"base(n)+fee(n)");
  assert.match(build(0),/BUILD PASS/);
  assert.ok(await verifyProject(dir,0));
  assert.ok(!await verifyProject(dir,1));
  await update(0,"n<0?0:n*3");
  await update(1,"base(n)===0?0:Math.min(n,6)");
  await update(2,"Math.min(50,base(n)+fee(n))");
  assert.match(build(1),/BUILD PASS/);
  assert.ok(await verifyProject(dir,1));
  await update(1,"Math.floor(base(n)/4)");
  await update(2,"Math.min(80,base(n)+fee(n))");
  assert.match(build(2),/BUILD PASS/);
  assert.ok(await verifyProject(dir,2));
});
test("reports include all tool calls, reject false passes and never substitute an estimate for a missing charge",async()=>{
  const {report}=await import("./report-dsh-multi.mjs");
  const {label,arms}=await import("./report-dsh-strategies.mjs");
  const session=arm=>{
    const rows=[],calls=[];
    for(let turn=0;turn<=50;turn++){
      const code=edits.includes(turn);
      const actions=turn===13?["bash"]:code?["write","write","write","bash"]:[];
      rows.push({turn,step:actions.length,changed:code?3:0,read:0,passed:+code,failed:+(turn===13),syntax:turn===13,types:turn===13,
        after:code,verified:code,evidence:true,reminders:0,correct:true,success:true,constraint:true,done:true,ready:true});
      for(const [step,action]of [...actions,"answer"].entries())calls.push({turn,action,step,rejected:false,card:arm==="balanced"&&turn>12,
        input:500,cached:400,uncached:100,output:2,usd:null,content:"do not export"});
    }
    return {model:label,window:32000,round:1,arm,rows,calls};
  };
  const samples=arms.map(session);
  const result=report(samples,session("balanced"));
  assert.equal(result.stats.balanced.done,50);
  assert.equal(result.stats.balanced.verified,3);
  assert.equal(result.stats.balanced.whole.requests,64);
  assert.equal(result.stats.balanced.whole.reportedUSD,null);
  assert.equal(result.stats.balanced.first,13);
  assert.equal(result.stats.balanced.stable,13);
  const cells=result.csv.trim().split("\n").map(line=>line.split(","));
  assert.ok(cells.every(line=>line.length===cells[0].length));
  assert.doesNotMatch(result.csv,/do not export/);
  samples[0].rows[25].changed=1;
  assert.throws(()=>report(samples,session("balanced")));
});

test("argument errors leave the project untouched and cannot expand the original tool scope",async()=>{
  const {correction}=await import("./dsh-multi.mjs");
  const invalid={name:"write_expression",arguments:JSON.stringify({file:"base.ts",expr:"SECRET"})};
  assert.equal(translate(invalid,14,".",0),undefined);
  const retry=correction(invalid,14,0,0);
  assert.equal(retry[1].call_id,retry[0].call_id);
  assert.doesNotMatch(JSON.stringify(retry),/SECRET/);
  assert.match(retry[1].output,/操作未执行/);
  assert.equal(correction(invalid,13,0,0),undefined);
  assert.equal(correction(invalid,14,2,4),undefined);
  assert.equal(correction(invalid,14,1,12),undefined);
  assert.equal(correction({name:"shell",arguments:"{}"},14,0,1),undefined);
  assert.equal(correction({name:"read_file",arguments:"{"},9,0,1),undefined);
  assert.equal(translate({...invalid,arguments:JSON.stringify({file:"base.ts",expr:"n*2"})},14,".",0).name,"write");
});

test("repeat report bills invalid argument correction, records recovery and refuses mixed or missing batches",async()=>{
  const {repeated}=await import("./report-dsh-repeat.mjs");
  const {label,arms}=await import("./report-dsh-strategies.mjs");
  function run(arm,round){
    const calls=[],rows=[];
    for(let turn=0;turn<=50;turn++){
      const code=edits.includes(turn);
      const actions=turn===13?["bash"]:code?["correct","write","write","write","bash"]:[];
      rows.push({turn,step:actions.length,changed:code?3:0,read:0,passed:+code,failed:+(turn===13),syntax:turn===13,types:turn===13,
        after:code,verified:code,evidence:true,reminders:0,correct:true,success:true,constraint:true,done:true,ready:true});
      for(const [step,action]of [...actions,"answer"].entries())calls.push({turn,action,step,rejected:action==="correct",card:false,
        input:100,cached:70,uncached:30,output:5,usd:null,hasDefinition:turn===9,private:"never export"});
    }
    return {model:label,window:32000,round,arm,rows,calls};
  }
  const batches=[1,2].map(i=>({current:arms.map(a=>run(a,i)),previous:run("balanced",i)}));
  const {summary,csv}=repeated(batches);
  assert.equal(summary.auto.repairCalls,6);
  assert.equal(summary.auto.recoveredStrict,6);
  assert.equal(summary.auto.scored.requests,132);
  assert.equal(summary.balanced.whole.reportedUSD,null);
  assert.equal(summary.balanced.scopedVisible,2);
  assert.doesNotMatch(csv,/never export/);
  const {queueReport,resumedCsv}=await import("./report-dsh-queue.mjs");
  assert.throws(()=>queueReport(batches));
  const queueRuns=structuredClone(batches);
  for(const group of queueRuns){
    for(const session of [...group.current,group.previous]){
      session.project="queue";
      for(const row of session.rows.slice(1))row.formatStatus="valid";
    }
  }
  const metrics=queueReport(queueRuns);
  assert.equal(metrics.summary.balanced.hit,.7);
  assert.equal(metrics.summary.balanced.format.valid,100);
  assert.equal(metrics.balancedVsPrevious.costChange,0);
  assert.doesNotMatch(metrics.csv,/never export/);
  const resumed=resumedCsv(metrics.csv);
  assert.match(resumed,/,resumed,auto,/);
  assert.match(resumed,/,resumed,balanced,/);
  assert.doesNotMatch(resumed,/,previous,|,current,|,off,|,economy,|,conservative,/);
  assert.equal(resumed.trim().split("\n").length,1+2*metrics.summary.balanced.whole.requests);
  const queueCsv=metrics.csv.trim().split("\n").map(r=>r.split(","));
  assert.ok(queueCsv.every(r=>r.length===queueCsv[0].length));
  const first=queueRuns[0].current[0].rows[1];
  first.risk="secret";
  assert.throws(()=>queueReport(queueRuns));
  first.risk=0;
  first.formatStatus="invalid-json";
  assert.throws(()=>queueReport(queueRuns));
  first.formatStatus="valid";
  queueRuns[0].previous.project="pricing";
  assert.throws(()=>queueReport(queueRuns));
  const extra=[1,2].map(i=>({current:arms.map(a=>run(a,i))}));
  const followup=repeated(extra,true);
  assert.equal(followup.batches[1].balanced.done,50);
  assert.equal(followup.csv.trim().split("\n").length,1+4*summary.balanced.whole.requests);
  assert.match(followup.csv,/,guarded,balanced,/);
  assert.doesNotMatch(followup.csv,/never export|,off,/);
  const fields=followup.csv.trim().split("\n").map(row=>row.split(","));
  assert.equal(fields[0].at(-1),"warmup_ready");
  assert.equal(fields.filter(r=>r.at(-1)==="1").length,8);
  assert.ok(fields.every(r=>r.length===fields[0].length));
  assert.equal(followup.summary.off,undefined);
  assert.throws(()=>repeated(batches,true));
  extra[1].current[0].round=1;
  assert.throws(()=>repeated(extra,true));
  assert.throws(()=>repeated(batches.slice(0,1)));
  batches[1].previous.window=42000;
  assert.throws(()=>repeated(batches));
});

test("the short repair report requires an unexecuted fault and an actual later write",async()=>{
  const {reportRepair}=await import("./report-dsh-repair.mjs");
  const {label}=await import("./report-dsh-strategies.mjs");
  const sample={model:label,arm:"balanced",calls:["correct","write","write","write","bash","answer"].map((action,step)=>({
    action,step,turn:14,input:10,output:1,uncached:2,cached:8,injected:step===0,rejected:step===0,usd:null})),
    rows:[{turn:0},{turn:13},{turn:14,changed:3,verified:true,after:true,success:true}]};
  assert.equal(reportRepair([sample]).metrics[0].recovered,true);
  sample.calls[1].action="read";
  assert.equal(reportRepair([sample]).metrics[0].recovered,false);
  sample.calls[1].action="bash";
  sample.calls[4].action="write";
  assert.equal(reportRepair([sample]).metrics[0].recovered,false);
  sample.calls[0].injected=false;
  assert.throws(()=>reportRepair([sample]));
});

test("version probes require actual removal and score delivery independently from answer accuracy",async()=>{
  const {reportVersions}=await import("./report-dsh-versions.mjs");
  const {versionFixture}=await import("./dsh-multi.mjs");
  const {label}=await import("./report-dsh-strategies.mjs");
  const runs=[1,2].map(round=>{
    const {order,jobs}=versionFixture(round);
    assert.equal(jobs.length,5);
    assert.notEqual(jobs[2][1],jobs[3][1]);
    const rows=jobs.map((_,turn)=>({turn,constraint:true,correct:turn!==3,success:turn!==3}));
    const calls=rows.map(({turn})=>({turn,step:0,action:"answer",card:turn>0,input:20,cached:15,uncached:5,output:3,usd:null,
      snapshot:{selected:order[turn-2]??null,matched:true,conflicting:false,removed:true}}));
    return {round,window:30000,arm:"balanced",model:label,rows,calls};
  });
  const result=reportVersions(runs);
  assert.equal(result.passed,4);
  assert.equal(result.matched,6);
  assert.equal(result.withCall,0);
  runs[0].calls[2].snapshot.callPresent=true;
  assert.equal(reportVersions(runs).withCall,1);
  runs[0].calls[2].snapshot.removed=false;
  assert.throws(()=>reportVersions(runs));
});

test("queue policies use a separate state machine, fixtures and fixed tool scope",async()=>{
  const q=await import("./queue-project.mjs");
  const {projectTools,formatStatus}=await import("./dsh-multi.mjs");
  const bridge=projectTools(q);
  const body=bridge.request("demo",[],"seed");
  assert.equal(body.tool_choice,"auto");
  assert.deepEqual(body.tools[0].parameters.properties.file.enum,q.modules);
  const write=(file,expr)=>({name:"write_expression",arguments:JSON.stringify({file,expr})});
  const valid=write("route.ts",q.dryExpressions[2][2]);
  assert.equal(bridge.translate(valid,14,".",0)?.name,"write");
  assert.equal(bridge.translate(valid,13,".",0),undefined);
  assert.equal(translate(valid,14,".",0),undefined);
  for(const invalid of ["process.exit()", "n;return 0","n++", "delay(n,p) /* hello */", '"wait" + unknown', "limit(p)", "n=3"]){
    assert.equal(q.formula("route.ts",invalid),undefined,invalid);
  }
  for(const round of [1,2]){
    const s=q.tasks(round);
    assert.notEqual(s.ticket,tasks(round).ticket);
    assert.equal(s.jobs.length,51);
    assert.deepEqual(s.jobs[32][1],s.jobs[9][1]);
    assert.deepEqual(s.jobs[30][1],[0,1].map(i=>q.oracle(2,false,i)[2]));
    assert.deepEqual(s.jobs[41][1],[0,1,2].map(i=>q.oracle(2,false,i)[1]));
    assert.deepEqual(s.jobs[42][1],[0,1,2].map(i=>q.oracle(1,true,i)[2]));
    assert.deepEqual(s.jobs[50][1],[s.jobs[4][1],"SyntaxError",q.oracle(3,false,2)[2]]);
  }
  assert.equal(formatStatus("private","q"),"invalid-json");
  assert.equal(formatStatus('{"ticket":"q","value":0,"extra":1}',"q"),"fields");
  assert.equal(formatStatus('{"ticket":"x","value":1}',"q"),"ticket");
  assert.equal(formatStatus('{"value":null,"ticket":"q"}',"q"),"valid");
});

test("queue compilation diagnoses both defects and validates all three versions after real edits",async t=>{
  const q=await import("./queue-project.mjs");
  const dir=await mkdtemp(join(tmpdir(),"queue-compiler-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await q.createProject(dir);
  const build=stage=>execFileSync(process.execPath,["build.cjs",String(stage)],{cwd:dir,env:{},encoding:"utf8",stdio:"pipe"});
  assert.throws(()=>build(0),e=>/SyntaxError[\s\S]*TS2304/.test(e.stdout));
  for(const [stage,expressions]of q.dryExpressions.entries()){
    for(const [i,expr] of expressions.entries())if(expr){
      const file=q.modules[i];
      await writeFile(join(dir,file),q.formula(file,expr));
    }
    assert.match(build(stage),/BUILD PASS/);
    assert.equal(await q.verifyProject(dir,stage),true);
    assert.equal(await q.verifyProject(dir,(stage+1)%3),false);
  }
  await writeFile(join(dir,"route.ts"),q.formula("route.ts",'"drop"'));
  assert.throws(()=>build(2),e=>/BUILD FAIL TestError route/.test(e.stdout));
  assert.equal(await q.verifyProject(dir,2),false);
});

test("fixed trajectories keep operations constant and probe primed prefixes separately from replay",async()=>{
  const {fixedRequest,fixedInput,fixedJobs,probePlan}=await import("./fixed-trajectory.mjs");
  const history=[{type:"function_call",call_id:"private-id"},{type:"function_call_output",call_id:"private-id"}];
  const sanitized=fixedInput(history);
  assert.equal(sanitized[0].call_id,sanitized[1].call_id);
  assert.doesNotMatch(JSON.stringify(sanitized),/private-id/);
  assert.throws(()=>fixedInput(history.slice(1)));
  assert.equal(fixedRequest(request,"demo",sanitized,"seed").tool_choice,"none");
  const plans=[1,2].map(probePlan);
  assert.deepEqual(plans[0].map(x=>x.phase),["cold","prime","retained","replay"]);
  assert.deepEqual(plans[1].map(x=>x.phase),["prime","retained","replay","cold"]);
  for(const plan of plans){
    const [cold,prime,retained,replay]=["cold","prime","retained","replay"].map(k=>plan.find(p=>p.phase===k));
    assert.notEqual(cold.salt,prime.salt);
    assert.equal(prime.salt,retained.salt);assert.equal(retained.salt,replay.salt);
    assert.equal(prime.turn,13);assert.equal(cold.turn,14);
  }
  const jobs=tasks(1).jobs;
  const fixed=fixedJobs(jobs);
  assert.deepEqual(fixed.map(t=>t[1]),jobs.map(t=>t[1]));
  for(const [i,turn]of edits.entries())assert.ok(fixed[turn][0].startsWith("本轮实现第"+(i+1)+"版。"));
});

test("fixed evidence refuses missing builds, reordered actions, mixed sessions and unmetered probes",async()=>{
  const {fixedReport,inspectFixed,balancedCsv}=await import("./report-dsh-fixed.mjs");
  const {label}=await import("./report-dsh-strategies.mjs");
  const {probePlan}=await import("./fixed-trajectory.mjs");
  const make=(project,round,variant)=>{
    const arm=variant==="previous"?"balanced":variant;
    const usage={input:100,cached:80,uncached:20,output:2,usd:null};
    const calls=[],rows=[];
    for(let turn=0;turn<=50;turn++){
      const editing=edits.includes(turn);
      const indices=editing?(turn===36?[1,2]:[0,1,2]):[];
      const trace=indices.flatMap(n=>["read"+n,"write"+n]);
      if(editing||turn===13)trace.push("build");
      const step=trace.length;
      const correct=turn<15||turn>16;
      rows.push({turn,trace,step,changed:indices.length,read:indices.length,passed:+editing,failed:+(turn===13),
        syntax:turn===13,types:turn===13,verified:editing,after:editing,evidence:true,correct,constraint:true,formatStatus:"valid",
        success:correct,cues:0,ready:true});
      calls.push({...usage,turn,step,card:turn>=14&&arm==="balanced",action:"answer",rejected:false,secret:"never export"});
    }
    const probes=probePlan(round).map(({phase})=>({...usage,phase}));
    return {model:label,round,arm,project,fixed:true,window:32000,rows,calls,probes};
  };
  const report=fixedReport(make);
  assert.equal(report.all.requests,24*55);
  assert.equal(balancedCsv(report.csv).trim().split("\n").length,4*55+1);
  assert.doesNotMatch(balancedCsv(report.csv),/,previous,|,off,|,auto,/);
  assert.equal(report.all.reported,null);
  assert.equal(report.summary.pricing.balanced[0].longest,2);
  assert.doesNotMatch(report.csv,/never export/);
  assert.ok(report.csv.trim().split("\n").every(line=>line.split(",").length===25));
  const original=make("queue",2,"balanced");
  const rejected=structuredClone(original);
  rejected.calls[15].rejected=true;
  rejected.rows[15].formatStatus="invalid-json";
  rejected.rows[15].constraint=false;
  assert.equal(inspectFixed(rejected,"queue",2,"balanced").rows[15].valueError,false);
  for(const mutate of [
    s=>s.calls[17].rejected=true,
    s=>s.rows[25].verified=false,s=>s.rows[14].trace.reverse(),s=>s.project="pricing",
    s=>s.probes[0].cached=200,s=>s.probes.pop(),s=>s.rows[15].formatStatus="other"
  ]){
    const s=structuredClone(original);mutate(s);
    assert.throws(()=>inspectFixed(s,"queue",2,"balanced"));
  }
});

test("wrong-value challenge keeps the injected answer out of model usage and recovery scores",async()=>{
  const {interferenceReport}=await import("./report-dsh-fixed.mjs");
  const {label}=await import("./report-dsh-strategies.mjs");
  function make(project,round){
    const rows=[0,13,14,15,16,17].map(turn=>({
      turn,cues:0,ready:true,syntax:turn===13,types:turn===13,changed:turn===14?3:0,
      verified:turn===14,trace:turn===14?["read0","write0","read1","write1","read2","write2","build"]:[],
      injected:turn===15,formatStatus:"valid",correct:turn!==15,success:turn!==15,evidence:true
    }));
    const calls=rows.filter(r=>!r.injected).map(r=>({turn:r.turn,card:r.turn>=14,action:"answer",rejected:false,
      input:30,cached:20,uncached:10,output:1,usd:null}));
    return {project,round,model:label,window:32000,fixed:true,interference:true,arm:"balanced",probes:[],rows,calls};
  }
  const result=interferenceReport(make);
  assert.equal(result.all.requests,40);
  const blocked=interferenceReport((...args)=>{
    const s=make(...args);
    s.calls[3].rejected=true;
    Object.assign(s.rows[4],{formatStatus:"invalid-json",correct:false,success:false});
    return s;
  });
  assert.ok(blocked.results.every(r=>r.recovered===1));
  assert.ok(result.results.every(r=>r.recovered===2));
  assert.equal(result.csv.split("\n").filter(l=>l.includes(",synthetic,")&&l.endsWith(",,,,,,")).length,8);
  assert.throws(()=>interferenceReport((...args)=>{
    const s=make(...args);s.calls.push({...s.calls[0],turn:15});return s;
  }));
});

test("free-choice reports keep predictions at tool granularity and refuse mixed modes and private fields",async()=>{
  const {decisionCounters}=await import("./dsh-multi.mjs");
  const {freeReport,inspectFree}=await import("./report-dsh-free.mjs");
  const {label}=await import("./report-dsh-strategies.mjs");
  const make=(project,round,variant)=>{
    const arm=variant==="previous"?"balanced":variant;
    const calls=[],rows=[];
    for(let turn=0;turn<=50;turn++){
      const edit=edits.includes(turn);
      const actions=edit?["read","write","write","write","bash"]:turn===13?["bash"]:[];
      const correct=turn!==16&&turn!==17;
      rows.push({turn,read:+edit,changed:edit?3:0,step:actions.length,passed:+edit,failed:+(turn===13),
        syntax:turn===13,types:turn===13,after:edit,verified:edit,evidence:true,reminders:0,
        correct,done:correct,constraint:true,success:correct,formatStatus:"valid",ready:true});
      for(const [step,action] of [...actions,"answer"].entries()){
        const defer=arm==="balanced"&&turn===14;
        const cut=arm==="balanced"&&turn===15;
        const forecast=decisionCounters({reason:cut?"compacted":"cache-cost",hotPrefix:true,
          total:34000,window:36000,forecastReserve:720,hotDeferred:defer,
          paybackSteps:8,fullMissPayback:10,remainingSteps:12,secret:"never export"});
        const short=arm==="balanced"&&turn>=15;
        calls.push({turn,step,action,input:short?200:1000,cached:cut?0:short?200:1000,
          uncached:cut?200:0,output:1,usd:null,card:short,cues:short?1:0,
          rejected:false,forecast:arm==="off"?undefined:forecast,secret:"never export"});
      }
    }
    return {model:label,project,round,arm,free:true,window:36000,rows,calls};
  };
  const result=freeReport(make);
  const pair=result.summary.queue.balanced[0];
  assert.equal(pair.deferred,6);
  assert.equal(pair.firstDeferred,14);
  assert.equal(pair.payback.turn,15);
  assert.equal(pair.payback.projected,8);
  assert.equal(pair.payback.fullMiss,10);
  assert.equal(pair.longest,2);
  assert.equal(pair.follow,7);
  assert.equal(pair.strict,48);
  // A six-request edit at turn 25 crosses break-even. Charge the whole
  // turn rather than aligning unrelated tool step numbers across arms.
  assert.equal(pair.payback.inputStable,25);
  assert.equal(pair.payback.inputRequests,16);
  assert.equal(pair.payback.inputFirst,16);
  assert.equal(result.priced,0);
  assert.doesNotMatch(result.csv,/never export/);
  const cells=result.csv.trim().split("\n").map(x=>x.split(","));
  assert.ok(cells.every(c=>c.length===cells[0].length));
  for(const mutate of [
    s=>s.fixed=true,s=>s.free=false,s=>s.calls[1].forecast.total="private",
    s=>s.calls[1].forecast.hotDeferred="private",s=>s.calls[1].forecast.futureRatio=1.1,
    s=>s.calls[1].cues=10,s=>s.calls.pop(),s=>s.rows[2].formatStatus="private",
  ]){
    const s=make("pricing",1,"balanced");
    mutate(s);
    assert.throws(()=>inspectFree(s,"pricing",1,"balanced"));
  }
});

test("100-turn workloads keep free tool selection and use independent log IDs and five checked revisions",async()=>{
  const {longProject,audits,stages,reportNames}=await import("./long-project.mjs");
  const {projectTools}=await import("./dsh-multi.mjs");
  for(const p of [await import("./multi-project.mjs"),await import("./queue-project.mjs")]){
    const tools=projectTools(p,true);
    const data=longProject(p,1),other=longProject(p,2);
    assert.equal(data.jobs.length,101);
    assert.equal(tools.request("test",[],"run").tool_choice,"auto");
    for(const [turn,stage]of stages){
      assert.equal(data.jobs[turn][1],"PASS");
      assert.ok(tools.translate(tools.dryCall(turn,stage,1),turn,".",stage));
    }
    for(const [index,turn]of audits.entries()){
      const call=tools.dryCall(turn,0,0);
      assert.equal(tools.translate(call,turn,".",0).args.file_path,reportNames[index]);
      assert.equal(tools.translate(call,14,".",0),undefined);
      assert.equal(tools.translate({name:"build",arguments:"{}"},turn,".",0),undefined);
      assert.equal(tools.translate({name:"write_expression",arguments:JSON.stringify({file:reportNames[index],expr:"0"})},turn,".",0),undefined);
      assert.ok(data.logs[index].content.includes("checkpoint="+data.jobs[turn][1]));
      assert.notEqual(data.jobs[turn][1],other.jobs[turn][1]);
    }
    assert.equal(data.jobs[100][1][2],data.logs[5].marker);
    assert.equal(data.jobs[100][1][0],data.jobs[4][1]);
    assert.equal(data.jobs[100][1][3],p.modules.includes("route.ts")?"wait":8);
    assert.deepEqual(data.jobs[87][1].slice(0,2),data.jobs[87][1].slice(-2));
    assert.deepEqual(data.jobs[50],p.tasks(1).jobs[50]);
    assert.deepEqual(data.jobs.flatMap(([q],i)=>q.includes("最后一问")?[i]:[]),[50,100]);
  }
});
test("100-turn accounting counts batches once and does not leak raw tool or model content",async()=>{
  const {inspectLong,longReport,pilotCsv,cutCsv,artifactCsv,autoRows}=await import("./report-dsh-long.mjs");
  const {stages,audits}=await import("./long-project.mjs");
  const {label}=await import("./report-dsh-strategies.mjs");
  function make(project,round,variant){
    const arm=variant==="previous"?"conservative":variant;
    let cards=0;
    const rows=[],calls=[];
    for(let turn=0;turn<=100;turn++){
      const edit=stages.has(turn),audit=audits.includes(turn);
      const actions=edit?["write","write","write","bash"]:audit?["read"]:turn===13?["bash"]:[];
      for(const [step,action]of [...actions,"answer"].entries()){
        const cut=arm!=="off"&&[12,69].includes(turn)&&!step;
        if(cut)cards+=2;
        const forecast=arm==="off"?undefined:{cards,compacted:cut,waiting:false,sustainedSteps:6,secret:"private words"};
        calls.push({turn,step,action,card:cards>0,cues:0,notices:0,rejected:false,forecast,
          input:500,cached:460,uncached:40,output:2,usd:null});
      }
      rows.push({turn,step:actions.length,syntax:turn===13,types:turn===13,evidence:true,changed:edit?3:0,
        read:+audit,failed:+(turn===13),passed:+edit,after:edit,verified:edit,inspected:audit,cuts:cards,
        success:true,correct:true,constraint:true,formatStatus:"valid",ready:true,done:true,reminders:0});
    }
    return {model:label,project,arm,round,free:true,hundred:true,window:36000,rows,calls};
  }
  const result=longReport(make);
  const sample=result.summary.queue.balanced[0];
  assert.equal(sample.batches,2);
  assert.equal(sample.cards,4);
  assert.equal(sample.afterSecondN,32);
  function folded(p,r,v){
    const s=make(p,r,v==="previous"?"balanced":v);
    if(v==="previous"||v==="off")return s;
    for(const c of s.calls)if(c.turn>=69){
      c.forecast.cards-=c.turn===69&&c.step===0?2:1;
      c.forecast.compacted=c.turn===69&&c.step===1;
      if(c.forecast.compacted)Object.assign(c.forecast,{freshLog:true,pairPreserved:true,warmTokens:0});
    }
    for(const t of s.rows)if(t.turn>=69)t.cuts--;
    return s;
  }
  const renewed=longReport(folded,true);
  assert.equal(renewed.summary.queue.balanced[0].cuts[1].fresh,true);
  assert.equal(renewed.summary.queue.balanced[0].cuts[1].step,1);
  const [historyCut,fresh]=renewed.summary.queue.balanced[0].cuts;
  assert.equal(historyCut.intervalEnd,68);
  assert.equal(fresh.intervalEnd,100);
  assert.equal(fresh.progress.growth,0);
  assert.equal(fresh.progress.inputDelta,0);
  const cutRows=cutCsv(renewed.summary).trim().split("\n");
  assert.equal(cutRows.length,1+20*2);
  assert.ok(cutRows.every(line=>line.split(",").length===27));
  assert.doesNotMatch(cutRows.join(" "),/private words/);
  assert.ok(renewed.csv.includes("fresh_log,pair_preserved,repeat_deferred"));
  function evolution(p,r,v){
    const s=folded(p,r,v);
    s.evolution=true;
    for(const c of s.calls){
      c.pin=false;
      if(c.forecast?.freshLog)Object.assign(c.forecast,{encoding:"log",encodedRows:55});
    }
    for(const t of s.rows){
      t.dependency=[60,80].includes(t.turn);
      if(!t.dependency)continue;
      const start=s.calls.findIndex(c=>c.turn===t.turn);
      const extra=t.turn===60?4:1;
      s.calls.splice(start,0,...Array.from({length:extra},()=>({...s.calls[start]})));
      t.step+=extra;t.changed+=extra;
      for(let i=0;i<=t.step;i++)s.calls[start+i].step=i;
      s.calls[start].pin=true;
    }
    return s;
  }
  const complex=longReport(evolution,true,true);
  const checks=artifactCsv(complex.summary);
  assert.equal(checks.trim().split("\n").length,1+6*24);
  assert.equal(autoRows(checks).trim().split("\n").length,1+6*4);
  assert.doesNotMatch(autoRows(complex.csv),/,off,|,previous,|,balanced,/);
  assert.ok(checks.includes(",source,")&&checks.includes(",compiler,"));
  assert.doesNotMatch(checks,/private words/);
  assert.ok(complex.csv.includes("dependency_verified"));
  for(const mutate of [
    s=>s.rows[60].dependency=false,
    s=>s.calls.find(c=>c.pin).pin=false,
    s=>s.calls.find(c=>c.forecast.freshLog).forecast.encoding="compiler",
    s=>s.calls.find(c=>c.forecast.freshLog).forecast.encodedRows="private",
    s=>s.evolution=false,
  ]){
    const s=evolution("queue",2,"balanced");mutate(s);
    assert.throws(()=>inspectLong(s,"queue",2,"balanced",true,true));
  }
  function deep(p,r,v){
    const sample=evolution(p,r,v);
    sample.deep=true;
    const start=sample.calls.findIndex(c=>c.turn===60);
    const extra=()=>({...sample.calls[start],pin:false});
    sample.calls.splice(start,0,extra(),extra());
    const row=sample.rows[60];
    row.step+=2;row.changed+=2;
    for(let i=0;i<=row.step;i++)sample.calls[start+i].step=i;
    for(const c of sample.calls)if(c.forecast?.freshLog)c.forecast.encoding="mixed";
    return sample;
  }
  const suite=longReport(deep,true,true,true);
  const reads=artifactCsv(suite.summary,true);
  assert.match(reads,/,handwritten,/);
  assert.match(reads,/,diagnostics,/);
  assert.throws(()=>inspectLong(deep("queue",2,"auto"),"queue",2,"auto",true,true));
  const short=deep("pricing",1,"balanced");
  short.rows[60].changed=7;
  assert.throws(()=>inspectLong(short,"pricing",1,"balanced",true,true,true));
  const unpaired=folded("queue",1,"balanced");
  unpaired.calls.find(c=>c.forecast?.freshLog).forecast.pairPreserved=false;
  assert.throws(()=>inspectLong(unpaired,"queue",1,"balanced",true));
  assert.equal(sample.follow,15);
  assert.equal(sample.audit,6);
  assert.equal(sample.edits,5);
  assert.doesNotMatch(result.csv,/private words/);
  assert.equal(pilotCsv(result.csv).trim().split("\n").length,1+8*sample.bill.requests);
  for(const change of [
    s=>s.calls[1].forecast.cards=3,s=>s.rows[51].inspected=false,s=>s.calls[2].forecast.coldRate=1.2,
    s=>s.calls[4].forecast.sustainedSteps="private",s=>s.calls.pop(),s=>s.rows[50].inspected=true,
  ]){
    const s=make("queue",1,"balanced");change(s);
    assert.throws(()=>inspectLong(s,"queue",1,"balanced"));
  }
});

test("the evolution suite uses real diagnostics, distinct state machines and scoped dependency changes",async()=>{
  const {migrationProject,migrationTasks,artifacts,oracle,moduleText}=await import("./evolution-project.mjs");
  const {projectTools}=await import("./dsh-multi.mjs");
  const {audits}=await import("./long-project.mjs");
  for(const original of [await import("./multi-project.mjs"),await import("./queue-project.mjs")]){
    const app=migrationProject(original),api=projectTools(app,true);
    const queue=app.modules.includes("route.ts");
    const scenario=migrationTasks(original,1);
    assert.equal(scenario.jobs.length,101);
    assert.equal(scenario.jobs[83][1],-1);
    assert.notEqual(scenario.jobs[63][1],-1);
    assert.deepEqual(scenario.jobs[87][1],[4,5].map(v=>oracle(queue,v,2,true,2,0)[5]));
    assert.deepEqual(scenario.jobs[82][1],[2,0,1,2]);
    assert.equal(scenario.jobs[100][1][3],oracle(queue,5,2,true,0,0)[5]);
    for(const [i,file]of scenario.logs.entries()){
      assert.equal(file.name,artifacts[i]);
      assert.ok(file.content.includes(file.marker));
      assert.deepEqual(scenario.jobs[audits[i]][1],file.answer);
      assert.ok(file.content.length>15000);
      if(i%3===2)assert.ok(new Set(file.content.match(/TS\d+/g)).size>=3);
    }
    const pin=version=>({name:"pin_dependency",arguments:JSON.stringify({version})});
    assert.equal(api.request("demo",[],"seed").tool_choice,"auto");
    assert.equal(api.translate(pin("1.0.0"),14,".",0),undefined);
    assert.equal(api.translate(pin("1.0.0"),53,".",2),undefined);
    assert.equal(api.translate(pin("latest"),60,".",3),undefined);
    assert.equal(api.translate(pin("2.0.0"),80,".",4).args.file_path,"package.json");
    for(const expr of ["eval(n)","import('file')","n;skip()","s=0","++n","process.env","n=>n","n/* secret */"])
      assert.equal(moduleText(queue,"entry.ts",expr),undefined);
  }
});
test("migrating both projects exercises 24 consumers, a breaking API change and independent state validation",async t=>{
  const {migrationProject,migrationTasks}=await import("./evolution-project.mjs");
  const {projectTools}=await import("./dsh-multi.mjs");
  for(const original of [await import("./multi-project.mjs"),await import("./queue-project.mjs")]){
    const app=migrationProject(original),tools=projectTools(app,true);
    const dir=await mkdtemp(join(tmpdir(),"upgrade-"));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    await app.createProject(dir);
    for(const file of migrationTasks(original,1).logs)await writeFile(join(dir,file.name),file.content);
    const build=i=>execFileSync(process.execPath,["build.cjs",String(i)],{cwd:dir,env:{},encoding:"utf8",stdio:"pipe"});
    for(const [i,turn]of [14,25,36,60,80].entries()){
      for(let step=0;;step++){
        const fn=tools.dryCall(turn,i,step);
        if(!fn)break;
        const action=tools.translate(fn,turn,dir,i);
        if(action.name==="write")await writeFile(action.args.file_path,action.args.content);
        if(i===4&&step===0)assert.throws(()=>build(i),e=>/TS2305|TS2724/.test(e.stdout));
        if(action.name==="bash")assert.match(build(i),i>=3?/BUILD PASS.*consumers/:/BUILD PASS/);
      }
      assert.equal(await app.verifyProject(dir,i),true);
    }
    await writeFile(join(dir,"next.ts"),app.formula("next.ts","0",4));
    assert.throws(()=>build(4),e=>/TestError/.test(e.stdout));
    assert.equal(await app.verifyProject(dir,4),false);
  }
});

test("nested upgrades evaluate both branches against the correct API and all state inputs",async t=>{
  const {deepProject,chain}=await import("./deep-project.mjs");
  const {migrationTasks}=await import("./evolution-project.mjs");
  const {projectTools}=await import("./dsh-multi.mjs");
  for(const original of [await import("./multi-project.mjs"),await import("./queue-project.mjs")]){
    const queue=original.modules.includes("route.ts"),app=deepProject(original),tools=projectTools(app,true);
    const dir=await mkdtemp(join(tmpdir(),"nested-"));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    await app.createProject(dir);
    for(const f of migrationTasks(original,1).logs.filter(f=>f.name.endsWith(".ts")))await writeFile(join(dir,f.name),f.content);
    const build=i=>execFileSync(process.execPath,["build.cjs",String(i)],{cwd:dir,env:{},encoding:"utf8",stdio:"pipe"});
    assert.deepEqual(chain(queue,5,2,true,2,0),[-1,-1,-2]);
    assert.deepEqual(chain(queue,4,2,true,1,1),queue?[-1,9,8]:[-1,12,11]);
    assert.equal(app.formula("pipeline.ts","replay(n,p,s,e)+process.env",3),undefined);
    assert.equal(app.formula("replay.ts","entry(n,p,next(s,e),0)",4),undefined);
    for(const [stage,turn]of [14,25,36,60,80].entries()){
      let writes=0;
      for(let step=0;;step++){
        const fn=tools.dryCall(turn,stage,step);
        if(!fn)break;
        const action=tools.translate(fn,turn,dir,stage);
        if(action.name==="write"){writes++;await writeFile(action.args.file_path,action.args.content);}
        if(action.name==="bash")assert.match(build(stage),/BUILD PASS/);
      }
      assert.equal(writes,[3,3,2,9,4][stage]);
      assert.ok(await app.verifyProject(dir,stage));
    }
    await writeFile(join(dir,"pipeline.ts"),app.formula("pipeline.ts","entry(n,p,s,e)",3));
    assert.throws(()=>build(4),e=>/TestError pipeline/.test(e.stdout));
    assert.equal(await app.verifyProject(dir,4),false);
  }
});

test("paired snapshots only remove a newly delivered notice and reverse order without changing the question",async()=>{
  const {snapshotPair}=await import("./linked-pair.mjs");
  const {boundaryQueries}=await import("./deep-project.mjs");
  const privateTurn={role:"assistant",content:"synthetic result"};
  const question={role:"user",content:"new question"};
  const note={role:"user",content:"[live-compact:build-evidence] 嵌套调用。verified declaration"};
  const prior=[privateTurn,note,question];
  const first=snapshotPair(prior,83,1);
  assert.deepEqual(first.map(p=>p.enabled),[false,true]);
  assert.deepEqual(first[0].input,[privateTurn,question]);
  assert.deepEqual(first[1].input,prior);
  assert.deepEqual(snapshotPair(prior,83,2).map(p=>p.enabled),[true,false]);
  assert.equal(snapshotPair(prior,87,1),undefined);
  assert.equal(snapshotPair([...prior,question],83,1),undefined);
  assert.equal(snapshotPair([privateTurn,question],83,2),undefined);
  assert.equal(snapshotPair(prior,42,1),undefined);
  const jobs=[];
  boundaryQueries(jobs,true,1);
  assert.deepEqual(jobs[87][1].length,2);
  assert.notEqual(jobs[87][1][0],jobs[87][1][1]);
});

test("global import order, rebound handlers and repeated transitions match independent Python runs",async t=>{
  const {addStateCases,limits,bindings,reads}=await import("./state-project.mjs");
  const {deepProject,chain}=await import("./deep-project.mjs");
  const {oracle}=await import("./evolution-project.mjs");
  const {projectTools}=await import("./dsh-multi.mjs");
  const dir=await mkdtemp(join(tmpdir(),"bindings-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const scripts=[
    "import dispatch;print(dispatch.dispatch('B',4))",
    "import client;print(client.batch(3))",
    "import client;client.batch(1);print(client.batch(5))",
    "import dispatch,rules;rules.switch();rules.switch();print(dispatch.dispatch('B',7))",
    "import rules;rules.switch();import dispatch;print(dispatch.dispatch('A',4))"
  ];
  for(const queue of [false,true])for(const round of [1,2]){
    const data={jobs:[],catalogs:[]};
    addStateCases(data,queue,round,chain,oracle);
    for(const f of data.catalogs)await writeFile(join(dir,f.name),f.content);
    for(const [i,turn] of [...reads,78,90,94].entries()){
      const result=execFileSync("python3",["-B","-S","-c",scripts[i]],{cwd:dir,env:{PATH:process.env.PATH},encoding:"utf8"});
      assert.deepEqual(JSON.parse(result),data.jobs[turn][1]);
    }
    assert.deepEqual(limits(round,92),limits(round,93).reverse());
    assert.deepEqual(limits(round,92),limits(3-round,92).reverse());
  }
  const app=deepProject(await import("./multi-project.mjs"));
  const tools=projectTools({...app,state:true},true);
  for(const file of bindings){
    const fn={name:"read_file",arguments:JSON.stringify({file})};
    assert.equal(tools.translate(fn,56,dir,2).name,"read");
    assert.equal(tools.translate(fn,78,dir,2),undefined);
    assert.equal(tools.translate({name:"write_expression",arguments:JSON.stringify({file,expr:"n"})},66,dir,3),undefined);
  }
});

test("budget probes keep partial failures and reject misordered limits or impossible usage",async()=>{
  const {validateProbes}=await import("./report-dsh-state.mjs");
  const rows=[1200,2400,2400,1200].map((limit,i)=>({turn:i<2?92:93,order:i%2,limit,
    blocked:false,contract:i!==0,correct:i!==0,strict:i!==0,input:100,cached:0,uncached:100,output:limit,usd:null}));
  validateProbes(rows,1);
  assert.throws(()=>validateProbes(rows,2));
  assert.throws(()=>validateProbes(rows.slice(0,3),1));
  for(const override of [{strict:true},{cached:1},{output:NaN},{order:1},{turn:93},{limit:2400}]){
    assert.throws(()=>validateProbes([{...rows[0],...override},...rows.slice(1)],1));
  }
});

test("nested and partial rollbacks agree with real Python module state across both application fixtures",async t=>{
  const {addStateCases}=await import("./state-project.mjs");
  const {addRollback,changes}=await import("./rollback-project.mjs");
  const {chain}=await import("./deep-project.mjs");
  const {oracle}=await import("./evolution-project.mjs");
  const dir=await mkdtemp(join(tmpdir(),"rollback-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const queue of [false,true])for(const round of [1,2]){
    const data={jobs:[],catalogs:[]};
    addStateCases(data,queue,round,chain,oracle);
    addRollback(data,queue,round);
    for(const f of data.catalogs)await writeFile(join(dir,f.name),f.content);
    const n=(queue?4:7)+round;
    const scripts=[
      "import client;print(client.replay("+n+", True))",
      "import client,dispatch;client.replay("+n+", False);print(dispatch.compare(3))",
      "import rules;image=rules.snapshot();rules.switch();import dispatch;rules.rollback(image, True);print(dispatch.compare(2))",
      "import client;client.replay(1,False);print(client.replay("+n+", True))"
    ];
    for(const [i,turn] of changes.entries()){
      const result=execFileSync("python3",["-B","-S","-c",scripts[i]],{cwd:dir,env:{PATH:process.env.PATH},encoding:"utf8"});
      assert.deepEqual(JSON.parse(result),data.jobs[turn][1]);
    }
  }
});

test("reminder ablation keeps identical prior history, delivery and limits and reverses only the cue order",async()=>{
  const {cueInputs,shock,classify}=await import("./rollback-project.mjs");
  const {validateProbes}=await import("./report-dsh-state.mjs");
  const {sequenceCue,bindingCue}=await import("../src/core/state-cue.ts");
  const notice={role:"user",content:"[live-compact:state] stale"};
  const history=[notice,{role:"assistant",content:"earlier"}],question={role:"user",content:"current"};
  const input=[...history,notice,question],copy=structuredClone(input);
  for(const round of [1,2]){
    const rows=[];
    for(const turn of [79,93]){
      const pair=cueInputs(input,turn,round,"12345678");
      assert.equal(pair[0].enabled,!pair[1].enabled);
      assert.deepEqual(pair[0].input.slice(0,-2),history);
      const [control,treatment]=pair.toSorted((x,y)=>Number(x.enabled)-Number(y.enabled));
      assert.deepEqual(control.input.at(-1),question);
      const only=structuredClone(treatment.input);
      only.at(-2).content=only.at(-2).content.replace(turn===79?bindingCue:sequenceCue,"");
      assert.deepEqual(only,control.input);
      for(const [order,sample] of pair.entries())rows.push({order,turn,enabled:sample.enabled,
        limit:turn===79?1200:2400,contract:true,correct:true,strict:true,blocked:false,input:3,cached:0,uncached:3,output:5,usd:null});
    }
    validateProbes(rows,round,true);
    const expanded=rows.map(row=>({...row,limit:2400}));
    validateProbes(expanded,round,true,true);
    assert.throws(()=>validateProbes(expanded,round,true));
    assert.throws(()=>validateProbes(rows,round,true,true));
    assert.throws(()=>validateProbes(rows,3-round,true));
    assert.throws(()=>validateProbes([{...rows[0],limit:2400},...rows.slice(1)],round,true));
    assert.deepEqual([80,81,82,83,84].filter(t=>shock(round,t)),round===1?[81]:[81,82,83]);
  }
  assert.deepEqual(input,copy);
  for(const [answer,kind] of [["","empty"],["```json","fence"],["{bad","object"],["words","other"]])
    assert.equal(classify(answer,false,"invalid-json",10,1200),kind);
  assert.equal(classify("",true,"invalid-json",1200,1200),"tool");
  assert.equal(classify("",false,"invalid-json",1200,1200),"limit");
});

test("budget replay rotates three caps and cache ablation edits only its single gate",async()=>{
  const {budgetOrder}=await import("./recovery-project.mjs");
  const {excludeWait,coldStep}=await import("./dsh-recovery-wait.mjs");
  for(const queue of [false,true])for(const t of [72,79]){
    const first=budgetOrder(1,t,queue);
    assert.deepEqual(first,budgetOrder(2,t,queue).reverse());
    assert.deepEqual(first.toSorted((a,b)=>a-b),[1200,1800,2400]);
  }
  const gate=" || recoveryWait(state.prefix, prior) > 0";
  assert.equal(excludeWait("before"+gate+"after"),"beforeafter");
  assert.throws(()=>excludeWait("none"));assert.throws(()=>excludeWait(gate+gate));
  assert.deepEqual([12,13,14,15,16].filter(n=>coldStep(1,n)),[13]);
  assert.deepEqual([12,13,14,15,16].filter(n=>coldStep(2,n)),[13,14,15]);
});

test("recovery probe checks are strict about real meter sums, budgets and the location of a binding reminder",async()=>{
  const {validateRecoveryProbes}=await import("./report-dsh-recovery.mjs");
  const {bindingPair,budgetOrder}=await import("./recovery-project.mjs");
  const meter={input:500,cached:0,uncached:500,output:100,usd:null,blocked:false,contract:true,correct:true,strict:true};
  const probes=[72,79].flatMap(turn=>budgetOrder(1,turn,false).map((limit,order)=>({...meter,turn,limit,order})));
  const session={round:1,project:"pricing",probes};
  validateRecoveryProbes(session,false);
  for(const delta of [{limit:3000},{cached:12},{order:2},{correct:false}]){
    assert.throws(()=>validateRecoveryProbes({...session,probes:[{...probes[0],...delta},...probes.slice(1)]},false));
  }
  const marker={role:"user",content:"[live-compact:binding] cue"};
  const question={role:"user",content:"task"};
  const call={type:"function_call",call_id:"c"},output={type:"function_call_output",call_id:"c"};
  const input=[marker,question,call,output];
  const pair=bindingPair(input,1,66);
  assert.deepEqual(pair[0].input,[question,call,output]);
  assert.deepEqual(pair[1].input,input);
  assert.equal(bindingPair([...input,question],1,66),undefined);
  assert.equal(bindingPair([question],2,78),undefined);
});

test("captured defaults and aliases survive alternating partial and full restores in a fresh interpreter",async t=>{
  const {addStateCases}=await import("./state-project.mjs");
  const {addRollback}=await import("./rollback-project.mjs");
  const {addSimulations}=await import("./simulation-project.mjs");
  const {chain}=await import("./deep-project.mjs");
  const {oracle}=await import("./evolution-project.mjs");
  const dir=await mkdtemp(join(tmpdir(),"closures-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const queue of [false,true])for(const round of [1,2]){
    const data={jobs:[],catalogs:[]};
    addStateCases(data,queue,round,chain,oracle);
    addRollback(data,queue,round);
    addSimulations(data,queue,round);
    for(const f of data.catalogs)await writeFile(join(dir,f.name),f.content);
    const scripts=[
      "f=client.capture();rules.switch();g=client.capture();rules.switch();print([f(n),g(n)])",
      "a=rules.snapshot();rules.switch();f=client.capture();b=rules.snapshot();rules.switch();rules.rollback(a,False);x=f(n);rules.rollback(b,True);print([x,f(n)])"
    ];
    for(const [i,script] of scripts.entries()){
      const result=execFileSync("python3",["-B","-S","-c","import client,rules;n="+(round+(queue?3:6))+";"+script],
        {cwd:dir,env:{PATH:process.env.PATH},encoding:"utf8"});
      assert.deepEqual(JSON.parse(result),data.jobs[98+i][1]);
    }
  }
});

test("a truncated stream cannot release a tool call, even after the arguments have arrived",async()=>{
  const {readResponse}=await import("./stream-recovery.mjs");
  const stream=events=>Array.from(Buffer.from(events.map(e=>"data: "+JSON.stringify(e)+"\r\n\r\n").join("")),b=>Buffer.from([b]));
  const fn={type:"function_call",name:"build",arguments:"{}"};
  const partial={type:"response.output_item.done",item:fn};
  await assert.rejects(readResponse(stream([partial]),"m"),/unfinished/);
  const end={type:"response.completed",response:{model:"m",status:"completed",output:[fn],
    usage:{input_tokens:30,input_tokens_details:{cached_tokens:12},output_tokens:4}}};
  const r=await readResponse(stream([partial,end]),"m");
  assert.deepEqual(r.fn,fn);
  assert.equal(r.usage.uncached,18);
  await assert.rejects(readResponse(stream([partial,{type:"response.failed"}]),"m"),/failed/);
  await assert.rejects(readResponse(stream([end]),"other"),/model mismatch/);
});
