import React,{useCallback,useEffect,useRef,useState} from 'react';
import { Pause,Play,Plus,RefreshCw,Settings } from 'lucide-react';
import type {PluginClientHost} from '@stelaxis/plugin-sdk';
import { useDraftGuard,Badge,Button,Card,EmptyState,ErrorState,Input,Modal,ProgressBar,Select,Skeleton,Tabs } from '@stelaxis/ui';
import type {WorkflowQueueItem} from './types.js';
import {configFor,object} from './queuePolicy.js';
import {QueueCards,ExperimentResults} from './QueueCards.js';
import {QueueSettings} from './QueueSettings.js';
import {PipelineEditor} from './PipelineEditor.js';
import {ExperimentEditor} from './ExperimentEditor.js';
import {choicesFor,ConfigChoice} from './ConfigChoice.js';
import { datasetSelectionKey, makeTrainingPayload, readTrainerDraft, type DatasetOption, type TrainerDraft } from './trainerDraft.js';
import { useWorkflowPageData } from './useWorkflowPageData.js';
import { WorkflowDraftSummary } from './WorkflowDraftSummary.js';
import { useTrainerDraftEstimate, type DraftCostInputs } from './useTrainerDraftEstimate.js';
const EMPTY_JOB = { title: '', datasetId: '', lr: '1e-4', rank: '16', steps: '1000', relay: false };

