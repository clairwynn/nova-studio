import React, { useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AlertTriangle, Download, FolderPlus, Link2, RefreshCw, Trash2, Upload } from 'lucide-react';
import type { PluginDescriptor, PluginGroupSummary } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, EmptyState, InfoTooltip, Modal, SegmentedControl, StatusDot, Switch } from '@stelaxis/ui';
import { ApiError, apiFetch, downloadPluginDiagnostics } from '../lib/api.js';
import { pickDirectory } from '../lib/desktopBridge.js';
import {
  PLUGIN_FILTER_GROUP_ORDER, PLUGIN_GROUP_LABELS, resolvePluginGroupFallback,
  resolvePluginGroupsWithFallback, summarizeDescription,
  type PluginCompatibility,
} from '../lib/hostDiscovery.js';
import { useToast } from '../lib/toast.js';

type PluginAction = 'enable' | 'disable' | 'reload' | 'uninstall';
interface ActiveRunSummary { id: string; title: string; status: string; }
type ForceState = [string, 'disable' | 'uninstall' | 'reload', ActiveRunSummary[], HTMLElement | null];
type PackageTarget = Pick<PluginDescriptor['manifest'], 'id' | 'name' | 'version'>;
export interface PluginsPageProps {
  plugins: PluginDescriptor[];
  groups?: PluginGroupSummary[];
  compatibility?: Readonly<Record<string, PluginCompatibility>>;
  pluginsLoading?: boolean;
  pluginsError?: string | null;
  onRefresh: () => void;
}

const VERBS: Readonly<Record<PluginAction, string>> = { enable: '启用', disable: '停用', reload: '重载', uninstall: '卸载' };
const S_SEC: React.CSSProperties = { color: 'var(--stelaxis-text-secondary)' };
const IC = 'w-3.5 h-3.5';

