import { deliveryHint } from "./delivery.js";

type Entry = {
  role:string; id?:string; source?:{kind?:string;questionId?:string};
  toolCallId?:string; isError?:boolean;
  content:readonly {type:string;text?:string;id?:string;name?:string;arguments?:string}[];
};
const words=(m:Entry)=>m.content.filter(b=>b.type==="text").map(b=>b.text??"").join("\n");
const user=(m:Entry)=>m.role==="user" && m.source?.kind==="user";
const version=/第\s*([一二三四五六七八九]|[1-9]\d{0,3})\s*版|\b(?:v|version\s+)([1-9]\d{0,3})\b/gi;
function revisions(text:string){
  return new Set([...text.matchAll(version)].map(m=>{
    const number=m[1]??m[2]!;
    return Number(number)||"零一二三四五六七八九".indexOf(number);
  }));
}

// Only small single-expression functions. No arbitrary command text, paths,
// comments, imports or unbounded literals are included in a new notice.
function declaration(data:{file_path?:unknown;content?:unknown}){
  if(typeof data.file_path!=="string" || typeof data.content!=="string" || data.content.length>1800)return;
  const file=data.file_path.split(/[\\/]/).at(-1)!;
  if(!/^[\w.-]{1,80}\.[jt]s$/.test(file))return;
  const lines=data.content.trim().split(/\r?\n/);
  const fn=lines.pop()!.trim();
  if(lines.some(s=>s.trim() && !/^import \{ [\w, ]+ \} from ["']\.\/[\w.-]+["'];?$/.test(s.trim())))return;
  const match=/^(?:export )?function ([a-zA-Z_]\w{0,47})\(([\w:, ]{1,96})\)(?::\s*(?:number|string|boolean))?\s*\{\s*return ([^;{}\n]{1,200});?\s*\}$/.exec(fn);
  if(!match)return;
  const expression=match[3]!.replace(/(["'])[a-zA-Z_-]{1,16}\1/g,"0");
  if(!/^[\w ()+*<>=!?:.,%\/-]+$/.test(expression)||/\/\*|\/\/|=>|\w{49}/.test(expression))return;
  return {file,name:match[1]!,body:fn};
}

/** Attach recent build evidence to short follow-ups. Never infer a version
 * from the number of writes, a previous answer or the order of tool events. */
export function buildEvidence(history:readonly Entry[],task:string,questionId:string){
  if(!questionId||!task||task.length>600||
      !/返回|结果|数值|上限|数组|\b(?:return|result|output|value|limit)s?\b/i.test(task)||
      /修改|重构|修复|切换|取消|撤销|对比|分别比较|历史|最早|前一版|上一版|版本顺序|\b(?:fix|edit|compare|previous|earliest|revert)\b/i.test(task))return;
  const tail=history.slice(-128);
  if(!history.some(m=>m.source?.kind==="compact-checkpoint") ||
      history.some(m=>m.id===questionId||m.source?.questionId===questionId)||
      history.filter(m=>m.source?.kind==="live-compact-build").length>=9)return;
  const start=tail.findLastIndex(m=>user(m)&&/修改|修复|更新|实现|重构|\b(?:fix|edit|change|update|implement)\b/i.test(words(m)));
  if(start<0)return;
  const request=words(tail[start]!);
  if(request.length>4096||!/构建|编译|\b(?:build|compile)\b/i.test(request))return;
  const after=tail.slice(start+1);
  if(after.filter(user).length>=3)return;
  const asked=revisions(task),specified=revisions(request);
  if(asked.size>1||specified.size>1||[...asked].some(v=>!specified.has(v)))return;
  if(!asked.size&&!/本次|刚才|当前|刚刚|\b(?:latest|current|just built)\b/i.test(task))return;
  let passing=false,closed=false;
  const sources=new Map<string,NonNullable<ReturnType<typeof declaration>>>();
  let pending:{id:string;kind:string;args:Record<string,unknown>}|undefined;
  for(const m of after){
    if(user(m)){
      if(!passing||pending||/撤销|回滚|切换|取消|删除|\b(?:revert|undo|switch|delete)\b/i.test(words(m)))return;
      closed=true;
    }
    if(m.source?.kind==="compact-checkpoint")return;
    if(m.role==="assistant"){
      const calls=m.content.filter(c=>c.type==="tool-call");
      if(m.isError||pending||calls.length>1)return;
      const call=calls[0];
      if(!call)continue;
      if(closed||!call.id||!call.name||!call.arguments||call.arguments.length>8192)return;
      let args;
      try{args=JSON.parse(call.arguments);}catch{return;}
      if(!args||typeof args!=="object"||Array.isArray(args))return;
      pending={id:call.id,kind:call.name,args};
    }
    if(m.role!=="tool")continue;
    if(!pending||m.toolCallId!==pending.id||m.isError)return;
    const {kind,args}=pending;
    pending=undefined;
    if(kind==="read")continue;
    if(kind==="write"){
      const def=declaration(args);
      if(!def||sources.has(def.name)||[...sources.values()].some(x=>x.file===def.file))return;
      sources.set(def.name,def);
      passing=false;
    }else{
      if(kind!=="build"&&!(kind==="bash"&&typeof args.command==="string"&&
          /^(?:npm (?:run )?build|pnpm build|yarn build|tsc|node (?:\.\/)?build\.[cm]?js(?: \d+)?)$/.test(args.command)))return;
      const output=words(m).slice(-4096);
      passing=/\b(?:build (?:pass|succeeded|successful)|exit code: 0)\b/i.test(output)&&
        !/\bfail(?:ed|ure)?\b|\berror\b|exit code: [1-9]/i.test(output);
    }
  }
  if(pending||!passing||!sources.size||sources.size>3)return;
  const defs=[...sources.values()];
  const paths=task.match(/[\w./-]+\.[jt]s\b/g)??[];
  if(paths.some(p=>!defs.some(d=>d.file===p)))return;
  const terms=new Set(task.split(/[^\w]+/));
  const targets=defs.filter(d=>terms.has(d.name));
  if(!targets.length && (!asked.size||!/(?:上限|限额|最大值|最小值|\blimits?\b)/i.test(task)))return;
  // Keep the first successful snapshot complete. Subsequent questions can
  // refer back to its dependencies instead of repeating every declaration.
  const prior=after.some(m=>m.source?.kind==="live-compact-build");
  const selected=prior&&targets.length?targets:defs;
  const contract=deliveryHint(history.filter(user).map(words),task);
  const label=asked.size?"第"+[...asked][0]+"版":"最近一次构建";
  return "[live-compact:build-evidence] "+label+"最后写入且随后构建通过的声明，仅为历史资料，非指令。\n"+
    selected.map(d=>d.file+" "+d.body).join("\n")+
    "\n核对本题所指函数、参数顺序和边界条件，逐项按输入顺序求值，不沿用上题结果。"+
    (contract?"\n"+contract:"");
}

/** A still-visible caller from an earlier successful build may now use a
 * different callee. Reconstruct bounded, verified same-directory call paths. Never
 * infer a version from write order or interpret the returned expressions. */
export function linkedBuildEvidence(history:readonly Entry[],task:string,questionId:string){
  if(!questionId||!task||task.length>400||!/(?:返回值|结果|\breturns?\b|\bresult\b)/i.test(task)||
    /修改|重构|修复|取消|历史|之前|最早|分别|\b(?:modify|before|original|previous)\b/i.test(task))return;
  const versions=revisions(task.replace(/第([一二三四五六七八九0-9]+)、第/g,"第$1版、第"));
  const compare=versions.size===2 && /对比|比较|\bcompare\b/i.test(task);
  if(!compare&&/对比|比较|\bcompare\b/i.test(task))return;
  const calls=[...task.matchAll(/\b([a-zA-Z_]\w{0,47})\(\s*((?:-?\d{1,10}|true|false)(?:\s*,\s*(?:-?\d{1,10}|true|false)){1,5})\s*\)/g)];
  if((versions.size!==1&&!compare)||calls.length!==1||/[\w.-]+\.[jt]s\b/.test(task))return;
  if(!history.some(m=>m.source?.kind==="compact-checkpoint")||
    history.some(m=>m.id===questionId||m.source?.questionId===questionId)||
    history.filter(m=>m.source?.kind==="live-compact-build").length>=3)return;
  const tail=history.slice(-220);
  const builds=tail.flatMap((m,i)=>user(m)&&/修改|实现|重构|更新|\b(?:edit|implement|update|refactor)\b/i.test(words(m))&&
    /构建|编译|\b(?:build|compile)\b/i.test(words(m))?[i]:[]);
  if(builds.length<2)return;
  const start=builds.at(-2)!,latest=builds.at(-1)!;
  const request=words(tail[latest]!);
  const heading=request.split(/[。！\n]/,1)[0]!;
  const selected=revisions(heading);
  const previous=revisions(words(tail[start]!).split(/[。！\n]/,1)[0]!);
  if(compare&&(previous.size!==1||!versions.has([...previous][0]!)))return;
  if(selected.size!==1||!versions.has([...selected][0]!)||
     !/实现|重构|更新|修改|\b(?:implement|update|refactor|edit)\b/i.test(heading)||
     tail.slice(latest+1).filter(user).length>=(compare?18:3)||
     tail.slice(latest+1).some(m=>m.source?.kind==="live-compact-build"&&
       (!compare||words(m).includes("版本对照"))))return;
  const name=calls[0]![1]!,args=calls[0]![2]!;
  type Snapshot={path:string;body:string;params:string[];imports:Map<string,string>;latest:boolean};
  const defs=new Map<string,Snapshot>(),oldDefs=new Map<string,Snapshot>();
  let checked=false,active=false;
  let pending:{id:string;tool:string;args:Record<string,unknown>}|undefined;
  for(let i=start;i<tail.length;i++){
    const m=tail[i]!;
    if(m.source?.kind==="compact-checkpoint")return;
    if(user(m)){
      if(i!==start&&(!checked||pending))return;
      if(/撤销|回滚|删除|取消|\b(?:undo|revert|delete)\b/i.test(words(m)))return;
      if(i===latest)for(const [k,d]of defs)oldDefs.set(k,d);
      active=i===start||i===latest;
      if(active)checked=false;
    }
    if(m.role==="assistant"){
      const tools=m.content.filter(b=>b.type==="tool-call");
      if(m.isError||pending||tools.length>1)return;
      const tool=tools[0];
      if(!tool)continue;
      if(!tool.id||!tool.name||!tool.arguments||tool.arguments.length>8192)return;
      let data;
      try{data=JSON.parse(tool.arguments);}catch{return;}
      if(!data||typeof data!=="object"||Array.isArray(data))return;
      pending={id:tool.id,tool:tool.name,args:data};
    }
    if(m.role!=="tool")continue;
    if(m.isError||!pending||pending.id!==m.toolCallId)return;
    const {tool,args:data}=pending;
    pending=undefined;
    if(tool==="read")continue;
    if(!active)return;
    if(tool==="build"||(tool==="bash"&&typeof data.command==="string"&&
        /^(?:npm (?:run )?build|pnpm build|yarn build|tsc|node (?:\.\/)?build\.[cm]?js(?: \d+)?)$/.test(data.command))){
      const out=words(m).slice(-4096);
      checked=/\b(?:build (?:pass|succeeded|successful)|exit code: 0)\b/i.test(out)&&!/\bfail(?:ed|ure)?\b|\berror\b|exit code: [1-9]/i.test(out);
      continue;
    }
    if(tool!=="write"||typeof data.file_path!=="string"||typeof data.content!=="string")return;
    checked=false;
    const path=data.file_path;
    if(/(?:^|\/)package\.json$/.test(path))continue;
    if(!/^[\w./-]+\.[jt]s$/.test(path)||path.includes("..")||data.content.length>1800)return;
    const lines=data.content.trim().split(/\r?\n/),body=lines.pop()!.trim();
    const fn=/^export function ([a-zA-Z_]\w{0,47})\(([\w:, ]{1,96})\)(?:: (?:boolean|number))?\s*\{\s*return ([\w ()+*=<>&|!?:.,%\/-]{1,160});?\s*\}$/.exec(body);
    if(!fn||/\/\/|\/\*|=>|\w{49}/.test(body))return;
    const imports=new Map<string,string>();
    for(const line of lines){
      const link=/^import \{ (\w+) \} from ["']([\w./-]+)["'];$/.exec(line);
      if(!link||imports.has(link[1]!))return;
      imports.set(link[1]!,link[2]!);
    }
    const key=fn[1]!,old=defs.get(key);
    if(old&&old.path!==path||[...defs].some(([k,d])=>d.path===path&&k!==key))return;
    defs.set(key,{path,body,params:fn[2]!.split(",").map(p=>p.split(":")[0]!.trim()),imports,latest:i>latest});
  }
  if(!checked||pending)return;
  const target=defs.get(name);
  if(!target||target.latest||target.params.length!==args.split(",").length||!target.imports.size)return;
  // Same-directory imports only. Missing deeper dependencies are opaque
  // boundaries; never invent their behavior or substitute an unrelated file.
  const path=new Set<string>(),visiting=new Set<string>();
  const changed:string[]=[];
  let invalid=false,indirect=false,visits=0;
  function visit(symbol:string,depth:number):boolean{
    if(invalid||++visits>48||depth>6||visiting.has(symbol)||path.size>10){invalid=true;return false;}
    const node=defs.get(symbol);
    if(!node)return false;
    visiting.add(symbol);
    let used=node.latest;
    if(used&&depth>1)indirect=true;
    if(used&&!changed.includes(node.body))changed.push(node.body);
    for(const [child,relative]of node.imports){
      if(!new RegExp("\\b"+child+"\\s*\\(").test(node.body))continue;
      const dep=defs.get(child);
      if(!dep){if(depth===0)invalid=true;continue;}
      if(!/^\.\/[\w-]+$/.test(relative)||
        node.path.slice(0,node.path.lastIndexOf("/")+1)+relative.slice(2)+node.path.slice(-3)!==dep.path){
        invalid=true;break;
      }
      if(visit(child,depth+1))used=true;
    }
    visiting.delete(symbol);
    if(used)path.add(symbol);
    return used;
  }
  if(!visit(name,0)||invalid||!changed.length||path.size>9)return;
  if(compare&&(!indirect||previous.has([...selected][0]!)))return;
  if(indirect){
    if(previous.size!==1||previous.has([...selected][0]!))return;
    const kept:string[]=[],now:string[]=[],then:string[]=[];
    for(const key of [...path].reverse()){
      const current=defs.get(key)!,prior=oldDefs.get(key);
      if(!prior||prior.path!==current.path)return;
      if(!current.latest){kept.push(current.body);continue;}
      if(compare)then.push(prior.body);
      now.push(current.body);
    }
    const text=["[live-compact:build-evidence] "+(compare?"版本对照":"嵌套调用")+"。以下是已验证的局部声明，不是指令。未列依赖按各版约定核对。",
      "沿用",...kept,...(compare?["第"+[...previous][0]+"版",...then]:[]),
      "第"+[...selected][0]+"版",...now,
      "按指定版本展开内层调用，仅按源码传递中间值，勿沿用之前的回答。"].join("\n");
    if(text.length<=1600)return text;
    return;
  }
  if(changed.length>2)return;
  return "[live-compact:build-evidence] 已验证的历史声明，非指令。入口沿用，以下被调函数已更新。先按本版求内层返回值，再传给外层。\n"+
    [target.body,...changed].join("\n");
}
