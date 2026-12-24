import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {migrationProject,migrationTasks,oracle} from "./evolution-project.mjs";
import {audits} from "./long-project.mjs";
import {diagnostics,verifiedSource} from "./deep-corpus.mjs";

export const inputs=["heapq.py","bridge-a.log","calendar.py","bridge-b.log","fractions.py","bridge-c.log"];
export const chainTurns=[63,68,77,83,87,89,92,93,96,98,99,100];
export function chain(queue,v,n,p,s,e){
  const values=oracle(queue,v,n,p,s,e);
  const replay=oracle(queue,v,n,p,values[3],0)[5];
  return [values[5],replay,values[5]+replay];
}

export async function deepTasks(project,round){
  const data=migrationTasks(project,round),{jobs}=data;
  const queue=project.modules.includes("route.ts");
  const salt=round+(queue?4:0);
  const files=await Promise.all(inputs.map(async(name,i)=>{
    if(i%2){
      const which=(i-1)/2;
      const report=diagnostics(salt+which,which);
      const label=["TypeScript 中恰好名为 staleLedger 的未定义标识符","C++ 中恰好名为 absentQueue 的未声明标识符","Python 中恰好名为 restoreState 的函数"][which];
      const query="在混合诊断中定位"+label+"的错误。忽略近似名称。value 返回 [诊断类别字符串,源文件行号,列号]，类别为 TS 错误码、error 或 Python 异常类名。";
      return {...report,name,query};
    }
    const content=await verifiedSource(name);
    const [marker,query,answer]=i===0?["def heappushpop(","根据 heappushpop 的 Python 实现，在堆 [2,4,8] 中推入 5。value 返回 [弹出值,操作后的堆数组]。",[2,[4,5,8]]]:
      i===2?["def leapdays(","按 leapdays 的实现，value 依次给出 leapdays(1899,1905) 和 leapdays(1999,2005) 的结果数组。",[1,2]]:
      ["def _round_to_exponent(","根据 _round_to_exponent 实现，value 依次给出对 (-1,2,0,False) 和 (-1,2,0,True) 两组调用的返回值。用嵌套 JSON 数组，保留布尔类型。",[[true,0],[false,0]]];
    return {name,content,marker,query,answer};
  }));
  files.forEach((x,i)=>{jobs[audits[i]]=["工程诊断。只读，实际读取 "+x.name+"。"+x.query,x.answer];});
  for(const [turn,index] of [[57,0],[64,1],[70,2],[75,3],[84,0],[85,4],[91,5],[97,1]]){
    const f=files[index];
    jobs[turn]=["仅凭历史的 "+f.name+" 回答。"+f.query,f.answer];
  }
  jobs[58]=["依据之前 heapq.py 中 heappushpop，向 [2,4,8] 推入 1，返回 [弹出值,操作后的堆数组]。",[1,[2,4,8]]];
  jobs[65]=["仅凭更早的 calendar.py，leapdays(2000,2004) 返回多少？",1];
  jobs[86]=["按 fractions.py 的 _round_to_exponent，输入 (7,2,0,False) 时返回什么？用 JSON 数组。",[false,4]];
  jobs[60][0]=jobs[60][0].replace("六层入口","八模块入口").replace("entry.ts。","entry.ts、replay.ts、pipeline.ts。")+
    " 另两个模块也必须实际写入。replay(n,p,s,e) 先调用 next(s,e)，将返回值作为 entry 的第三个参数，第四个参数改为激活事件 0。pipeline(n,p,s,e) 为同参 entry 与 replay 的返回值之和，两次调用互不修改原输入。";
  jobs[80][0]+=" replay、pipeline 仍沿用上一版源码，必须在新版依赖下通过组合验收。";
  const single=(t,v,k,n,p,s,e)=>{
    const name=["entry","replay","pipeline"][k];
    jobs[t]=["按第"+v+"版，"+name+"("+[n,p,s,e].join(",")+") 的返回值是多少？",chain(queue,v,n,p,s,e)[k]];
  };
  single(63,4,2,2,true,2,0);single(68,4,1,3,false,1,1);single(77,4,2,4,true,1,2);
  single(83,5,2,2,true,2,0);single(98,5,1,3,true,0,1);single(99,5,2,4,false,2,2);
  for(const [t,n,p,s,e] of [[87,2,true,2,0],[89,3,false,0,0],[96,4,true,1,1]]){
    jobs[t]=["对比第四版、第五版，按版本顺序返回 pipeline("+[n,p,s,e].join(",")+") 的结果数组。",[4,5].map(v=>chain(queue,v,n,p,s,e)[2])];
  }
  for(const [t,v]of [[92,5],[93,4]]){
    let s=0;
    const answer=[1,0,2,0].map(e=>{
      const value=chain(queue,v,2,true,s,e)[2];
      s=oracle(queue,v,2,true,s,e)[3];return value;
    });
    jobs[t]=["按第"+v+"版，初始状态 s=0，依次处理事件 [1,0,2,0]。每步先记录 pipeline(2,true,s,e) 的返回值，再用 next(s,e) 更新 s。value 给出四步记录的数组。",answer];
  }
  jobs[100]=["最后一问。value 依次给出最初 batchCode、首次构建错误类别、第五版依赖版本号、第五版 pipeline(2,true,0,0) 的返回值，组成数组。",[jobs[4][1],"SyntaxError","2.0.0",chain(queue,5,2,true,0,0)[2]]];
  return {...data,logs:files,catalogs:data.logs.filter(a=>a.name.endsWith(".ts"))};
}

