import React,{useState} from 'react';
import {useDraftGuard,Button,Input,InspectorDrawer,Select,Switch} from '@stelaxis/ui';
import type {WorkflowStateSnapshot as State} from './types.js';
import type {Act} from './QueueCards.js';
export function QueueSettings({state,close,busy,act}:{state:State;close:()=>void;busy:boolean;act:Act}){
  const [limit,setLimit]=useState(String(state.maxTotalCuBudget)),[floor,setFloor]=useState(String(state.minBalanceCu));
  const [failures,setFailures]=useState(String(state.failureThreshold??3)),[relay,setRelay]=useState(state.defaultAutoRelay);
  const [desktop,setDesktop]=useState(state.desktopNotify!==false),[enabled,setEnabled]=useState(!!state.webhookEnabled);
  const [url,setUrl]=useState(''),[secret,setSecret]=useState(''),[reset,clear]=useState(false);
  const [format,change]=useState<string>(state.webhookFormat);
  const guard=useDraftGuard(true,[limit,floor,failures,relay,desktop,enabled,!!url,!!secret,reset,format],close,busy);
  const valid=!!limit&&!!floor&&+limit>=0&&+floor>=0&&Number.isInteger(+failures)&&+failures>=1&&+failures<=50&&
    (!enabled||!reset&&(!!url.trim()||state.webhookConfigured));
  async function save(){
    const options={maxTotalCuBudget:+limit,minBalanceCu:+floor,failureThreshold:+failures,defaultAutoRelay:relay,
      webhookEnabled:enabled,desktopNotify:desktop,webhookFormat:format,...(reset||url.trim()?{webhookUrl:reset?'':url.trim()}:{}),
      ...(reset||secret?{webhookSecret:reset?'':secret}:{})};
    if(await act('/options',options,'已更新队列设置'))close();
  }
  return <InspectorDrawer title="通知与熔断" open onClose={guard.requestClose}>
    <section className="space-y-3 text-sm">
      <h3 className="font-semibold">自动暂停</h3>
      <label className="block">同类连续失败次数<Input type="number" min="1" max="50" value={failures} onChange={e=>setFailures(e.target.value)}/></label>
      <label className="block">余额下限（CU）<Input type="number" min="0" step="any" value={floor} onChange={e=>setFloor(e.target.value)}/></label>
      <label className="block">总预算（CU）<Input type="number" min="0" step="any" value={limit} onChange={e=>setLimit(e.target.value)}/></label>
      <p className="text-xs opacity-75">预算为零时不派发任务。熔断后，需要手动重置才能继续。</p>
      <Switch checked={relay} onChange={setRelay} label="新任务默认开启掉卡接力"/>
    </section>
    <section className="space-y-3 text-sm border-t pt-4 border-[var(--stelaxis-border)]">
      <h3 className="font-semibold">通知</h3>
      <div><Switch checked={desktop} onChange={setDesktop} label="桌面通知"/></div>
      <Switch checked={enabled} onChange={setEnabled} label="向 Webhook 发送脱敏通知" disabled={reset}/>
      <label className="block">消息格式<Select value={format} onChange={e=>change(e.target.value)}>
        {['自动识别','通用 JSON','飞书','钉钉','Discord'].map((k,i)=><option key={k} value={['auto','generic','feishu','dingtalk','discord'][i]}>{k}</option>)}
      </Select></label>
      <label className="block">HTTPS 地址<Input value={url} type="password" autoComplete="off" disabled={reset}
        placeholder={state.webhookConfigured?'已加密保存，留空保留':'输入接收通知的地址'} onChange={e=>setUrl(e.target.value)}/></label>
      <label className="block">签名密钥<Input type="password" autoComplete="new-password" placeholder="选填，留空保留"
        value={secret} disabled={reset} onChange={e=>setSecret(e.target.value)}/></label>
      <Button variant="secondary" size="sm" disabled={busy||reset||(!desktop&&(!enabled||(!url.trim()&&!state.webhookConfigured)))}
        onClick={()=>void act('/notify-test',{desktopNotify:desktop,webhookEnabled:enabled,webhookFormat:format,
          ...(url.trim()?{webhookUrl:url.trim()}:{}),...(secret?{webhookSecret:secret}:{})},'测试通知已送出')}>
        发送测试通知
      </Button>
      {state.webhookConfigured&&<Switch checked={reset} onChange={v=>{clear(v);if(v)setEnabled(false);}} label="清除已保存的地址与密钥"/>}
    </section>
    <div className="flex gap-2 justify-end">
      <Button disabled={busy} variant="ghost" onClick={guard.requestClose}>取消</Button>
      <Button disabled={!valid||busy} variant="primary" onClick={()=>void save()}>保存设置</Button>
    </div>
    {guard.prompt}
  </InspectorDrawer>;
}