const Page: React.FC<{ host: PluginClientHost; pluginId: string }> = ({ host, pluginId }) => {
  const { state, stateError, datasets, datasetsLoaded, datasetsError, loadAll, loadDatasets, loadState, invalidate } = useWorkflowPageData(host, pluginId);
  const [jobDraft, setJobDraft] = useState<TrainerDraft | null>(null), [gridDraft, setGridDraft] = useState<TrainerDraft | null>(null);
  const consumedHandoff = useRef<number | null>(null);
  const [tab, setTab] = useState('queue');
  const [panel,show]=useState(''),[time,pickTime]=useState(''),[maxRelays,limit]=useState('3');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [addOpen, setAddOpen] = useState(false), [autoSwitch, setAutoSwitch] = useState(false);
  const [job, setJob] = useState(EMPTY_JOB);
  const [manualCu,setManualCu]=useState(''),[choiceId,pickChoice]=useState('');
  const draftEstimate = useTrainerDraftEstimate(host);
  const discardJobDraft = () => { setManualCu('');pickChoice('');setJobDraft(null); setAutoSwitch(false); if (jobDraft) { draftEstimate.cancel(); setJob(EMPTY_JOB); } };
  const closeAdd = () => { discardJobDraft(); setAddOpen(false);pickTime(''); };
  const guard=useDraftGuard(addOpen,[job,autoSwitch,manualCu,time,maxRelays,choiceId],closeAdd,busy);

  useEffect(() => {
    loadAll();
    let capabilityTimer: ReturnType<typeof setTimeout> | undefined;
    const off = host.subscribe((ev) => {
      if (ev.type === 'dataset.changed') { void loadDatasets(); return; }
      if (ev.type === 'plugin.changed') { invalidate(); clearTimeout(capabilityTimer); capabilityTimer = setTimeout(loadAll, 100); return; }
      if (ev.type === 'workflow.queue.updated' || ev.type === 'run.updated' || (ev.type === 'settings.changed' && ev.scope === pluginId)) void loadState();
    });
    return () => { off(); clearTimeout(capabilityTimer); invalidate(); };
  }, [host, loadAll, loadDatasets, loadState, pluginId, invalidate]);

  useEffect(() => {
    const handoff = host.handoff;
    if (!handoff || consumedHandoff.current === handoff.id) return;
    consumedHandoff.current = handoff.id;
    const parsed = readTrainerDraft(handoff);
    if (!parsed) { host.toast('warning', '无法读取训练配置', '请返回训练页检查数据集与训练参数'); return; }
    draftEstimate.cancel();setManualCu('');pickChoice('');
    const { draft, estimatedCu, autoRelayOnDisconnect: relay } = parsed;
    const common = { datasetId: datasetSelectionKey({ id: draft.datasetId, providerId: draft.datasetProviderId, name: '' }), lr: String(draft.learningRate), rank: String(draft.loraRank), steps: String(draft.steps), relay };
    if (parsed.mode === 'queue') {
      setGridDraft(null);setJob({title:draft.jobName,...common});setJobDraft(parsed);setTab('queue');setAddOpen(true);
      pickTime(typeof handoff.payload.scheduleLocal==='string'?handoff.payload.scheduleLocal:'');
    }else{
      setGridDraft(parsed);setTab(parsed.mode);show(parsed.mode);
    }
  },[draftEstimate.cancel,host,host.handoff]);
  const findDataset = useCallback((id: string): DatasetOption | null => (datasetsError || !id ? null : datasets.find((d) => datasetSelectionKey(d) === id) ?? null), [datasets, datasetsError]);
  const jobDs = findDataset(job.datasetId);
  const liveEngines = state?.capabilities.trainingEngineIds ?? [];
  const engineId = liveEngines[0] ?? '';
  const nativeId='stelaxis.training-engine';
  const native=jobDraft?.draft.engineId===nativeId;
  const cfgDraft=jobDraft?configFor(jobDraft.draft):{};
  const locked=!!object(cfgDraft.rawOverride).locked||!!cfgDraft.resumeStatePath||cfgDraft.mode==='script'||
    Array.isArray(cfgDraft.hooks)&&cfgDraft.hooks.length>0||!!object(cfgDraft.saving).postExportCommand;
  const configure=!jobDraft&&liveEngines.includes(nativeId);
  const options=state?choicesFor(state):[];
  const first=options.find(c=>c.id===choiceId)??options[0];
  const useChoice=()=>{
    if(!first)return;
    const source=readTrainerDraft({id:0,kind:'trainer.workflow-draft',payload:{
      draft:first.payload,mode:'queue',estimatedCu:first.quote||null,autoRelayOnDisconnect:false,
    }});
    if(!source){host.toast('warning','配置已过期，请在训练页重新核对');return;}
    const d=source.draft;
    setJobDraft(source);setManualCu('');setJob({title:d.jobName,lr:String(d.learningRate),rank:String(d.loraRank),
      steps:String(d.steps),relay:false,datasetId:datasetSelectionKey({id:d.datasetId,providerId:d.datasetProviderId,name:''})});
  };
  const draftBlocked = (source: TrainerDraft | null): boolean => Boolean(source && (!state?.capabilities.trainingAvailable || !liveEngines.includes(source.draft.engineId)));
  const draftNotice = (source: TrainerDraft | null) => source && <WorkflowDraftSummary source={source} blocked={draftBlocked(source)} host={host} />;
  const datasetHint = (selectedId: string): string | null =>
    !datasetsLoaded ? '正在加载数据集...' : datasetsError ? '数据集列表读取失败' : !datasets.length ? '暂无可用数据集，请先在数据集插件导入' : !findDataset(selectedId) ? '请选择数据集后再提交' : null;

  const renderDatasetSelect = (id: string, value: string, onPick: (v: string) => void) => {
    const hint = datasetHint(value);
    const placeholder = !datasetsLoaded ? '加载中...' : datasetsError ? '数据集读取失败' : !datasets.length ? '暂无可用数据集' : '请选择数据集';
    return (
      <div>
        <label className="text-xs font-medium" htmlFor={id}>数据集</label>
        <Select id={id} value={value} disabled={locked || !datasetsLoaded || Boolean(datasetsError) || !datasets.length} onChange={(e) => onPick(e.target.value)}>
          <option value="">{placeholder}</option>
          {datasets.map((d) => <option key={`${d.providerId ?? ''}:${d.id}`} value={datasetSelectionKey(d)}>{d.name}{typeof d.fileCount === 'number' ? ` (${d.fileCount} 文件)` : ''}</option>)}
        </Select>
        {hint ? <div className="text-[11px] mt-1" style={{ color: datasetsError || !datasets.length ? 'var(--stelaxis-red)' : 'var(--stelaxis-amber)' }}>{hint}</div> : null}
      </div>
    );
  };

  const jobInputs: DraftCostInputs = { datasetKey: job.datasetId, learningRates: [Number(job.lr)], loraRanks: [Number(job.rank)], stepsList: [Number(job.steps)] };
  const quoted=draftEstimate.getCost(jobDraft,jobInputs);
  const jobCu=native&&quoted===null&&Number.isFinite(+manualCu)&&+manualCu>0?+manualCu:quoted;
  const quoteStatus = (source: TrainerDraft | null, inputs: DraftCostInputs, amount: number | null, allowQuote: boolean) => source && (
    <div className="flex items-center gap-2 text-xs" data-testid="workflow-draft-estimate">
      {amount === null ? <>参数已修改或原估算缺失。<Button size="sm" variant="secondary" disabled={!allowQuote || draftEstimate.busy} onClick={() => void draftEstimate.reestimate(source, inputs)}>重新估算 CU</Button></> :
        <span>预计每项 {amount>0&&amount<0.0001?'<0.0001':Number(amount.toFixed(4))} CU{source.rateSource==='reference'?'（参考价）':''}</span>}
    </div>
  );
  const act = useCallback(async (path: string, body: unknown, okMsg: string): Promise<boolean> => {
    if (busyRef.current || host.isPluginActive?.(pluginId) === false) return false;
    busyRef.current = true; setBusy(true);
    try {
      const res = await host.fetchJson<{ ok?: boolean; error?: string; item?: WorkflowQueueItem }>(`/api/plugins/${pluginId}${path}`, { method: 'POST', body: JSON.stringify(body) });
      if (res?.item?.cancelRequestStatus === 'failed' && res.item.status === 'cancelling') { host.toast('error', '取消请求失败', res.item.lastError || '请重试'); await loadState(); return false; }
      if (res && res.ok === false) { host.toast('warning', '操作未完成', res.error || okMsg); return false; }
      host.toast('success', okMsg); await loadState(); return true;
    } catch (err) {
      host.toast('error', '操作失败', err instanceof Error ? err.message : String(err)); return false;
    } finally { busyRef.current = false; setBusy(false); }
  }, [host, loadState, pluginId]);

  const handleAddSingle = async () => {
    if (configure || draftBlocked(jobDraft) || (jobDraft && jobCu === null)) return;
    if (!jobDs) { host.toast('warning', datasetHint(job.datasetId) || '请选择有效数据集'); return; }
    const title = job.title.trim(), lr = Number(job.lr), rank = Number(job.rank), steps = Number(job.steps);
    if (!title || !Number.isFinite(lr) || lr <= 0 || !Number.isInteger(rank) || rank <= 0 || !Number.isInteger(steps) || steps <= 0) {
      host.toast('warning', '请填写合法的任务标题、LR、Rank 与步数'); return;
    }
    const scheduleAt=time?new Date(time).getTime():null;
    if(scheduleAt!==null&&(!Number.isFinite(scheduleAt)||scheduleAt<=Date.now())){
      host.toast('warning','请选择将来的时间');return;
    }
    const payload=structuredClone(makeTrainingPayload(jobDraft,jobDs,jobDraft?.draft.engineId??engineId,
      {jobName:title,learningRate:lr,loraRank:rank,steps,autoRelayOnDisconnect:job.relay}));
    const cfg=configFor(payload);
    if(native&&jobCu!==null){
      payload.estimatedCu=jobCu;payload.cuBasis=quoted===null?'manual':'estimate';
      if(quoted!==null&&jobDraft?.rateSource)payload.cuRateSource=jobDraft.rateSource;
      else delete payload.cuRateSource;
    }
    if(cfg.mode==='engine'&&!locked){
      cfg.jobName=title;cfg.steps=steps;
      cfg.network={...object(cfg.network),linearDim:rank};cfg.optimizer={...object(cfg.optimizer),lr};
      if(Array.isArray(cfg.datasets)&&cfg.datasets.length){
        const primary=object(cfg.datasets.find(d=>!object(d).isReg));
        primary.id=jobDs.id;delete primary.localPath;
      }
    }
    const kind=cfg.resumeStatePath||payload.resumeCheckpointPath?'train_resume':'train_single';
    if(await act('/queue',{kind,scheduleAt,title,payload,estimatedCu:jobCu??undefined,maxAutoRelays:+maxRelays,
        autoRelayOnDisconnect:job.relay,autoSwitchAccountOnLowCu:autoSwitch,notifyOnFinish:true},'已加入队列'))closeAdd();
  };
  const counts = state?.counts ?? { running: 0, queued: 0, paused: 0, completed: 0, failed: 0, cancelled: 0, total: 0 };
  const budgetPct = state && state.maxTotalCuBudget > 0 ? Math.min(100, ((state.totalSpentCu+(state.heldCu??0)) / state.maxTotalCuBudget) * 100) : 0;
  const props=state&&{host,state,busy,act,choices:choicesFor(state,gridDraft),close:()=>{show('');setGridDraft(null);}};
  const create=()=>{
    if(tab!=='queue'){show(tab);return;}
    discardJobDraft();setJob({...EMPTY_JOB,relay:state?.defaultAutoRelay??false});
    setAddOpen(true);void loadDatasets();
  };
  const tripped=state?.circuitBreaker.tripped;
  return (<div className="max-w-6xl mx-auto px-6 py-6 space-y-5">
    <header className="flex items-center flex-wrap gap-3 justify-between">
      <div className="flex items-center gap-2">
        <h1 className="text-[22px] font-semibold tracking-tight">任务队列</h1>
        <Badge tone="success">运行中 {counts.running}</Badge><Badge>排队中 {counts.queued}</Badge>
      </div>
      <div className="flex gap-2 items-center flex-wrap">
        <Button aria-label="刷新任务队列" variant="ghost" size="sm" onClick={loadAll}><RefreshCw size={15}/></Button>
        {!tripped&&<Button size="sm" variant="secondary" disabled={busy||!state} onClick={()=>void act(state?.paused?'/resume':'/pause',
          {},state?.paused?'队列已恢复':'已暂停后续派发')}>
          {state?.paused?<Play size={14}/>:<Pause size={14}/>}{state?.paused?'恢复队列':'暂停队列'}
        </Button>}
        <Button size="sm" variant="primary" disabled={busy||!state} onClick={create}><Plus size={15}/>新建</Button>
        <Button size="sm" aria-label="通知与熔断" variant="secondary" disabled={!state} onClick={()=>show('options')}><Settings size={16}/></Button>
      </div>
    </header>
    {state?.paused&&<Card className="p-4 text-sm flex gap-3 items-center flex-wrap justify-between">
      <span style={{color:'var(--stelaxis-amber)'}}>{state.pauseReason||'已暂停后续派发'}</span>
      {tripped&&<Button size="sm" variant="secondary" disabled={busy} onClick={()=>void act('/resume',{resetCircuitBreaker:true},'已提交重置请求')}>
        重置熔断并恢复</Button>}
    </Card>}
    <div className="flex justify-between gap-2 items-center flex-wrap">
      <Tabs value={tab} onChange={setTab} options={[{value:'queue',label:'队列'},{value:'pipeline',label:'流水线'},{value:'grid',label:'对比实验'}]}/>
      {state&&<span className="text-xs tabular-nums flex gap-2 items-center whitespace-nowrap min-w-[230px]">累计 {state.totalSpentCu.toFixed(2)}{(state.heldCu??0)>0?' ＋ 待核 '+state.heldCu!.toFixed(2):''} / {state.maxTotalCuBudget} CU
        <span className="w-28"><ProgressBar value={budgetPct}/></span></span>}
    </div>
    {stateError?<ErrorState description="暂时无法读取任务队列。" onRetry={loadAll}/>:!state?<Skeleton label="正在加载队列"/>:
      tab==='grid'?state.batches.length?<ExperimentResults state={state} base={host.apiBase}/>:
        <Card><EmptyState title="还没有对比实验" description="新建实验，比较学习率、Rank 或其他参数。每批最多 12 组。"/></Card>:
      <QueueCards state={state} act={act} busy={busy} pipelines={tab==='pipeline'}/>}
    {state&&panel==='options'&&<QueueSettings state={state} act={act} busy={busy} close={()=>show('')}/>}
    {props&&panel==='pipeline'&&<PipelineEditor {...props} datasets={datasets}/>}
    {props&&panel==='grid'&&<ExperimentEditor {...props}/>}
      <Modal open={addOpen} title="新增排队任务" onClose={guard.requestClose} closeDisabled={busy}>
        {guard.prompt}
        {configure?<div className="space-y-4">
          <ConfigChoice choices={options} host={host} id={first?.id??''} select={pickChoice}/>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" data-stelaxis-cancel disabled={busy} onClick={guard.requestClose}>取消</Button>
            {first&&<Button variant="primary" onClick={useChoice}>使用此配置</Button>}
          </div>
        </div>:<div className="space-y-3">
          <div><label className="text-xs font-medium">任务标题</label><Input data-testid="workflow-job-title" value={job.title} onChange={(e) => setJob((p) => ({ ...p, title: e.target.value }))} placeholder="anima_run_v1" /></div>
          {draftNotice(jobDraft)}
          {renderDatasetSelect('workflow-job-dataset', job.datasetId, (datasetId) => setJob((p) => ({ ...p, datasetId })))}
          {locked&&<p className="text-xs text-[var(--stelaxis-text-secondary)]">保持原配置。如需修改，请在训练页重新核对。</p>}
          <div className="grid grid-cols-3 gap-2">
            <div><label className="text-xs font-medium">LR</label><Input disabled={locked} value={job.lr} onChange={(e) => setJob((p) => ({ ...p, lr: e.target.value }))} /></div>
            <div><label className="text-xs font-medium">Rank</label><Input disabled={locked} value={job.rank} onChange={(e) => setJob((p) => ({ ...p, rank: e.target.value }))} /></div>
            <div><label className="text-xs font-medium">步数</label><Input disabled={locked||cfgDraft.horizonMode==='epochs'} data-testid="workflow-job-steps" value={job.steps} onChange={(e) => setJob((p) => ({ ...p, steps: e.target.value }))} /></div>
          </div>
          <label className="block text-xs">定时开始（可选）<Input type="datetime-local" value={time} onChange={e=>pickTime(e.target.value)}/></label>
          {job.relay&&<label className="block text-xs">最多接力次数<Select value={maxRelays} onChange={e=>limit(e.target.value)}>
            {[1,2,3].map(n=><option key={n} value={n}>{n}</option>)}
          </Select></label>}
          <label className="inline-flex items-center gap-2 text-xs cursor-pointer"><input type="checkbox" checked={job.relay} onChange={(e) => setJob((p) => ({ ...p, relay: e.target.checked }))} />掉卡自动接力续训</label>
          {!jobDraft?.draft.expectedAccountId && <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={autoSwitch} onChange={(e) => setAutoSwitch(e.target.checked)} />余额低于阈值时切换至可核实账号</label>}
          {native&&quoted===null?<label className="block text-xs">单项预算参考（CU）
            <Input aria-label="单项预算参考" type="number" step="any" min="0.0001" value={manualCu}
              placeholder="缺少当前配置的估算，请填写预计消耗" onChange={e=>setManualCu(e.target.value)}/>
            <span className="text-[var(--stelaxis-text-secondary)]">仅用于核对队列预算，实际消耗以算力账单为准。</span>
          </label>:quoteStatus(jobDraft, jobInputs, jobCu, Boolean(jobDs && !draftBlocked(jobDraft)))}
          <div className="flex justify-end gap-2"><Button variant="secondary" disabled={busy} onClick={guard.requestClose}>取消</Button><Button variant="primary" disabled={busy || !job.title.trim() || !jobDs || draftBlocked(jobDraft) || Boolean(jobDraft && jobCu === null)} onClick={() => void handleAddSingle()}>确认入队</Button></div>
        </div>}
      </Modal>
    </div>
  );
};

export default { Page };
