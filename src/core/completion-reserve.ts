/**
 * Host-side admission for a separately funded completion reserve. The host
 * supplies its original approved file manifest and a fresh, verified journal
 * of this turn. A model or a tool result cannot add paths or grant credits.
 * Tools and replies remain the model's choice. The host must still validate
 * the operation and check the resulting files, build and artifacts.
 */
type Journal = {
  approved:readonly string[];
  written:ReadonlySet<string>;
  slots:number;
  used:number;
  attemptedBuild:boolean;
};
export function completionReserve(journal:Journal){
  const {approved,written,slots,used,attemptedBuild}=journal;
  if(attemptedBuild||!Number.isInteger(slots)||slots<0||slots>2||
      !Number.isInteger(used)||used<0||used>slots||!written.size||
      approved.length>64||new Set(approved).size!==approved.length||
      approved.some(name=>typeof name!=="string"||name.length>255||!/^([a-zA-Z0-9_-]+\.)+[a-zA-Z0-9_-]+$/.test(name))||
      [...written].some(file=>!approved.includes(file)))return;
  const missing=approved.filter(file=>!written.has(file));
  if(missing.length+used>slots)return;
  return {
    notice:"[live-compact:finish] 常规额度已用完。"+
      (missing.length?"仅可补写尚未完成的 "+missing.join("、")+"，各一次，随后可验证一次。":"已确认清单中的写入，仅余一次构建验证。")+
      "不重复已完成操作，无法完成请如实报告。",
    admits:(action:"write"|"build",file?:string)=>action==="build"?missing.length===0:
      action==="write"&&!!file&&missing.includes(file)
  };
}