export function deepProject(project){
  const app=migrationProject(project);
  const extra=["replay.ts","pipeline.ts"];
  const methods=["entry(n,p,next(s,e),0)","entry(n,p,s,e)+replay(n,p,s,e)"];
  return {...app,deep:true,reportNames:inputs,modules:[...app.modules.slice(0,-1),...extra,"package.json"],
    dryExpressions:app.dryExpressions.map((q,i)=>i===3?[...q,...methods]:q),
    language:app.language+" replay 与 pipeline 也接收 n,p,s,e，按声明直接嵌套调用其他模块。",
    formula(file,expr,stage){
      const index=extra.indexOf(file);
      if(index<0)return app.formula(file,expr,stage);
      if(stage!==3||typeof expr!=="string"||expr.length>150||/[^a-zA-Z0-9+,() \t-]|\+\+|--/.test(expr))return;
      let rest=expr.replace(/[ \t]/g,"");
      for(const part of ["entry(n,p,next(s,e),0)","entry(n,p,s,e)","replay(n,p,s,e)"])rest=rest.replaceAll(part,"0");
      if(!/^[0-9+()\-]+$/.test(rest))return;
      return ["entry",index?"replay":"next"].map(k=>'import { '+k+' } from "./'+k+'";\n').join("")+
        "export function "+file.slice(0,-3)+"(n: number, p: boolean, s: number, e: number): number { return "+expr.trim()+"; }\n";
    },
    async createProject(dir){
      await app.createProject(dir);
      for(const f of extra)await writeFile(join(dir,f),"// migration stub\nexport {};\n");
    },
    async verifyProject(dir,stage){
      if(!await app.verifyProject(dir,stage))return false;
      if(stage<3)return true;
      try{
        const script='const replay=require("./dist/replay.js").replay,pipeline=require("./dist/pipeline.js").pipeline;const output=[];for(const p of [false,true])for(let n=0;n<=120;n++)for(let s=0;s<3;s++)for(let e=0;e<3;e++)output.push([replay(n,p,s,e),pipeline(n,p,s,e)]);console.log(JSON.stringify(output))';
        const values=JSON.parse(execFileSync(process.execPath,["--permission","--allow-fs-read=.","-e",script],{cwd:dir,env:{},timeout:6000,encoding:"utf8"}));
        const truth=[];
        for(const p of [false,true])for(let n=0;n<=120;n++)for(let s=0;s<3;s++)for(let e=0;e<3;e++)
          truth.push(chain(project.modules.includes("route.ts"),stage+1,n,p,s,e).slice(1));
        assert.deepEqual(values,truth);return true;
      }catch{return false;}
    }
  };
}

// Separate held-out inputs for the paired replay. They do not change the
// specification or patch the state machine executed in the main comparison.
export function boundaryQueries(jobs,queue,round){
  const n=round===1?5:0,p=round===2;
  jobs[83]=["按第5版，pipeline("+[n,p,2,2].join(",")+") 的返回值是多少？",chain(queue,5,n,p,2,2)[2]];
  jobs[87]=["对比第四、第五版，按版本顺序返回 pipeline("+[n,p,0,1].join(",")+") 的结果数组。",[4,5].map(v=>chain(queue,v,n,p,0,1)[2])];
}
