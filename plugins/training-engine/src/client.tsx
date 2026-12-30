import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ModelPackMeta, ModelPackSource, ModelPackUpdate, PluginClientHost, PluginClientModule } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Modal, Skeleton, StatusDot } from '@stelaxis/ui';
import type { ModelPackReview } from './packs/packStore.js';
import type {DamagedPack} from './packs/packInventory.js';
import type {ScriptTemplate} from './scriptMode/builtinTemplates.js';
import {PackReviewPanel} from './PackReviewPanel.js';
import {AuthorizedPanel,TemplatePanel} from './EngineManagementPanels.js';

interface Version {
  version: string;
  commit: string | null;
  python: string;
  runtimePresent: boolean;
  missing: string[];
}
interface Props { host: PluginClientHost; pluginId: string }
type Upgrade={candidateId:string;review:ModelPackReview;previous:{version:string;sha256:string}};
type TemplateDraft=Pick<ScriptTemplate,'id'|'name'|'description'|'scriptMode'>;
type Dialog={kind:'git'}|{kind:'review';review:ModelPackReview;upgrade?:Upgrade}|{kind:'remove';pack:ModelPackMeta}|
  {kind:'isolate';pack:DamagedPack}|{kind:'recover';pack:DamagedPack;source:ModelPackSource};
const trustLabel={builtin:'内置',approved:'已批准',pending:'待确认'};
const quiet = { color: 'var(--stelaxis-text-secondary)' };
const labels = { image: '图像', video: '视频', edit: '编辑' };
const message = (error: unknown) => error instanceof Error ? error.message : '操作未完成';
const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

