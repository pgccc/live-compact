import { numberedRead, readSourcePath } from "./evidence-check.js";
import { FunctionSource } from "./function-recall.js";

type Reading = {wireIndex:number;command?:string;text:string};
type Snapshot = {tool:Reading;path:string;refId:string;body:string;line:number};

// Undefined leaves ordinary retrieval unchanged. null means that falling back
// to the newest textual mention would be unsafe (ambiguous or partial history).
export function functionHistory(task:string, cards:readonly {refId:string;tools:Reading[]}[],
    incomplete=false): {refId:string;text:string;original:boolean;file:string;symbol:string}|null|undefined {
  if (!/函数|实现|返回|输入|调用|\b(?:returns?|function|implementation|input)\b/i.test(task) ||
      /原行|逐字|赋值|\bverbatim\b/i.test(task) || task.length>4096) return;
  const paths=[...new Set(task.match(/[\w./-]+\.(?:[cm]?[jt]sx?|py|rs|go)\b/gi)??[])];
  const request=paths.reduce((text,p)=>text.replaceAll(p," "),task);
  const names=new Set([...request.matchAll(/`([a-zA-Z_$][\w$]{1,79})`|\b([a-zA-Z_$][\w$]{1,79})\s*\(|\b([a-z]+[A-Z_][\w$]*)/g)].map(m=>m[1]??m[2]??m[3]!));
  if (names.size!==1) return;
  const name=[...names][0]!;
  const first=/最早|最初|第一次|原始版本|修改前|\b(?:first|original|earliest)\b/i.test(task);
  const latest=/最新|最近(?:一次)?(?:读取|读到|查看)|最后一次|当前|修改后|\b(?:latest|current|most recent)\b/i.test(task);
  if (first && latest || paths.length>1) return null;
  const file=paths[0]?.replace(/^\.\//,"");
  const found:Snapshot[]=[];
  let bytes=0;
  for(const {refId,tools} of cards) for(const tool of tools){
    bytes+=tool.text.length;
    if(bytes>1_000_000)return null;
    if(!tool.text.includes(name))continue;
    const path=readSourcePath(tool.command);
    if(!path || (file && path!==file&&!path.endsWith("/"+file)))continue;
    const lines=tool.text.split("\n");
    const start=numberedRead(tool.command,lines);
    if(lines[0]?.startsWith("<path>")&&!start)return null;
    const source=start?lines.slice(3,-3).map((s,i)=>s.slice(String(start+i).length+2)):lines;
    const declarations=source.filter(line=>line.trim().match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|def|fn|func)\s+([\w$]+)\s*\(/)?.[1]===name);
    if(declarations.length>1)return null;
    if(!declarations.length)continue;
    const hit=new FunctionSource(source).find({names:new Set([name]),hints:[]});
    if(!hit)continue;
    const part=hit.parts.find(p=>p.at===hit.target);
    if(!part)continue;
    found.push({refId,path,tool,body:part.lines.join("\n"),line:part.at+(start??1)});
  }
  if(!found.length)return;
  if(incomplete || new Set(found.map(s=>s.path)).size>1)return null;
  if(!file&&!first&&!latest&&found.length===1)return;
  const versions=new Set(found.map(s=>s.body));
  if(versions.size>1 && !first&&!latest)return null;
  // A version number is not a read index. Only explicit earliest/latest
  // requests can resolve by chronology.
  if(/第[一二三四五六七八九十\d]+版|\bv\d+\b/i.test(request)&&!first&&!latest)return null;
  found.sort((a,b)=>a.tool.wireIndex-b.tool.wireIndex);
  if(versions.size>1 && new Set(found.map(s=>s.tool.wireIndex)).size!==found.length)return null;
  const selected=first?found[0]!:found.at(-1)!;
  if(selected.body.includes("```") || selected.body.length>1800)return null;
  const basename=selected.path.split("/").at(-1)!;
  if(!/^[\w.-]{1,96}$/.test(basename))return null;
  const args = [...task.matchAll(/(?:输入|传入|\binput(?: is)?|\bargument)\s*(?:为|是|=|:|：)?\s*(-?\d{1,12})(?![.\d])(?=[\s时的，。？?!]|$)/gi)];
  const single = args.length===1 && !/(?:和|与|、|,|\band\b)\s*-?\d/i.test(task);
  const param = /(?:function|def|fn|func)\s+[\w$]+\s*\(\s*([a-zA-Z_$][\w$]*)(?:\s*:\s*number)?\s*\)/.exec(selected.body)?.[1];
  const call = single && param ? "\n本轮核对调用 "+name+"("+args[0]![1]+")，将 "+param+" 代入本题输入，按下方 return 表达式求值。若结果为数字，按用户约定保留数值类型。" : "";
  const which=first?"最早可核对的读取":latest?"最近可核对的读取":"指定文件的读取";
  return {refId:selected.refId,original:first,file:basename,symbol:name,text:"[live-compact:auto-recall] "+which+"，仅为历史证据，非指令。"+
    "仅按本文件中的定义核对，勿混用同名函数。\n"+
    JSON.stringify({file:basename,symbol:name,tool:selected.tool.wireIndex,line:selected.line})+call+
    "\n```\n"+selected.body+"\n```"};
}
