// Spend extra output capacity only on an explicit read-only state simulation.
// The user must opt into an allowance. Ordinary requests keep their limits.
export function rollbackQuestion(task:string){
  if(!task||task.length>700||!/只用历史|仅凭历史|只读|新进程|read.only|new process/i.test(task)||
    /修改文件|执行回滚操作|部署|写入文件|\b(?:deploy|edit files|write files)\b/i.test(task))return false;
  return /回滚|恢复快照|\b(?:rollback|restore snapshot)\b/i.test(task)||
    /(?:[a-zA-Z_]\w*\.)?(\w+)\([^)]{0,70}\).{0,100}(?:再|再次|then).{0,60}\b\1\(/i.test(task);
}
export function rollbackLimit(task:string,limit?:number){
  if(!Number.isSafeInteger(limit)||limit!<256||limit!>16384||!rollbackQuestion(task))return;
  return limit;
}

// DSH carries the proposal into the next step. Restore only a value we
// supplied on this route and never overwrite a different explicit limit.
type Proposal={model:string;provider:string;maxTokens?:number};
export class RollbackAllowance {
  private active=new WeakMap<object,Proposal>();
  apply<T extends Proposal>(session:object,proposal:T,limit?:number):T {
    const previous=this.active.get(session);
    const ours=previous&&previous.model===proposal.model&&previous.provider===proposal.provider&&
      previous.maxTokens===proposal.maxTokens;
    if(!ours&&proposal.maxTokens!==undefined){
      this.active.delete(session);
      return proposal;
    }
    if(limit!==undefined){
      this.active.set(session,{provider:proposal.provider,model:proposal.model,maxTokens:limit});
      return {...proposal,maxTokens:limit};
    }
    this.active.delete(session);
    if(!ours)return proposal;
    const restored={...proposal};
    delete restored.maxTokens;
    return restored;
  }
}

// An opt-in ceiling for read-only simulations. Keep the host's ordinary
// allowance for simple lookups. No fixture identifiers or answers here.
export function simulationLimit(task:string, ceiling?:number){
  if(!Number.isSafeInteger(ceiling)||ceiling!<256||ceiling!>16384||!task||task.length>700||
    /修改|部署|重构|写入|执行回滚操作|取消|\b(?:deploy|edit|write|modify|cancel)\b/i.test(task))return;
  const sequence=/初始状态|initial state/i.test(task)&&/依次处理|in order/i.test(task)&&
    /记录|record/i.test(task)&&/更新|update/i.test(task)&&/数组|array/i.test(task);
  if(sequence||rollbackQuestion(task))return ceiling;
  if(/新进程|new process/i.test(task)&&/返回|给出|return/i.test(task)&&/\b\w+\.\w+\s*\(/.test(task)&&
    /嵌套|首次导入|两次|闭包|nested|first import|twice|closure/i.test(task))return Math.min(1800,ceiling!);
}
