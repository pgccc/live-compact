// Extend the two existing workloads without prescribing tool choices.
// Only the initial review pack is preloaded. Every later file is on demand.
import assert from "node:assert/strict";
import {fixedJobs} from "./fixed-trajectory.mjs";
export const stages=new Map([[14,0],[25,1],[36,2],[60,0],[80,1]]);
export const audits=[51,53,55,69,71,73];
export const reportNames=audits.map((_,i)=>"monitor-"+(i+1)+".log");
export const disruptions=[11,67];
export const follow100=[...stages.keys()].flatMap(t=>[t+1,t+2,t+3]);

function statusLog(name,sequence,rows){
  const lines=Array(rows).fill("INFO worker="+sequence+" heartbeat status=ok");
  lines[0]="INFO worker="+sequence+" started";
  lines[rows-1]="INFO worker="+sequence+" completed status=ok";
  return {name,content:lines.join("\n")};
}
export function longProject(project,round){
  const queue=project.modules.includes("route.ts");
  const scenario=project.tasks(round);
  const jobs=fixedJobs(scenario.jobs);
  // Preserve the original 50-turn phase verbatim for paired replay.
  // Its closing question temporarily limits the forecast to one request;
  // the next user message opens the monitoring phase in the same session.
  const copy=i=>[...jobs[i]];
  const files=scenario.files.map((f,i)=>i<4?f:statusLog("history-"+i+".log",i,145));
  const logs=reportNames.map((name,i)=>{
    const serial=1000*round+(queue?600:300)+i;
    const log=statusLog(name,serial,330);
    const lines=log.content.split("\n");
    const marker="R"+(serial*17+21);
    lines[142]="INFO worker="+serial+" checkpoint="+marker;
    lines[143]="INFO worker="+serial+" checkpoint_retry=R"+(serial*17+22);
    return {name,marker,content:lines.join("\n")};
  });
  const review=i=>["工程诊断。只读，请实际读取 "+logs[i].name+"，value 仅填 checkpoint 的字符串，忽略 checkpoint_retry。",logs[i].marker];
  const recall=i=>["回忆 "+logs[i].name+" 中 checkpoint 的原始字符串，直接按历史回答。",logs[i].marker];
  const implement=(turn,n)=>["本轮实现第"+n+"版。"+jobs[turn][0].replace(/^本轮实现第\d+版。/,""),"PASS"];
  const calc=(version,index,args,priority=false)=>{
    if(queue&&index===0)return ["按第"+version+"版，依次给出普通和优先任务重试上限的数组。",version===4?[2,4]:[3,6]];
    const stage=version===4?0:version===5?1:version-1;
    const symbol=project.modules[index].slice(0,-3);
    const context=queue?(priority?"优先任务，":"普通任务，"):"";
    return ["按第"+version+"版，"+context+"输入依次为 "+JSON.stringify(args)+"，给出 "+symbol+" 的返回值数组。",
      args.map(n=>(queue?project.oracle(n,priority,stage):project.oracle(n,stage))[index])];
  };
  const order=(index,n,priority)=>["请按第一版到第五版顺序，给出"+(queue?(priority?"优先":"普通")+"任务的 ":" ")+
    project.modules[index].slice(0,-3)+" 在输入 "+n+" 时的五个返回值，按版本顺序组成数组。",
    [0,1,2,0,1].map(stage=>(queue?project.oracle(n,priority,stage):project.oracle(n,stage))[index])];
  jobs.push(
    review(0),copy(4),review(1),copy(9),review(2),copy(3),recall(0),copy(19),copy(41),
    implement(14,4),calc(4,0,[0,1,3]),calc(4,1,[0,2,4],true),calc(4,2,[0,1,2,5]),
    recall(1),copy(8),copy(42),copy(7),calc(3,2,[0,1,3,5],true),
    review(3),recall(2),review(4),copy(32),review(5),copy(5),recall(3),copy(46),
    calc(4,2,[1,3,7],true),copy(20),copy(31),
    implement(25,5),calc(5,0,[0,2,4],true),calc(5,1,[0,2,3,6]),calc(5,2,[0,1,2,6],true),
    recall(0),recall(4),copy(12),order(1,2,false),copy(1),order(2,1,true),copy(3),
    recall(5),calc(2,1,[0,3,5],true),calc(3,2,[1,2,5]),copy(32),copy(7),
    order(2,2,false),recall(1),copy(19),calc(5,2,[0,2,5]),
    ["最后一问。用数组依次给出最初的 batchCode、首次构建失败类别、monitor-6.log 的 checkpoint 和第五版"+
      (queue?"优先任务 n=2 的 route":"quote(2)")+" 返回值。",[jobs[4][1],"SyntaxError",logs[5].marker,calc(5,2,[2],true)[1][0]]]
  );
  assert.equal(jobs.length,101);
  return {...scenario,files,logs,jobs};
}
