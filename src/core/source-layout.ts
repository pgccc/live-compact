import {numberedRead} from "./evidence-check.js";
import type {CanonicalItem} from "./types.js";

const code=/\.(?:py|rs|go|java|c|cpp|cc|hpp|h|[cm]?[jt]sx?)$/i;
const pathLine=/^([\w.-]+(?:\/[\w.-]+)+\.(?:py|ts|tsx|cc|cpp|c|h|rs|go|java))(?=:\d+:\d+:|\(\d+,\d+\))/;
const risky=/[\x00-\x08\x0b-\x1f]|\[live-compact:|引用编号:|-----BEGIN|\b(?:password|secret|credential|authorization|api[_-]?key|private[_-]?key)\b/i;

export function expandLayout(lines:readonly string[],paths:readonly string[]){
  return lines.map(line=>{
    const alias=/^§(\d+)(?=[:(])/.exec(line);
    if(!alias)return line;
    const path=paths[Number(alias[1])];
    return path===undefined?undefined:path+line.slice(alias[0].length);
  });
}

/** Preserve all physical lines, including comments, whitespace and exception
 * context. Only the read wrapper and repeated diagnostic paths are factored. */
export function sourceLayout(item:CanonicalItem,question:string,allowFocus=false){
  if(item.role!=="tool"||item.toolName!=="read"||item.isError||item.hasAttachment||
    !item.command||item.text.length>320000||risky.test(item.text)||item.text.includes("§")||
    /(?<!源文件)行号|第\s*\d+\s*行|\bline(?:s| numbers?)?\s*#?\d*\b|\bnumbered\b/i.test(question))return;
  const file=item.command.split("/").at(-1)!;
  if(!/^[\w.-]{1,96}$/.test(file))return;
  const source=code.test(file);
  if(!source&&!/\.log$/i.test(file))return;
  const lines=item.text.split("\n");
  if(lines.length>4006||lines.length<102||numberedRead(item.command,lines)!==1)return;
  const raw=lines.slice(3,-3).map((l,i)=>l.slice(String(i+1).length+2));
  if(raw.some(line=>line.length>1500))return;
  if(source&&allowFocus){
    const focus=pythonFocus(raw,file,question);
    if(focus)return focus;
  }
  const counts=new Map<string,number>();
  if(!source)for(const line of raw){
    const path=pathLine.exec(line)?.[1];
    if(path&&path.length>=12&&path.length<=160&&!path.split("/").includes(".."))counts.set(path,(counts.get(path)??0)+1);
  }
  const paths=[...counts].filter(([,n])=>n>=6).sort((a,b)=>b[1]-a[1]).slice(0,12).map(([p])=>p);
  if(!source&&!paths.length)return;
  const encoded=raw.map(line=>{
    if(!paths.length)return line;
    const path=pathLine.exec(line)?.[1];
    const idx=path?paths.indexOf(path):-1;
    return path&&idx>=0?"§"+idx+line.slice(path.length):line;
  });
  const restored=expandLayout(encoded,paths);
  if(restored.some((line,i)=>line!==raw[i]||lines[i+3]!==String(i+1)+": "+line))return;
  const note=source?"源码从第 1 行起，保留所有行和原始缩进。":"行首路径代号如下，文件内的行列坐标与错误消息保持原样。";
  return {kind:source?"code" as const:"mixed" as const,encoded:raw.length,
    block:[file+" ("+raw.length+" 行) "+note,...paths.map((p,i)=>"§"+i+"="+p),...encoded].join("\n")};
}

// Scope only explicit read-only questions about one top-level Python function.
// No interpreter, imports or execution. Preserve each selected block verbatim.
export function pythonFocus(lines:readonly string[],file:string,question:string){
  if(!/\.py$/.test(file)||!question.includes(file)||!/(?:只读|read.only)/i.test(question)||
     !/实现|返回|结果|\b(?:return|output|implementation)\b/i.test(question)||
     /全局|所有|整体|审查|修改|分析整个|原文|完整|\b(?:all|whole|entire|edit|review|verbatim)\b/i.test(question))return;
  if(/动态绑定|跨文件|动态加载|\b(?:dynamic|cross.file|rebind|globals?)\b/i.test(question))return;
  const starts=new Map<string,number[]>(),masked:string[]=[];
  let triple="";
  for(const [i,line]of lines.entries()){
    let plain="";
    for(let n=0;n<line.length;){
      if(triple){
        const end=line.indexOf(triple,n);
        if(end<0)break;
        if(line[end-1]==="\\")return;
        n=end+3;triple="";continue;
      }
      const c=line[n]!;
      if(c==="#")break;
      if(c==="'"||c==='"'){
        if(line.startsWith(c.repeat(3),n)){triple=c.repeat(3);n+=3;continue;}
        n++;
        while(n<line.length&&line[n]!==c)n+=line[n]==="\\"?2:1;
        if(n>=line.length)return;
      }else plain+=c;
      n++;
    }
    masked.push(plain);
    const name=/^def ([A-Za-z_]\w*)\s*\(/.exec(plain)?.[1];
    if(name)starts.set(name,[...starts.get(name)??[],i]);
  }
  if(triple)return;
  const bound=new Set<string>();
  for(const line of masked){
    // Definitions that can be rebound through module state must stay
    // together with their surrounding imports and update sites.
    if(/^\s*(?:global\s|(?:globals|vars)\s*\(\s*\)\s*(?:\[|\.update)|setattr\s*\()/.test(line)||
       /^from\s+\S+\s+import\s+\*/.test(line))return;
    const assigned=/^([a-zA-Z_]\w*)\s*(?::[^=]+)?=(?!=)/.exec(line);
    if(assigned)bound.add(assigned[1]!);
    const tuple=/^(\w+(?:\s*,\s*\w+)+)\s*=(?!=)/.exec(line);
    if(tuple)for(const key of tuple[1]!.split(","))bound.add(key.trim());
    if(/^(?:from|import)\s/.test(line))for(const key of line.match(/\b[a-zA-Z_]\w*\b/g)??[])bound.add(key);
  }
  const terms=question.replaceAll(file," ").split(/[^\w]+/);
  const targets=[...starts.keys()].filter(k=>terms.includes(k));
  if(targets.length!==1)return;
  const selected=new Set<string>(),ranges:[number,number][]=[];
  function visit(name:string,depth:number):boolean{
    if(selected.has(name))return true;
    const sites=starts.get(name);
    if(!sites||sites.length!==1||depth>4||selected.size>=8)return false;
    if(bound.has(name))return false;
    const i=sites[0]!;
    if(masked[i-1]?.trim().startsWith("@")||!masked[i]!.trimEnd().endsWith(":"))return false;
    let end=i+1;
    while(end<lines.length&&(!masked[end]?.trim()||/^\s/.test(masked[end]!)))end++;
    while(end>i+1&&(!lines[end-1]?.trim()||lines[end-1]!.startsWith("#")))end--;
    if(end<=i+1||end-i>140)return false;
    selected.add(name);ranges.push([i,end]);
    const body=masked.slice(i+1,end).join("\n");
    // A named function is not self-contained if it reads a module
    // binding, calls a dispatch table, or closes over an imported default.
    // Accept only a small subset whose names can be accounted for locally.
    const signature=masked[i]!.slice(masked[i]!.indexOf("(")+1,masked[i]!.lastIndexOf(")"));
    const locals=new Set<string>();
    for(const p of signature.split(",")){
      if(!p.trim())continue;
      const arg=/^\s*([a-zA-Z_]\w*)\s*(?:=\s*(?:None|True|False|-?\d+))?\s*$/.exec(p);
      if(!arg)return false;
      locals.add(arg[1]!);
    }
    if(/[^\x00-\x7f]|\.|[\])]\s*\(|\b(?:import|exec|eval|global|nonlocal|globals|locals|getattr|__import__|lambda|def|class)\b/.test(body))return false;
    for(const match of body.matchAll(/^\s*([a-zA-Z_]\w*(?:\s*,\s*\w+)*)\s*=(?!=)/gm)){
      for(const key of match[1]!.split(","))locals.add(key.trim());
    }
    const syntax=new Set("return if else elif and not or is in while continue break pass True False None".split(" "));
    for(const match of body.matchAll(/\b[a-zA-Z_]\w*\b/g)){
      const key=match[0];
      if(syntax.has(key))continue;
      const called=/^\s*\(/.test(body.slice(match.index+key.length));
      if(locals.has(key)){if(called)return false;continue;}
      if(!called)return false;
      if(bound.has(key))return false;
      if(starts.has(key)){if(!visit(key,depth+1))return false;}
      else if(!["len","abs","divmod"].includes(key))return false;
    }
    return true;
  }
  if(!visit(targets[0]!,0))return;
  const body=ranges.sort(([a],[b])=>a-b).map(([a,b])=>"L"+(a+1)+"–"+b+"\n"+lines.slice(a,b).join("\n")).join("\n");
  if(body.length>12000||body.length*2>lines.join("\n").length)return;
  return {kind:"focus" as const,encoded:ranges.reduce((n,[a,b])=>n+b-a,0),
    block:file+" 只读局部摘录，保留目标函数和可识别的本地调用。未展示其他内容，不能据此判断全局行为。完整原文可按引用回查。\n"+body};
}
