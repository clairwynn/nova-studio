import {computeSessionKey,type ComputeSession,type PortForwardInfo} from '@stelaxis/plugin-sdk';

export function sameSession(a:ComputeSession,b:ComputeSession){
  return computeSessionKey(a)===computeSessionKey(b)&&a.id===b.id&&a.name===b.name&&
    (!a.startedAt||a.startedAt===b.startedAt)&&(!a.accountId||a.accountId===b.accountId);
}
export const protectedSession=(s:ComputeSession)=>s.reused===true||s.unmanaged===true||
  !['L4','T4','H100','A100','CPU','V5E1','V6E1'].includes(s.hardware.toUpperCase())||
  /\bg4\b|rtx[\s_-]*pro[\s_-]*6000/i.test(s.gpuName??'');
export function checkedForward(row:PortForwardInfo,session:ComputeSession,port:number){
  const url=new URL(row.url);
  if(row.sessionName!==session.name||row.accountId&&session.accountId!==row.accountId||
    url.origin!=='http://127.0.0.1:'+port||url.username||url.password||row.localPort!==port||row.remotePort!==8188)
    throw new Error('隧道地址或会话不匹配');
  return url.origin;
}
