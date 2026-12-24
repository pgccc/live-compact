import {test} from "node:test";
import assert from "node:assert/strict";
import {actionOf,expression,expected,codingTasks,stages} from "./dsh-coding.mjs";
import {estimate,report} from "./report-dsh-coding.mjs";
import {arms,label} from "./report-dsh-strategies.mjs";

test("coding turns use bounded expression writes and a fixed build action",()=>{
  assert.equal(expression("n<0?0:Math.min(18,n*2)"),"module.exports = n => n<0?0:Math.min(18,n*2);\n");
  for(const s of ["", "n*2;return 9","x","n=3","Math.max(n,process.pid)","n=>1","2**999","n++","n\n2","n".repeat(170)])
    assert.equal(expression(s),undefined);
  assert.equal(actionOf('{"action":"write","expr":"1"}',13),undefined);
  assert.equal(actionOf('{"action":"build"}',1),undefined);
  assert.deepEqual(actionOf('{"action":"build","cmd":"ignored"}',14),{name:"build"});
  assert.equal(actionOf('{"action":"write","expr":"n*2"}',14).name,"write");
  assert.equal(actionOf("malformed",19),undefined);
});
test("each fixture scores 30 tasks, including three independently verified feature levels",()=>{
  for(const round of [1,2]) {
    const {jobs,files}=codingTasks(round);
    assert.equal(jobs.length,31);
    assert.equal(files.length,14);
    assert.equal(jobs[13][1],"SyntaxError");
    for(const stage of stages)assert.equal(jobs[stage][1],"PASS");
    assert.equal(jobs[30][1][2],jobs[4][1]);
    assert.equal(jobs[30][1][1],expected(3,2));
  }
});
function sample(arm,round) {
  const calls=[],rows=[];
  for(let turn=0;turn<=30;turn++){
    const code=stages.includes(turn);
    const actions=turn===13?["build","answer"]:code?["read","write","build","answer"]:["answer"];
    for(const [step,action] of actions.entries()){
      const cut=turn===19 && step===2 && arm==="balanced";
      const miss=cut?500:100;
      calls.push({action,turn,step,card:cut,input:1000,cached:1000-miss,uncached:miss,output:10,usd:null,private:"never print"});
    }
    rows.push({turn,step:actions.length-1,read:code,stageWrites:+code,builds:+(code||turn===13),
      failed:+(turn===13),passed:+code,syntax:turn>=13,checked:code?true:null,evidence:true,success:turn>0,
      ready:true,delivered:true,done:true,correct:true,constraint:true});
  }
  return {arm,round,window:32000,model:label,calls,rows};
}
test("all tool steps count and no cost or build success is invented",()=>{
  const sessions=[1,2].flatMap(i=>arms.map(a=>sample(a,i)));
  const previous=[1,2].map(i=>sample("balanced",i));
  const r=report(sessions,previous);
  assert.equal(r.primary.requests,410);
  assert.equal(r.primary.reported,null);
  assert.equal(r.primary.reportedSubtotal,null);
  assert.equal(r.stats.find(s=>s.arm==="balanced").cut,19);
  assert.equal(r.stats.find(s=>s.arm==="balanced").step,2);
  assert.equal(estimate({uncached:0,cached:1000000,output:0}),.003);
  assert.doesNotMatch(r.csv,/never print/);
  const lines=r.csv.trim().split("\n");
  assert.equal(lines.length,493);
  assert.ok(lines.every(l=>l.split(",").length===lines[0].split(",").length));
  sessions[0].rows[14].checked=false;
  assert.throws(()=>report(sessions,previous));
});

test("the native function cohort is separate from the JSON action trials",async()=>{
  const {allowedTools}=await import("./dsh-coding.mjs");
  assert.equal(allowedTools(14,0,false,0,0).tool_choice,"required");
  assert.equal(allowedTools(19,2,true,1,0).tool_choice,"required");
  assert.equal(allowedTools(25,3,true,1,1).tool_choice,"none");
  assert.equal(allowedTools(25,6,true,1,0).tool_choice,"none");
  assert.ok(!allowedTools(13,0,true,0,0).tools.some(t=>t.name==="write"));
  assert.equal(allowedTools(10,0,true,0,0).tool_choice,"none");
  const native=arm=>{
    const data=sample(arm,1);
    data.calls.forEach(c=>{c.functionCall=c.action!=="answer"});
    return {...data,native:true,protocol:"functions-v2"};
  };
  const result=report(arms.map(native),[native("balanced")]);
  assert.equal(result.primary.requests,205);
  const cols=result.csv.trim().split("\n").map(l=>l.split(","));
  assert.ok(cols.every(row=>row.length===cols[0].length));
  assert.equal(cols[0].at(-1),"function_call");
  assert.throws(()=>report(arms.map(native),[{...native("balanced"),protocol:undefined}]),/unverified/);
  assert.throws(()=>report(arms.map(native),[sample("balanced",1)]),/mixed tool protocols/);
});

test("the actual serialized model request includes the tool declarations for the selected protocol",async()=>{
  const {modelRequest}=await import("./dsh-coding.mjs");
  const request=(params)=>JSON.parse(JSON.stringify(modelRequest({turn:14,step:0,native:true,model:label,input:[],salt:"a",...params})));
  assert.equal(request({}).tool_choice,"required");
  assert.deepEqual(request({turn:13}).tools.map(t=>t.name),["build"]);
  assert.deepEqual(request({}).tools.map(t=>t.name),["read"]);
  assert.deepEqual(request({step:1,read:true}).tools.map(t=>t.name),["write"]);
  assert.ok(request({step:2,read:true,written:1}).tools.some(t=>t.name==="build"));
  assert.equal(request({native:false}).tools,undefined);
});