export function EnginePage({ host, pluginId }: Props) {
  const base = '/api/plugins/' + encodeURIComponent(pluginId);
  const [damaged,setDamaged]=useState<DamagedPack[]>([]);
  const [template,setTemplate]=useState<{id:number;draft:TemplateDraft}>();
  const [packs, setPacks] = useState<ModelPackMeta[]>();
  const [version, setVersion] = useState<Version>();
  const [updates, setUpdates] = useState<ModelPackUpdate[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [url, setUrl] = useState('');
  const [ref, setRef] = useState('');
  const pending = useRef(false);
  const latest = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    latest.current?.abort();
    const request = new AbortController();
    latest.current = request;
    const options = { signal: request.signal };
    try {
      const [list, info] = await Promise.all([
        host.fetchJson<{ packs: ModelPackMeta[];damagedPacks?:DamagedPack[] }>(base + '/model-packs', options),
        host.fetchJson<Version>(base + '/version', options),
      ]);
      if (request.signal.aborted) return;
      setPacks(list.packs);setDamaged(list.damagedPacks??[]);
      setVersion(info);
      setError('');
    } catch (e) { if (!request.signal.aborted) setError(message(e)); }
  }, [host, base]);
  useEffect(() => {
    void refresh();
    const stop = host.subscribe((event) => {
      if (event.type !== 'train.model_pack.changed') return;
      setUpdates([]);
      void refresh();
    });
    return () => { latest.current?.abort(); stop(); };
  }, [host, refresh]);

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try { await action(); }
    catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError')) host.toast('error', '操作未完成', message(e));
    } finally { pending.current = false; setBusy(false); }
  }
  async function inspect(id: string) {
    const review = await host.fetchJson<ModelPackReview>(base + '/model-packs/' + encodeURIComponent(id) + '/review');
    setDialog({ kind: 'review', review });
  }
  async function add(source: ModelPackSource) {
    const { pack } = await host.fetchJson<{ pack: ModelPackMeta }>(base + '/model-packs/import', post(source));
    setUrl('');
    setRef('');
    setDialog(null);
    await refresh();
    await inspect(pack.id);
  }
  const pick = (kind: 'local_dir' | 'zip') => run(async () => {
    const source = kind === 'zip' ? await host.pickFile({ title: '选择模型包', extensions: ['zip'] })
      : await host.pickDirectory('选择含有 pack.json 的目录');
    if (source) await add({ kind, pathOrUrl: source });
  });
  const checkUpdates = () => run(async () => {
    const { updates } = await host.fetchJson<{ updates: ModelPackUpdate[] }>(base + '/model-packs/check-updates');
    setUpdates(updates);
    const total = updates.filter((u) => u.hasUpdate).length;
    host.toast('info', total ? total + ' 个模型包有更新' : updates.length ? '未发现更新' : '没有可检查的仓库');
  });
  async function stage(id:string,kind?:'zip'|'local_dir'){
    const pathOrUrl=kind==='zip'?await host.pickFile({title:'选择新版 ZIP',extensions:['zip']}):
      kind?await host.pickDirectory('选择含有新版 pack.json 的目录'):undefined;
    if(kind&&!pathOrUrl)return;
    const update=await host.fetchJson<Upgrade>(base+'/model-packs/'+encodeURIComponent(id)+'/upgrade',
      post({action:'stage',source:kind?{kind,pathOrUrl}:undefined}));
    setDialog({kind:'review',review:update.review,upgrade:update});
  }
  const close=()=>{
    if(pending.current)return;
    if(dialog?.kind==='review'&&dialog.upgrade)void host.fetchJson(
      base+'/model-packs/upgrade/'+dialog.upgrade.candidateId,{method:'DELETE'}).catch(()=>{});
    setDialog(null);
  };
  const revoke=(review:ModelPackReview)=>run(async()=>{
    const {installationId,sha256}=review;
    await host.fetchJson(base+'/model-packs/'+encodeURIComponent(review.meta.id)+'/revoke',post({installationId,sha256}));
    await refresh();await inspect(review.meta.id);
  });
  const copyTemplate=(id:string)=>run(async()=>{
    const result=await host.fetchJson<{template:TemplateDraft}>(base+'/model-packs/'+encodeURIComponent(id)+'/template');
    setTemplate({id:Date.now(),draft:result.template});setDialog(null);
  });
  const confirm = () => run(async () => {
    if (!dialog) return;
    if (dialog.kind === 'git') return add({ kind: 'git', pathOrUrl: url.trim(), ...(ref.trim() ? { ref: ref.trim() } : {}) });
    if(dialog.kind==='recover'){
      const {pack}=await host.fetchJson<{pack:ModelPackMeta}>(base+'/model-packs/'+encodeURIComponent(dialog.pack.id)+'/recover',
        post({fingerprint:dialog.pack.fingerprint,source:dialog.source}));
      await refresh();await inspect(pack.id);return;
    }
    if(dialog.kind==='isolate'){
      await host.fetchJson(base+'/model-packs/'+encodeURIComponent(dialog.pack.id)+'/isolate',post({fingerprint:dialog.pack.fingerprint}));
      host.toast('success','已移出损坏模型包');
    }else if (dialog.kind === 'remove') {
      await host.fetchJson(base + '/model-packs/' + encodeURIComponent(dialog.pack.id), { method: 'DELETE' });
      host.toast('success', '模型包已删除', dialog.pack.name);
    } else {
      const { meta, sha256, installationId } = dialog.review;
      const approval={packId:meta.id,sha256,installationId,accepted:true};
      if(dialog.upgrade)await host.fetchJson(base+'/model-packs/'+encodeURIComponent(meta.id)+'/upgrade',
        post({action:'commit',candidateId:dialog.upgrade.candidateId,approval}));
      else await host.fetchJson(base+'/model-packs/confirm',post(approval));
      host.toast('success', '已确认当前版本', meta.name);
    }
    setDialog(null);
    await refresh();
  });

  return (
    <div className="mx-auto max-w-5xl space-y-5 px-5 py-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight">训练引擎</h1>
        <Button disabled={busy} onClick={() => void checkUpdates()}>检查更新</Button>
      </header>
      <Card elevated>
        <CardHeader className="flex-wrap">
          <CardTitle>模型包</CardTitle>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => void pick('local_dir')}>选择目录</Button>
            <Button disabled={busy} onClick={() => void pick('zip')}>导入 ZIP</Button>
            <Button disabled={busy} variant="primary" onClick={() => setDialog({ kind: 'git' })}>Git 仓库</Button>
          </div>
        </CardHeader>
        <CardContent>
          {error && <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 text-sm">
            <span>{error}</span><Button onClick={() => void refresh()}>重试</Button>
          </div>}
          {!packs && !error && <Skeleton lines={4} label="正在读取模型包" />}
          {packs?.length === 0 && <EmptyState title="暂无模型包" description="导入包含清单和适配器的目录或压缩包。" />}
          <div className="space-y-3">
            {packs?.map((pack) => { const update=updates.find(row=>row.packId===pack.id); return (
              <div key={pack.id} className="flex flex-wrap items-center justify-between gap-3 py-1">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold [overflow-wrap:anywhere]">{pack.name}</span>
                    <Badge>{trustLabel[pack.trust??(pack.isBuiltin?'builtin':'pending')]}</Badge>
                    {(pack.execution??(pack.inspectionFamily?'adapter':'catalog'))==='catalog'?<Badge>仅目录</Badge>:null}
                    {update?.hasUpdate?<Badge tone="accent">有更新</Badge>:null}
                  </div>
                  <p style={quiet} className="mt-1 flex flex-wrap gap-x-3 text-xs tabular-nums">
                    <span>{pack.family}</span><span>{labels[pack.modality]}</span><span>v{pack.version}</span>
                    {update?.commitUrl&&update.latestRef?<a href={update.commitUrl} target="_blank" rel="noopener noreferrer">{update.latestRef.slice(0,12)}</a>:null}
                    {update?.error?<span>{update.error.message}</span>:null}
                    <span>{pack.defaultHardware}</span><span>目标显存 {pack.vram.targetVramGb} GB</span>
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy} onClick={()=>void run(()=>inspect(pack.id))}>{pack.isBuiltin?'组件与 README':'来源与权限'}</Button>
                  {!pack.isBuiltin?<><Button disabled={busy} variant="ghost" onClick={()=>setDialog({kind:'remove',pack})}>删除</Button>
                    {update?.hasUpdate?<Button disabled={busy} onClick={()=>void run(()=>stage(pack.id))}>升级</Button>:null}
                    <details><summary className="cursor-pointer text-xs">本地升级</summary><div className="flex gap-1 pt-1">
                      <Button size="sm" disabled={busy} onClick={()=>void run(()=>stage(pack.id,'zip'))}>新版 ZIP</Button>
                      <Button size="sm" disabled={busy} onClick={()=>void run(()=>stage(pack.id,'local_dir'))}>新版目录</Button>
                    </div></details></>:null}
                </div>
              </div>
            );})}
          </div>
        </CardContent>
      </Card>
      {version && <Card>
        <CardHeader><CardTitle>当前版本</CardTitle><Badge>v{version.version}</Badge></CardHeader>
        <CardContent className="flex flex-wrap items-center gap-4 text-sm tabular-nums">
          <StatusDot tone={version.runtimePresent ? 'active' : 'warning'} label={version.runtimePresent ? '源码齐全' : '运行模块缺失'} />
          <span>Python {version.python}</span>
          {version.commit && <code title={version.commit}>{version.commit.slice(0, 12)}</code>}
          {!!version.missing.length && <span style={quiet}>{version.missing.join('、')}</span>}
        </CardContent>
      </Card>}
      <TemplatePanel host={host} base={base} imported={template}/>
      <details className="rounded-lg border border-[var(--stelaxis-border)] p-4">
        <summary className="cursor-pointer font-medium">损坏包 · {damaged.length}</summary>
        {damaged.length?damaged.map(pack=><div key={pack.path} className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <Badge tone="danger">损坏</Badge><span>{pack.id} · {pack.message}</span><code className="break-all">{pack.path}</code>
          {pack.removable?<Button size="sm" variant="ghost" disabled={busy} onClick={()=>setDialog({kind:'isolate',pack})}>移出列表</Button>:null}
          {pack.removable?<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void run(async()=>{
            const file=await host.pickFile({title:'选择有效的同名模型包',extensions:['zip']});
            if(file)setDialog({kind:'recover',pack,source:{kind:'zip',pathOrUrl:file}});
          })}>重新导入 ZIP</Button>:null}
          {pack.removable?<Button size="sm" variant="ghost" disabled={busy} onClick={()=>void run(async()=>{
            const dir=await host.pickDirectory('选择有效的同名模型包目录');
            if(dir)setDialog({kind:'recover',pack,source:{kind:'local_dir',pathOrUrl:dir}});
          })}>重新导入目录</Button>:null}
        </div>):<p className="mt-2 text-xs opacity-70">未发现损坏包。</p>}
      </details>
      <AuthorizedPanel host={host} base={base} packNames={packs?.filter(p=>p.trust==='approved'&&p.execution==='adapter').map(p=>p.name)??[]}/>
      <Modal dangerous open={!!dialog} closeDisabled={busy} onClose={close}
        title={dialog?.kind === 'git' ? '导入 Git 仓库' : dialog?.kind === 'remove' ? '删除模型包' : dialog?.kind==='isolate'?'移出损坏包':dialog?.kind==='recover'?'重新导入模型包':'核对模型包'}>
        <div className="space-y-4 text-sm">
          {dialog?.kind === 'git' && <>
            <label className="block">公开 HTTPS 地址<Input value={url} disabled={busy} onChange={(e) => setUrl(e.target.value)} /></label>
            <label className="block">分支、标签或提交（可选）<Input value={ref} disabled={busy} onChange={(e) => setRef(e.target.value)} /></label>
          </>}
          {dialog?.kind === 'remove' && <p className="break-words">将移除 {dialog.pack.name} 的本地适配器和清单。</p>}
          {dialog?.kind==='recover'?<p>校验同名新包后保留旧文件并切换，使用前需要重新审核。</p>:null}
          {dialog?.kind==='isolate'?<p>将 {dialog.pack.id} 移至受管隔离目录，保留原文件。</p>:null}
          {dialog?.kind==='review'&&dialog.upgrade?<div className="text-xs break-all">
            <p>已安装 v{dialog.upgrade.previous.version} · {dialog.upgrade.previous.sha256}</p>
            <p>升级后沿用包 ID，已有训练证明需重新核验。</p>
          </div>:null}
          {dialog?.kind==='review'?<PackReviewPanel key={dialog.review.installationId} info={dialog.review}
            host={host} base={base} candidateId={dialog.upgrade?.candidateId}/>:null}
          <div className="flex justify-end gap-2">
            <Button data-stelaxis-cancel disabled={busy} onClick={close}>取消</Button>
            {dialog?.kind==='review'&&dialog.review.approved&&!dialog.review.meta.isBuiltin?
              <Button variant="danger" disabled={busy} onClick={()=>void revoke(dialog.review)}>撤销信任</Button>:null}
            {dialog?.kind==='review'&&!dialog.upgrade&&dialog.review.meta.templateFile?
              <Button variant="secondary" disabled={busy} onClick={()=>void copyTemplate(dialog.review.meta.id)}>导出脚本模板</Button>:null}
            {dialog && (dialog.kind !== 'review' || !dialog.review.approved) &&
              <Button variant={dialog.kind === 'remove' ? 'danger' : 'primary'} onClick={() => void confirm()}
                disabled={busy || (dialog.kind === 'git' && !url.trim())}>
                {dialog.kind==='recover'?'确认重新导入':dialog.kind==='isolate'?'确认移出':dialog.kind==='remove'?'确认删除':dialog.kind==='git'?'导入':dialog.upgrade?'信任并升级':'信任此版本'}
              </Button>}
          </div>
        </div>
      </Modal>
    </div>
  );
}

export default { Page: EnginePage } satisfies PluginClientModule;
