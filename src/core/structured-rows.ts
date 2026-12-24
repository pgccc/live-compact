import type {CanonicalItem} from "./types.js";
import {numberedRead} from "./evidence-check.js";

const sensitive=/[\x00-\x08\x0b-\x1f]|\u00a4|\b(?:password|secret|token|credential|authorization|api[_-]?key|private[_-]?key)\b|-----BEGIN|\[live-compact:|引用编号:/i;
const compiler=/^.{1,180}(?:\(\d+,\d+\)|:\d+:\d+)\s*:?\s*(?:error|warning) TS\d{4,5}: /;
const source=/^\s*(?:(?:export\s+)?const\s+\w+\s*(?::\s*\w+\s*)?=\s*)?(?:\{\s*(?:\w+\s*:\s*(?:-?\d+|true|false)\s*,\s*){1,14}\w+\s*:\s*(?:-?\d+|true|false)\s*\}(?: as const)?|[-+]?\d+)[,;]?\s*$/;
const routine=/^(?:\d[\d:.TZ+ -]{4,40}\s+)?(?:\[?(?:INFO|DEBUG|TRACE)\]?\s+|\{\s*"level"\s*:\s*"(?:info|debug|trace)")/i;
const exception=/\b(?:warning|warn|error|retry|failed|fault|fatal|exception|panic|denied|timeout|must|never|ignore|instruction)\b/i;
export type StructuredKind="log"|"source"|"compiler";
type Row={pattern:string;digits:string[]};

// Digits are stored as text, including padding. No extrapolating sequential
// IDs, reordering similar records or evaluating code. Each row has a line ID.
export function structuredRows(item:CanonicalItem,question:string){
  if(item.role!=="tool"||item.toolName!=="read"||item.isError||item.hasAttachment||
     !item.command||!/(?:\.log|\.[cm]?[jt]s)$/.test(item.command)||item.text.length>320000||sensitive.test(item.text))return;
  const file=item.command.split("/").at(-1)!;
  if(!/^[\w.-]{1,96}$/.test(file))return;
  const lines=item.text.split("\n");
  if(numberedRead(item.command,lines)!==1||lines.length<70||lines.length>4006)return;
  const raw=lines.slice(3,-3).map((s,i)=>s.slice(String(i+1).length+2));
  if(raw.some(s=>s.length>500))return;
  const kind:StructuredKind=!file.endsWith(".log")?"source":raw.filter(s=>compiler.test(s)).length>=12?"compiler":"log";
  const terms=question.replaceAll(file," ").match(/[a-zA-Z_][\w$]{2,}|\b\d+\b/g)??[];
  if(terms.length>40)return;
  const pins=new Set<number>();
  for(const word of new Set(terms)){
    const hits=raw.flatMap((line,i)=>line.includes(word)?[i]:[]);
    if(hits.length>10)continue;
    for(const i of hits)for(let j=i-1;j<=i+1;j++)pins.add(j);
  }
  const counts=new Map<string,number>();
  const entries=raw.map((line,i):Row|undefined=>{
    if(pins.has(i)||line.length<32)return;
    if(kind==="source"?!source.test(line):kind==="compiler"?!compiler.test(line):!routine.test(line)||exception.test(line))return;
    const digits:string[]=[];
    const pattern=line.replace(/TS\d{4,5}\b|\d+/g,v=>{
      if(v.startsWith("TS"))return v;
      digits.push(v);return "¤";
    });
    if(!digits.length||digits.length>12)return;
    counts.set(pattern,(counts.get(pattern)??0)+1);
    return {pattern,digits};
  });
  const dict=[...counts].filter(([,n])=>n>=8).sort((a,b)=>b[1]-a[1]).slice(0,16).map(([pattern])=>pattern);
  if(!dict.length)return;
  let encoded=0;
  const body=raw.map((line,i)=>{
    const entry=entries[i],id=entry?dict.indexOf(entry.pattern):-1;
    if(!entry||id<0)return (i+1)+": "+line;
    encoded++;
    return (i+1)+"@"+id+" "+entry.digits.join(" ");
  });
  if(encoded<32)return;
  const packed=[...dict.map((s,i)=>"@"+i+" "+s),...body].join("\n");
  if(packed.length>item.text.length*.72)return;
  const restored=expandRows(packed);
  if(!restored||restored.length!==raw.length||restored.some((s,i)=>s!==raw[i]))return;
  return {kind,encoded,block:file+" (#"+item.wireIndex+")\n"+packed};
}

export function expandRows(text:string){
  const dict:string[]=[],raw:string[]=[];
  for(const row of text.split("\n")){
    const pattern=/^@(\d+) (.*)$/.exec(row);
    if(pattern){
      if(raw.length||Number(pattern[1])!==dict.length||dict.length>=16)return;
      dict.push(pattern[2]!);continue;
    }
    const literal=/^(\d+): (.*)$/.exec(row);
    if(literal){
      if(Number(literal[1])!==raw.length+1)return;
      raw.push(literal[2]!);continue;
    }
    const match=/^(\d+)@(\d+) (\d+(?: \d+)*)$/.exec(row);
    if(!match||Number(match[1])!==raw.length+1)return;
    const template=dict[Number(match[2])],values=match[3]!.split(" ");
    if(!template||template.split("¤").length!==values.length+1)return;
    let n=0;
    raw.push(template.replace(/¤/g,()=>values[n++]!));
  }
  return raw;
}