export const PluginsPage: React.FC<PluginsPageProps> = ({ plugins, groups, compatibility, pluginsLoading, pluginsError, onRefresh }) => {
  const { toast } = useToast();
  const [sp, setSp] = useSearchParams();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [uninstall, setUninstall] = useState<[string, string] | null>(null);
  const [force, setForce] = useState<ForceState | null>(null);
  const busyRef = useRef(false);
  const zipRef = useRef<HTMLInputElement>(null);
  const packageTarget = useRef<PackageTarget | undefined>(undefined);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [upload, setUpload] = useState<{ file: File; target?: PackageTarget } | null>(null);

  const resolved = resolvePluginGroupsWithFallback(plugins, groups);
  const grpBy = (id: string | null) => resolved.find((g) => g.id === id);
  const selectedGroup = grpBy(sp.get('group'));
  const filter = selectedGroup ? selectedGroup.id : 'all';
  const busy = busyId !== null;
  const setFilter = (g: string) => setSp(g === 'all' ? {} : { group: g }, { replace: true });
  const filterOptions = [
    { value: 'all', label: '全部' },
    ...PLUGIN_FILTER_GROUP_ORDER
      .filter((id) => id !== 'system' || filter === 'system' || grpBy('system')!.plugins.length)
      .map((id) => ({ value: id, label: PLUGIN_GROUP_LABELS[id] })),
  ];

  const filtered = selectedGroup ? selectedGroup.plugins : plugins;
  const selectedDeps = selectedGroup ? selectedGroup.dependencies : [];
  const empty = !plugins.length;
  const err = pluginsError || null;
  const loading = empty && !err && !!pluginsLoading;

  const run = async (id: string, verb: string, fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    if (id) setBusyId(id);
    try { await fn(); } catch (e) { toast('error', `${verb}失败`, e instanceof Error ? e.message : String(e)); }
    finally { busyRef.current = false; setBusyId(null); }
  };

  const post = <T,>(path: string, body: BodyInit = '{}', headers?: HeadersInit) =>
    apiFetch<T>(`/api/core/plugins/${path}`, { method: 'POST', body, headers });

  const done = (verb: string, detail: string, p?: PluginDescriptor, subject?: string) => {
    if (p && p.status === 'error') {
      const reason = p.lastError ? detail + ' · ' + p.lastError : detail;
      toast('error', verb + '激活失败', reason, subject);
    } else toast('success', '已' + verb, detail, subject);
    onRefresh();
  };

  const doInstall = (file?: File, target?: PackageTarget) => {
    const verb = target ? '更新' : file ? '导入' : '安装';
    return run(file ? 'i' : '', verb, async () => {
      const dir = file ? '' : await pickDirectory();
      if (!file && !dir) return;
      setUploadError(null);
      setBusyId('i');
      const query = target ? '?' + new URLSearchParams({ expectedPluginId: target.id, expectedVersion: target.version }) : '';
      try {
        const { plugin, upgrade } = await post<{ plugin: PluginDescriptor; upgrade?: object }>(
          file ? 'install-zip' + query : 'install-folder',
          file ? await file.arrayBuffer() : JSON.stringify({ folderPath: dir }),
          file ? { 'Content-Type': 'application/zip' } : undefined,
        );
        done(upgrade ? '更新' : verb, `${plugin.manifest.name} v${plugin.manifest.version}`, plugin);
        setUpload(null);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'PLUGIN_UPGRADE_ROLLED_BACK') {
          toast('error', '更新失败，已恢复旧版', error.message);
          setUpload(null);
          onRefresh();
        } else if (file) {
          setUploadError(error instanceof Error ? error.message : String(error));
        } else throw error;
      }
    });
  };

  const pickZip = (target?: PackageTarget) => { packageTarget.current = target; zipRef.current?.click(); };

  const exportDiagnostics = (id: string) => run(id, '导出', () => downloadPluginDiagnostics(id));

  const act = (id: string, action: PluginAction, forced?: boolean) => {
    const doc = globalThis.document;
    const el = !forced && doc ? (doc.activeElement as HTMLElement | null) : null;
    return run(id, VERBS[action], async () => {
      try {
        const { plugin } = await post<{ plugin?: PluginDescriptor }>(`${encodeURIComponent(id)}/${action}`, forced ? '{"force":true}' : undefined);
        const name = plugin?.manifest.name || plugins.find((item) => item.manifest.id === id)?.manifest.name || '插件';
        done(VERBS[action], name, plugin, 'plugin:' + id);
      } catch (e) {
        if (!forced && (action === 'disable' || action === 'uninstall' || action === 'reload') && e instanceof ApiError && e.status === 409 && e.code === 'PLUGIN_IN_USE') {
          const runs = e.payload && (e.payload as { activeRuns?: ActiveRunSummary[] }).activeRuns;
          setForce([id, action, Array.isArray(runs) ? runs : [], el]);
        } else throw e;
      }
    });
  };

  const btn = (label: string, Icon: typeof RefreshCw, onClick: () => void, variant?: 'primary' | 'ghost', disabled = busy) => (
    <Button variant={variant} size={variant === 'ghost' ? 'sm' : undefined} disabled={disabled} onClick={onClick}>
      <Icon className={IC} />{label}
    </Button>
  );

  const notice = (color: string, text: React.ReactNode) => (
    <Card role="alert" style={{ borderColor: color, color }} className="p-3 text-xs flex items-center gap-2 min-w-0">
      <AlertTriangle className={`${IC} shrink-0`} /><span className="break-words min-w-0">{text}</span>
    </Card>
  );

  const confirmBox = (cancel: () => void, id: string, action: PluginAction, label: string, forced: boolean, ...body: React.ReactNode[]) => (
    <div className="space-y-3">
      {body}
      <div className="flex justify-end gap-2">
        <Button data-stelaxis-cancel disabled={busy} onClick={cancel}>取消</Button>
        {action !== 'reload' && <Button variant="danger" disabled={busy} onClick={async () => {
          if (busyRef.current) return;
          await act(id, action, forced);
          cancel();
        }}>{label}</Button>}
      </div>
    </div>
  );

  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      {btn('扫描', RefreshCw, () => run('s', '扫描', async () => done('扫描', `共 ${(await post<{ plugins: PluginDescriptor[] }>('scan')).plugins.length} 个插件`)))}
      {btn('从目录安装', FolderPlus, () => doInstall())}
      {btn('导入 .zip', Upload, () => pickZip(), 'primary')}
    </div>
  );

  const closeForce = () => {
    const el = force && force[3];
    const doc = globalThis.document;
    setForce(null);
    if (el && doc) setTimeout(() => {
      if (el.isConnected && (!doc.activeElement || doc.activeElement === doc.body)) el.focus();
    });
  };
  const forceLabel = force ? `强制${VERBS[force[1]]}` : '';

  return (
    <div className="max-w-6xl min-w-0 mx-auto px-4 sm:px-6 py-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-[22px] font-semibold tracking-tight">插件中心</h1>
        <input ref={zipRef} type="file" accept=".zip" className="hidden" onChange={(e) => {
          const f = e.target.files && e.target.files[0];
          e.target.value = '';
          const target = packageTarget.current;
          packageTarget.current = undefined;
          if (f) { setUploadError(null); setUpload({ file: f, target }); }
        }} />
        {actions}
      </div>
      <p className="text-xs" style={S_SEC}>本地插件会运行代码，请只安装你信任的来源。</p>
      <SegmentedControl value={filter} onChange={setFilter} options={filterOptions} className="flex-wrap max-w-full" />
      {!err && !loading && selectedDeps.length > 0 && (
        <Card className="p-3 text-xs flex flex-wrap items-center gap-2 min-w-0">
          <span className="flex items-center gap-1.5 shrink-0" style={S_SEC}>
            <Link2 className={IC} />{selectedDeps.every((d) => d.optional) ? '可选' : '分组'}依赖
          </span>
          {selectedDeps.map(({ group: g, satisfied: ok, activeProviders: ap }) => (
            <button key={g} type="button" onClick={() => setFilter(g)} className="cursor-pointer">
              <Badge className="tabular-nums" tone={ok ? 'success' : 'neutral'}>
                <StatusDot tone={ok ? 'active' : 'idle'} />{PLUGIN_GROUP_LABELS[g]} {ok ? `${ap.length} 就绪` : '未启用'}
              </Badge>
            </button>
          ))}
        </Card>
      )}
      {err || loading || !filtered.length ? (
        <Card elevated>
          {loading ? (
            <div className="py-8 text-center text-xs" style={S_SEC}>加载中...</div>
          ) : (
            <EmptyState
              title={err ? '加载失败' : `暂无${empty ? '' : PLUGIN_GROUP_LABELS[selectedGroup!.id]}插件`}
              description={err || (empty ? '扫描或导入插件' : '切换分组查看')}
              action={err ? <Button variant="primary" onClick={onRefresh}>重试</Button> : empty ? actions : <Button onClick={() => setFilter('all')}>查看全部</Button>}
            />
          )}
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filtered.map((p) => {
            const { id, name, version, apiVersion = '1', description, permissions: perms = [] } = p.manifest;
            const grp = selectedGroup || resolved.find((g) => g.pluginIds.includes(id)) || grpBy(resolvePluginGroupFallback(p.manifest))!;
            const gDeps = grp.dependencies;
            const desc = summarizeDescription(description, 18);
            const isUser = p.sourceType === 'user';
            const support = compatibility?.[id];
            const meta = perms.length ? `· ${perms.length} 权限` : gDeps.length ? '· 依赖' : '';
            return (
              <Card key={id} data-testid={`plugin-manager-${id}`} elevated className="p-4 space-y-3 min-w-0">
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <StatusDot tone={p.status === 'disabled' ? 'idle' : p.status} />
                    <span className="text-[15px] font-semibold min-w-0 [overflow-wrap:anywhere]">{name}</span>
                    <Badge className="tabular-nums">v{version}</Badge>
                    <Badge tone={isUser ? 'accent' : 'neutral'}>{isUser ? '外部' : '内置'}</Badge>
                    <Badge tone={apiVersion === '1' ? 'neutral' : 'success'}>{apiVersion === '1' ? '兼容 v1' : `接口 v${apiVersion}`}</Badge>
                    {support?.settings === 'migration-pending' && <Badge tone="warning">设置待迁移</Badge>}
                    {support?.settings === 'newer-settings' && <Badge tone="warning">设置版本较新</Badge>}
                  </div>
                  <Switch ariaLabel={`启停 ${name}`} checked={p.enabled} disabled={busy} onChange={(next) => act(id, next ? 'enable' : 'disable')} />
                </div>
                <div className="flex items-center gap-1.5 min-w-0">
                  <p className="text-xs truncate min-w-0" style={S_SEC}>{desc.short || '暂无说明'}</p>
                  {desc.truncated && <InfoTooltip content={desc.full} label={`${name}说明`} />}
                </div>
                {p.lastError && notice('var(--stelaxis-red)', p.lastError)}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 min-w-0" style={{ borderTop: '1px solid var(--stelaxis-border)' }}>
                  <div className="flex items-center gap-1.5 min-w-0 text-xs" style={S_SEC}>
                    <span className="truncate">{PLUGIN_GROUP_LABELS[grp.id]}</span>
                    {meta && <span className="tabular-nums shrink-0">{meta}</span>}
                    {meta && <InfoTooltip label={`${name}依赖`} content={
                      id
                      + (perms.length ? ` · 权限：${perms.join(', ')}` : '')
                      + (gDeps.length ? ` · 依赖：${gDeps.map((d) => `${PLUGIN_GROUP_LABELS[d.group]}(${d.satisfied ? '就绪' : '未启用'})`).join(', ')}` : '')
                    } />}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {isUser && btn('导出诊断', Download, () => exportDiagnostics(id), 'ghost')}
                    {isUser && btn('更新插件', Upload, () => pickZip({ id, name, version }), 'ghost')}
                    {btn('热重载', RefreshCw, () => act(id, 'reload'), 'ghost', busy || !p.enabled)}
                    {isUser && btn('卸载', Trash2, () => setUninstall([id, name]), 'ghost')}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
      <Modal dangerous open={!!upload} closeDisabled={busyId !== null} title={upload?.target ? '确认更新' : '确认导入'} onClose={() => setUpload(null)}>
        {upload && <div className="space-y-3">
          {uploadError && <p role="alert" className="text-sm text-[var(--stelaxis-danger-fg)] [overflow-wrap:anywhere]">{uploadError}</p>}
          {upload.target && <p className="text-sm [overflow-wrap:anywhere]">更新 {upload.target.name} v{upload.target.version}</p>}
          <p className="text-xs [overflow-wrap:anywhere]" style={S_SEC}>{upload.file.name}。确认来源可信后再继续。</p>
          <div className="flex justify-end gap-2">
            <Button data-stelaxis-cancel disabled={busy} onClick={() => setUpload(null)}>取消</Button>
            <Button variant="primary" disabled={busy} onClick={() => doInstall(upload.file, upload.target)}>
              {upload.target ? '确认更新' : '确认导入'}
            </Button>
          </div>
        </div>}
      </Modal>
      <Modal dangerous open={!!force} closeDisabled={busyId !== null} onClose={closeForce} title={force?.[1] === 'reload' ? '暂时无法重载' : `确认${forceLabel}？`}>
        {force && confirmBox(
          closeForce, force[0], force[1], `仍要${forceLabel}`, true,
          notice('var(--stelaxis-amber)', `${force[2].length} 个活跃任务占用 ${force[0]}，${force[1] === 'reload' ? '任务结束后可重载' : '强制将中断'}`),
          <div className="space-y-2 max-h-40 overflow-y-auto">
            {force[2].map((r) => (
              <Card key={r.id} className="p-3 text-xs flex items-center justify-between gap-2 min-w-0">
                <span className="min-w-0 [overflow-wrap:anywhere]">{r.title}</span><Badge tone="warning">{r.status}</Badge>
              </Card>
            ))}
          </div>,
        )}
      </Modal>
      <Modal dangerous open={!!uninstall} title="确认卸载？" closeDisabled={busyId !== null} onClose={() => setUninstall(null)}>
        {uninstall && confirmBox(
          () => setUninstall(null), uninstall[0], 'uninstall', '确认卸载', false,
          <p className="text-xs break-words" style={S_SEC}>卸载 {uninstall[1]} ({uninstall[0]}) 将删除目录与数据</p>,
        )}
      </Modal>
    </div>
  );
};
