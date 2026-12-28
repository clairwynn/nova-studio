import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ModelPackMeta, ModelPackSource, ModelPackUpdate, PluginClientHost, PluginClientModule } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Modal, Skeleton, StatusDot } from '@stelaxis/ui';
import type { ModelPackReview } from './packs/packStore.js';

interface Version {
  version: string;
  commit: string | null;
  python: string;
  runtimePresent: boolean;
  missing: string[];
}
interface Props { host: PluginClientHost; pluginId: string }
type Dialog = { kind: 'git' } | { kind: 'review'; review: ModelPackReview } | { kind: 'remove'; pack: ModelPackMeta };
const quiet = { color: 'var(--stelaxis-text-secondary)' };
const labels = { image: '图像', video: '视频', edit: '编辑' };
const message = (error: unknown) => error instanceof Error ? error.message : '操作未完成';
const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

export function EnginePage({ host, pluginId }: Props) {
  const base = '/api/plugins/' + encodeURIComponent(pluginId);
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
        host.fetchJson<{ packs: ModelPackMeta[] }>(base + '/model-packs', options),
        host.fetchJson<Version>(base + '/version', options),
      ]);
      if (request.signal.aborted) return;
      setPacks(list.packs);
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
  const close = () => { if (!pending.current) setDialog(null); };
  const confirm = () => run(async () => {
    if (!dialog) return;
    if (dialog.kind === 'git') return add({ kind: 'git', pathOrUrl: url.trim(), ...(ref.trim() ? { ref: ref.trim() } : {}) });
    if (dialog.kind === 'remove') {
      await host.fetchJson(base + '/model-packs/' + encodeURIComponent(dialog.pack.id), { method: 'DELETE' });
      host.toast('success', '模型包已删除', dialog.pack.name);
    } else {
      const { meta, sha256, installationId } = dialog.review;
      await host.fetchJson(base + '/model-packs/confirm', post({ packId: meta.id, sha256, installationId, accepted: true }));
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
            {packs?.map((pack) => (
              <div key={pack.id} className="flex flex-wrap items-center justify-between gap-3 py-1">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold [overflow-wrap:anywhere]">{pack.name}</span>
                    <Badge>{pack.isBuiltin ? '内置' : '外部'}</Badge>
                    {updates.some((u) => u.packId === pack.id && u.hasUpdate) && <Badge tone="accent">有更新</Badge>}
                  </div>
                  <p style={quiet} className="mt-1 flex flex-wrap gap-x-3 text-xs tabular-nums">
                    <span>{labels[pack.modality]}</span><span>v{pack.version}</span>
                    <span>{pack.defaultHardware}</span><span>目标显存 {pack.vram.targetVramGb} GB</span>
                  </p>
                </div>
                {!pack.isBuiltin && <div className="flex gap-2">
                  <Button disabled={busy} onClick={() => void run(() => inspect(pack.id))}>来源与权限</Button>
                  <Button disabled={busy} variant="ghost" onClick={() => setDialog({ kind: 'remove', pack })}>删除</Button>
                </div>}
              </div>
            ))}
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
      <Modal dangerous open={!!dialog} closeDisabled={busy} onClose={close}
        title={dialog?.kind === 'git' ? '导入 Git 仓库' : dialog?.kind === 'remove' ? '删除模型包' : '核对模型包'}>
        <div className="space-y-4 text-sm">
          {dialog?.kind === 'git' && <>
            <label className="block">公开 HTTPS 地址<Input value={url} disabled={busy} onChange={(e) => setUrl(e.target.value)} /></label>
            <label className="block">分支、标签或提交（可选）<Input value={ref} disabled={busy} onChange={(e) => setRef(e.target.value)} /></label>
          </>}
          {dialog?.kind === 'remove' && <p className="break-words">将移除 {dialog.pack.name} 的本地适配器和清单。</p>}
          {dialog?.kind === 'review' && <Review info={dialog.review} />}
          <div className="flex justify-end gap-2">
            <Button data-stelaxis-cancel disabled={busy} onClick={close}>取消</Button>
            {dialog && (dialog.kind !== 'review' || !dialog.review.approved) &&
              <Button variant={dialog.kind === 'remove' ? 'danger' : 'primary'} onClick={() => void confirm()}
                disabled={busy || (dialog.kind === 'git' && !url.trim())}>
                {dialog.kind === 'remove' ? '确认删除' : dialog.kind === 'git' ? '导入' : '信任此版本'}
              </Button>}
          </div>
        </div>
      </Modal>
    </div>
  );
}

function Review({ info }: { info: ModelPackReview }) {
  return <>
    <p>{info.approved ? '已确认此版本。' : '外部适配器包含可执行代码。未确认来源前不能用于训练。'}</p>
    <p className="break-all">{info.meta.name}　{info.source.label}</p>
    <p style={quiet} className="break-all font-mono text-xs">SHA-256 {info.sha256}</p>
    <ul className="max-h-44 space-y-1 overflow-y-auto text-xs">
      {info.files.map((f) => <li key={f.path} className="break-all">{f.path}　{f.size} B</li>)}
    </ul>
  </>;
}

export default { Page: EnginePage } satisfies PluginClientModule;
