/** Work reminders are derived only from a real user request and completed,
 * paired tool calls in that turn. They never authorize actions or run tools. */
type Message = {
  role:string;
  id?:string;
  source?:{kind?:string; questionId?:string; phase?:string};
  content:readonly {type:string; text?:string; name?:string; id?:string; arguments?:string}[];
  toolCallId?:string;
  isError?:boolean;
};
const edits = /^(?:write|edit|apply_patch|multi_edit|write_file|replace_file)$/i;
const checks = /^(?:build|run_tests|test|typecheck)$/i;
const shell = /^(?:bash|exec_command|shell|run_command)$/i;

function buildCall(name:string,args?:string) {
  if(checks.test(name))return true;
  if(!shell.test(name)||!args)return false;
  try {
    const data=JSON.parse(args);
    const cmd=String(data.command??data.cmd??"").trim();
    return /^(?:npm (?:run )?(?:test|build)|pnpm (?:run )?(?:test|build)|yarn (?:test|build)|cargo (?:test|build)|go (?:test|build)|make|pytest|tsc|node (?:\.\/)?(?:build|test)\.[cm]?js)(?:\s|$)/.test(cmd);
  }catch{return false;}
}

function editAndCheck(request?:Message){
  if(!request?.id||request.role!=="user"||request.source?.kind!=="user")return;
  const raw=request.content.filter(b=>b.type==="text").map(b=>b.text).join("\n");
  // A compatibility constraint does not cancel an explicit build after edits.
  const task=/写入后.{0,12}(?:build|构建|编译)/i.test(raw)
    ? raw.replace(/(?:不要改旧接口|不修改原输入)(?=[，。])/g,"") : raw;
  if(!task || task.length>4096 || /只读|不(?:修改|改动|写入|需要|要|得|用)|无需|禁止|仅(?:分析|说明|解释)|只(?:讲|分析|解释)|如何|怎么|假设|如果|\b(?:without|don't|do not|never|read.only|how to|explain|if)\b/i.test(task))return;
  if(!/修改|修复|实现|重构|改动|更新|\b(?:edit|modify|fix|implement|refactor|update)\b/i.test(task) ||
     !/构建|编译|运行测试|跑测试|\b(?:build|compile|run (?:the )?tests?)\b/i.test(task))return;
  return {id:request.id,task};
}

export function workProgress(history:readonly Message[],pending?:Message) {
  const index=history.findLastIndex(m=>m.role==="user" && m.source?.kind==="user");
  const request=editAndCheck(pending??history[index]);
  if(!request)return;
  if(pending && history.some(m=>m.id===request.id||m.source?.questionId===request.id))return;
  const calls=new Map<string,"write"|"build"|"other">();
  const notices=new Set<string>();
  // The start notice precedes the user message on the committed surface.
  if(!pending&&history.slice(Math.max(0,index-4),index).some(m=>
      m.source?.kind==="live-compact-work"&&m.source.questionId===request.id&&m.source.phase==="start"))
    notices.add("start");
  let written=false,verified=false,built=false,failed=false,invalid=false;
  const suffix=pending?[]:history.slice(index+1);
  if(suffix.length>128)return;
  for(const m of suffix){
    if(m.source?.kind==="live-compact-work" && m.source.questionId===request.id){
      if(m.source.phase)notices.add(m.source.phase);
      continue;
    }
    if(m.role==="assistant"){
      const blocks=m.content.filter(b=>b.type==="tool-call");
      if(!blocks.length||m.isError)return;
      for(const b of blocks){
        if(!b.id||!b.name||calls.has(b.id))return;
        calls.set(b.id,edits.test(b.name)?"write":buildCall(b.name,b.arguments)?"build":"other");
      }
    }else if(m.role==="tool"){
      if(!m.toolCallId||!calls.has(m.toolCallId))return;
      const action=calls.get(m.toolCallId);
      calls.delete(m.toolCallId);
      const text=m.content.map(b=>b.text??"").join("\n").slice(-4096);
      const error=m.isError||/\[exit code:\s*[1-9]|Process exited with code [1-9]|\bFAIL(?:ED)?\b|\b[1-9]\d* failed\b|构建失败/i.test(text);
      invalid = (action==="write" || action==="build") && error &&
        /invalid (?:tool )?(?:arguments?|parameters?|input)|参数(?:错误|无效)|validation error|expected (?:string|number)|required (?:field|parameter)/i.test(text);
      if(invalid)continue;
      if(action==="write"&&!error){written=true;verified=false;failed=false;}
      if(action==="build"){
        built=true;failed=!!error;
        verified=written&&!error&&/\b(?:PASS|passed|success(?:ful(?:ly)?)?)\b|exit(?:ed with)? code:? 0|通过/i.test(text);
      }
    }else return;
  }
  if(calls.size||verified&&!invalid)return;
  const phase=pending?"start":invalid?"arguments":failed?"failed":written?"verify":built?"unchanged":"inspect";
  // The user already supplied the order. Keep only the post-write check
  // and genuine failure reminders, including on a resumed turn.
  if((phase==="start"||phase==="inspect")&&
      /(?:最后(?:一次)?(?:写入|修改)后.{0,12}(?:build|构建|编译)|(?:build|test) after (?:the )?(?:last|final) (?:write|edit))/i.test(request.task))return;
  if(notices.has(phase)||notices.size>=4||phase==="inspect"&&notices.has("start"))return;
  const text={
    arguments:"上一个工具调用未通过参数校验。核对工具声明和必填字段，仅在原授权范围内修正后再调用。未确认写入和后续构建成功前请勿宣称完成。",
    start:"本轮要求实际修改和验证。工具调用与最终答复分开，按授权范围先检查源码，再修改，最后用最新构建结果验收。",
    inspect:"本轮尚未看到成功的文件修改。若需改动，请先用可用工具落实，再验证。",
    unchanged:"已有检查记录，但尚未看到成功写入。请核对所需变更，已有结果不能证明后续改动通过。",
    verify:"本轮已有写入，尚未确认最后一次修改后的构建或测试通过。请按用户要求验证后交付。",
    failed:"本轮最近一次检查失败。请检查诊断，在用户授权范围内修复并重新验证。",
  }[phase];
  return {questionId:request.id,phase,text:"[live-compact:work] "+text+" 无法执行时如实说明，不要宣称已完成。"};
}

/** A single empty completion with explicit all-zero usage is different
 * from cancellation, normal silence, an incomplete tool or a tool failure. */
export function emptyCompletion(data:{interrupted?:boolean;message?:Message;usage?:{
  inputTokens?:number;outputTokens?:number;cacheReadTokens?:number;cacheWriteTokens?:number;reasoningTokens?:number
}}){
  const m=data.message,u=data.usage;
  return !!(u&&u.inputTokens===0&&u.outputTokens===0&&
    [u.cacheReadTokens,u.cacheWriteTokens,u.reasoningTokens].every(x=>x===undefined||x===0)&&
    !data.interrupted&&m?.role==="assistant"&&m.source?.kind==="model"&&!m.isError&&m.id&&
    m.content.every(c=>c.type==="text"&&!c.text?.trim()));
}
export function resumeWork(history:readonly Message[],id:string){
  if(!id||history.at(-1)?.id!==id)return;
  return confirmedWork(history.slice(0,-1));
}

// The host owns the hard quota. A separately authorized verification slot
// can only finish an outstanding check, never grant another edit.
export function verificationReserve(history:readonly Message[],quota:number){
  if(!Number.isSafeInteger(quota)||quota<1)return;
  const state=confirmedWork(history);
  if(!state||state.completed!==quota||state.checksSinceWrite)return;
  return {questionId:state.questionId,text:"[live-compact:verify] 常规操作额度已用完，最后写入尚未验证。仅余一次构建验证机会。可直接如实报告未完成，勿重复写入。"};
}

function confirmedWork(history:readonly Message[]){
  const end=history.length;
  const start=history.findLastIndex(m=>m.role==="user"&&m.source?.kind==="user");
  if(start<0||end-start>128)return;
  const request=history[start]!;
  // Reuse the same positive user-intent checks as ordinary work reminders.
  if(!editAndCheck(request))return;
  const pending=new Map<string,string>();
  let writes=0,checksSinceWrite=0,passed=false;
  const completed=new Set<string>();
  for(const m of history.slice(start+1,end)){
    if(m.source?.kind==="live-compact-work"&&m.source.questionId===request.id){
      if(m.source.phase==="reserve")return;
      continue;
    }
    if(m.isError)return;
    if(m.role==="assistant"){
      const tools=m.content.filter(b=>b.type==="tool-call");
      if(!tools.length||pending.size)return;
      for(const b of tools){
        if(!b.id||!b.name||pending.has(b.id)||completed.has(b.id))return;
        const action=edits.test(b.name)?"write":buildCall(b.name,b.arguments)?"check":
          /^(read|read_file|glob|grep|list_files)$/.test(b.name)?"read":undefined;
        if(!action)return;
        pending.set(b.id,action);
      }
    }else if(m.role==="tool"&&m.toolCallId&&pending.has(m.toolCallId)){
      const type=pending.get(m.toolCallId);
      completed.add(m.toolCallId);
      pending.delete(m.toolCallId);
      const result=m.content.map(c=>c.text??"").join("\n").slice(-4096);
      if(type==="write"){
        if(/\b(?:error|failed|failure|invalid)\b|失败/i.test(result))return;
        writes++;checksSinceWrite=0;passed=false;
      }
      if(type==="check"){
        checksSinceWrite++;
        passed=/\b(?:BUILD PASS|tests passed|build succeeded)\b|构建通过/i.test(result)&&
          !/\b(?:fail|failed|error)\b|失败/i.test(result);
      }
    }else return;
  }
  if(!writes||pending.size)return;
  const status=passed?"最后写入后已有通过记录，无需重复构建。":checksSinceWrite?
    "最后写入后的验证尚未确认成功，请核对最新诊断。":"最后写入后尚无验证，先核对剩余文件，再按要求验证。";
  return {questionId:request.id,writes,passed,checksSinceWrite,completed:completed.size,text:"[live-compact:resume] 上次请求空答。本轮已有 "+writes+
    " 次成功写入。仅继续原任务，先核对现状，勿重放已完成的操作。"+status+"不确定时说明阻塞，不扩大授权。"};
}
