import React, { useEffect, useMemo, useRef, useState } from 'react';
import { version as appVersion } from '../../package.json';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { LayoutGrid, Minus, Moon, PanelLeft, PanelLeftClose, Puzzle, Search, Settings, Square, Sun, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import type { PluginClientHost, PluginDescriptor, PluginGroupSummary, SidebarNavItem } from '@stelaxis/plugin-sdk';
import { StatusDot, cn, hasActiveOverlay, hasLockedOverlay } from '@stelaxis/ui';
import { apiFetch } from '../lib/api.js';
import { closeOrHideWindow, isTauriDesktop, minimizeWindow, setCloseToTray, toggleMaximizeWindow } from '../lib/desktopBridge.js';
import { useEventStream } from '../lib/eventStream.js';
import { PluginTopbarSlot } from '../lib/pluginHost.js';
import { useSidebarIcons } from '../lib/useSidebarIcons.js';
import { resolveSidebarGroups, shortcutDestination, spotlightDestinations } from '../lib/shellNavigation.js';
import { useTheme } from '../lib/theme.js';
import { QuitGuardEntry } from './QuitGuardEntry.js';
import { ShellFeedback } from './ShellFeedback.js';
import type { Visitor } from './SidebarVisitor.js';
const SidebarVisitor = React.lazy(() => import('./SidebarVisitor.js').then(({ SidebarVisitor }) => ({ default: SidebarVisitor })));
const SpotlightModal = React.lazy(() => import('./SpotlightModal.js').then(({ SpotlightModal }) => ({ default: SpotlightModal })));
type IconCmp = React.ComponentType<{ className?: string }>;
type VisitorPress = { kind: Visitor; pointerId: number; at: number; x: number; y: number };
type VisitorSequence = { kind?: Visitor; clicks: number[]; press?: VisitorPress };

function hasVisitorSpace(nav: HTMLElement | null): boolean {
  const bottom = nav?.lastElementChild, above = bottom?.previousElementSibling;
  return Boolean(nav && bottom && above && nav.scrollHeight <= nav.clientHeight + 1
    && bottom.getBoundingClientRect().top - above.getBoundingClientRect().bottom >= 78);
}

const BDR = '1px solid var(--stelaxis-border)', SIDE = 'var(--stelaxis-sidebar)', MUTED: React.CSSProperties = { color: 'var(--stelaxis-text-muted)' }, DRAG = <div data-tauri-drag-region className="flex-1 h-full min-w-1" />, I35 = 'w-3.5 h-3.5';

export interface AppShellProps {
  plugins: PluginDescriptor[];
  pluginsLoading?: boolean;
  pluginsError?: string | null;
  groups?: PluginGroupSummary[];
  navigation?: SidebarNavItem[];
  host: PluginClientHost;
  readPluginVersion?: (id: string) => number | null | undefined;
  onScanPlugins: () => void;
  onReloadPlugin?: (pluginId: string) => void;
  children: React.ReactNode;
}

export const AppShell: React.FC<AppShellProps> = ({
  plugins, pluginsLoading, pluginsError, navigation, host, readPluginVersion, onScanPlugins, onReloadPlugin, children,
}) => {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { resolved, setMode } = useTheme();
  const { connected } = useEventStream();
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < 900);
  const [spot, setSpot] = useState(false);
  const [quit, setQuit] = useState(false);
  const qRef = useRef(false);
  const canOpen = () => !qRef.current && !hasLockedOverlay();
  const versionLabel = useRef<HTMLSpanElement>(null);
  const sidebarNav = useRef<HTMLElement>(null);
  const visitorSequence = useRef<VisitorSequence>({ clicks: [] });
  const spoken = useRef<Record<Visitor, number>>({ gemini: -1, dragon: -1 });
  const [visitorVisible, setVisitorVisible] = useState<Visitor | false>(false);
  const clearVisitorSequence = React.useCallback(() => {
    visitorSequence.current = { clicks: [] };
  }, []);
  const hideVisitor = React.useCallback(() => setVisitorVisible(false), []);
  const visitorBlocked = () => collapsed || spot || qRef.current || hasActiveOverlay() || visitorVisible;

  useEffect(() => {
    clearVisitorSequence();
    setVisitorVisible(false);
  }, [collapsed, pathname, resolved, spot, quit, clearVisitorSequence]);

  useEffect(() => {
    const onBlur = () => {
      clearVisitorSequence();
      setVisitorVisible(false);
    };
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [clearVisitorSequence]);

  useEffect(() => {
    if (!visitorVisible) return;
    const checkSpace = () => {
      if (!hasVisitorSpace(sidebarNav.current)) setVisitorVisible(false);
    };
    const nav = sidebarNav.current;
    const observer = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(checkSpace);
    if (nav) observer?.observe(nav, { childList: true, subtree: true });
    window.addEventListener('resize', checkSpace);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', checkSpace);
    };
  }, [visitorVisible]);
  const rememberVisitorPress = (event: React.PointerEvent<HTMLDivElement>) => {
    const sequence = visitorSequence.current;
    if (!event.isTrusted || event.target !== versionLabel.current || event.button !== 0 || event.buttons !== 1 || event.pointerType !== 'mouse' ||
        !event.isPrimary || event.ctrlKey || event.metaKey || event.altKey || sequence.press || visitorBlocked()) {
      clearVisitorSequence();
      return;
    }
    const kind = event.shiftKey ? 'dragon' : 'gemini';
    if (sequence.kind !== kind) sequence.clicks = [];
    sequence.kind = kind;
    sequence.press = { kind, pointerId: event.pointerId, at: event.timeStamp, x: event.clientX, y: event.clientY };
  };
  const finishVisitorPress = (event: React.PointerEvent<HTMLSpanElement>) => {
    const sequence = visitorSequence.current;
    const press = sequence.press;
    sequence.press = undefined;
    const now = event.timeStamp;
    if (!event.isTrusted || !press || press.pointerId !== event.pointerId || event.button !== 0 || event.buttons !== 0 || event.pointerType !== 'mouse' ||
        !event.isPrimary || event.ctrlKey || event.altKey || event.metaKey || (press.kind === 'dragon') !== event.shiftKey ||
        now - press.at > 500 || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6 ||
        visitorBlocked()) {
      clearVisitorSequence();
      return;
    }
    sequence.clicks = sequence.clicks.filter((time) => now - time <= 3_000);
    sequence.clicks.push(now);
    if (sequence.clicks.length === 7) {
      clearVisitorSequence();
      if (hasVisitorSpace(sidebarNav.current)) {
        spoken.current[press.kind]++;
        setVisitorVisible(press.kind);
      }
    }
  };

  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  keyHandler.current = (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat
        || (!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (key === 'k') {
      event.preventDefault();
      if (canOpen()) setSpot((current) => !current);
      return;
    }
    if (key === 's' && hasActiveOverlay()) { event.preventDefault(); return; }
    if (key !== ',' && !/^[1-6]$/.test(key)) return;
    event.preventDefault();
    if (qRef.current || hasActiveOverlay()) return;
    if (key === ',') { navigate('/settings'); return; }
    if (key === '1') { navigate('/'); return; }
    const targets = spotlightDestinations(plugins, navigation).filter(({ nav, plugin }) =>
      host.isPluginActive?.(nav.pluginId) !== false && (!readPluginVersion || readPluginVersion(nav.pluginId) === plugin.loadedAt));
    const destination = shortcutDestination(targets, key);
    if (destination) host.navigate(destination.nav.path);
  };
  const isDesk = isTauriDesktop();
  const coreSettings = useQuery({
    queryKey: ['settings'],
    queryFn: ({ signal }) => apiFetch<{ scopes: { scope: string; values: Record<string, unknown> }[] }>('/api/core/settings', { signal }),
    enabled: isDesk,
  }).data?.scopes.find((s) => s.scope === 'core')?.values;
  const closeToTray = coreSettings?.closeToTray !== false;
  useEffect(() => { if (isDesk) void setCloseToTray(closeToTray); }, [isDesk, closeToTray]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => keyHandler.current(event);
    const mq = window.matchMedia?.('(max-width: 899px)');
    const onMq = (e: MediaQueryListEvent) => setCollapsed(e.matches);
    mq?.addEventListener('change', onMq);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); mq?.removeEventListener('change', onMq); };
  }, []);
  const groups = useMemo(() => resolveSidebarGroups(plugins, navigation), [plugins, navigation]);
  const hit = (b: string) => pathname === b || pathname.startsWith(b + '/');
  const visible = groups.flatMap(g => g.items);
  const activeNav = visible.filter(n => hit(n.path)).sort((a, b) => b.path.length - a.path.length)[0];
  const own = new Set(plugins.filter(p => p.sourceType === 'builtin').map(p => p.manifest.id));
  const official = visible.filter(n => own.has(n.pluginId));
  const extensions = visible.filter(n => !own.has(n.pluginId));
  const iconFor = useSidebarIcons(extensions);
  const train = official.find(n => n.category === 'workload' && n.group === 'training');
  const dataset = official.find(n => n.category === 'dataset');
  const comfy = official.find(n => n.category === 'workload' && n.group === 'comfyui');
  const storage = official.find(n => n.category === 'storage');
  const compute = official.find(n => n.category === 'compute-provider');
  const queue = official.find(n => n.category === 'automation');
  const inCompute = !!activeNav && (activeNav === compute || activeNav === queue);
  const mainLinks: [SidebarNavItem | undefined, string, string, string][] = [
    [train, '训练', 'SlidersHorizontal', 'training'], [dataset, '数据集', 'Images', 'training'],
    [comfy, 'ComfyUI', 'Sparkles', 'comfyui'], [storage, '模型与存储', 'HardDrive', 'storage'],
    [compute ?? queue, '算力与任务', 'Cpu', 'compute'],
  ];

  const act = plugins.filter((p) => p.status === 'active');
  const top = act.filter((p) => p.manifest.contributes.topbarWidget && p.manifest.entry.client);
  const lt = resolved === 'light';
  const icb = (l: string, f: () => void, I: IconCmp, c: string, ex?: boolean) => (
    <button type="button" onClick={f} className="p-1.5 rounded-lg hover:bg-[var(--stelaxis-surface-hover)] transition-colors cursor-pointer shrink-0" title={l} aria-label={l} aria-expanded={ex}><I className={c} /></button>
  );
  const ni = (to: string, l: string, I: IconCmp, on: boolean, k?: string) => (
    <li key={k || to}>
      <Link to={to} title={collapsed ? l : undefined} aria-label={l} aria-current={on ? 'page' : undefined}
        style={{ background: on ? 'var(--stelaxis-surface-active)' : undefined, color: on ? 'var(--stelaxis-text)' : 'var(--stelaxis-text-secondary)' }}
        className={cn('flex items-center gap-2.5 rounded-[10px] transition-colors min-w-0 [scroll-margin-block:6px]', collapsed ? 'justify-center h-9 w-full max-w-[36px] mx-auto' : 'px-2.5 py-1.5 min-h-8', !on && 'hover:bg-[var(--stelaxis-surface-hover)] hover:text-[var(--stelaxis-text)]')}>
        <I className={cn('w-4 h-4 shrink-0', on && 'text-[var(--stelaxis-accent)]')} />
        {!collapsed && <span className={cn('text-[13px] min-w-0 [overflow-wrap:anywhere]', on ? 'font-semibold' : 'font-medium')}>{l}</span>}
      </Link>
    </li>
  );

  return (
    <div className="h-full w-full flex flex-col overflow-hidden select-none"
      onPointerDownCapture={rememberVisitorPress} onPointerCancelCapture={clearVisitorSequence}
      onClickCapture={(event) => { if (event.target !== versionLabel.current) clearVisitorSequence(); }}>
      <header data-tauri-drag-region style={{ background: SIDE, borderBottom: BDR }} className="h-10 px-2.5 sm:px-3 flex items-center justify-between gap-2 shrink-0 min-w-0">
        <div className="flex items-center gap-2 min-w-0 shrink-0">
          {icb(collapsed ? '展开侧边栏' : '收起侧边栏', () => setCollapsed((c) => !c), collapsed ? PanelLeft : PanelLeftClose, 'w-4 h-4', !collapsed)}
          <div data-tauri-drag-region className="flex items-center gap-2 min-w-0 pointer-events-none">
            <img src="/stelaxis.svg" width={23} height={23} className="shrink-0" alt="" draggable={false} />
            <span className="text-[13px] font-semibold tracking-tight whitespace-nowrap">Stelaxis <span className="font-normal opacity-75">候选版</span></span>
          </div>
        </div>
        {DRAG}
        <button type="button" data-open-spotlight disabled={quit} onClick={() => canOpen() && setSpot(true)} title="搜索" aria-label="搜索"
          style={{ background: 'var(--stelaxis-surface-elevated)', border: BDR, color: 'var(--stelaxis-text-secondary)' }}
          className="flex items-center justify-center sm:justify-start gap-2 h-7 w-7 sm:w-40 md:w-48 lg:w-60 sm:px-2.5 rounded-lg text-xs min-w-0 shrink hover:border-[var(--stelaxis-border-strong)] transition-colors cursor-pointer disabled:opacity-40 disabled:pointer-events-none">
          <Search className={`${I35} opacity-60 shrink-0`} />
          <span className="hidden sm:inline flex-1 text-left truncate">搜索...</span>
          <kbd className="hidden md:inline text-xs font-mono shrink-0">Ctrl K</kbd>
        </button>
        {DRAG}
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 shrink">
          {top.length > 0 && <div className="flex items-center gap-1.5 min-w-0 shrink">{top.map((p) => <PluginTopbarSlot key={p.manifest.id + '@' + p.loadedAt} pluginId={p.manifest.id} loadedAt={p.loadedAt} host={host} onReload={onReloadPlugin ? () => onReloadPlugin(p.manifest.id) : undefined} />)}</div>}
          <span className="shrink-0 whitespace-nowrap" title={connected ? '本机服务在线' : '正在重连本机服务'}>
            <StatusDot tone={connected ? 'active' : 'warning'} label={connected ? '本机在线' : '本机重连中'} />
          </span>
          {icb(lt ? '切换深色模式' : '切换浅色模式', () => setMode(lt ? 'dark' : 'light'), lt ? Moon : Sun, I35)}
          {isDesk && (
            <div style={{ borderLeft: BDR }} className="flex items-center pl-1.5 ml-0.5 gap-0.5 shrink-0">
              {([['最小化', minimizeWindow, Minus, I35, 0], ['最大化 / 还原', toggleMaximizeWindow, Square, 'w-3 h-3', 0], [closeToTray ? '最小化到托盘' : '退出', closeOrHideWindow, X, I35, 1]] as const).map(([l, fn, I, c, d]) => (
                <button key={l} type="button" onClick={() => void fn().catch(() => {})}
                  className={cn('w-7 h-7 rounded-md inline-flex items-center justify-center cursor-pointer', d ? 'hover:bg-[var(--stelaxis-danger-bg)] hover:text-[var(--stelaxis-danger-fg)]' : 'hover:bg-[var(--stelaxis-surface-hover)]')}
                  title={l} aria-label={l}><I className={c} /></button>
              ))}
            </div>
          )}
        </div>
      </header>
      <ShellFeedback connected={connected} />
      <div className="flex-1 flex min-h-0 min-w-0">
        <aside aria-label="主导航" style={{ background: SIDE, borderRight: BDR }} className={cn('flex flex-col py-3 transition-[width] motion-reduce:transition-none shrink-0 overflow-hidden', collapsed ? 'w-[56px] px-1' : 'w-[196px] lg:w-[216px] px-2.5')}>
          <nav ref={sidebarNav} className="min-h-0 flex-1 flex flex-col gap-4 overflow-y-auto px-1.5 py-1.5 [scroll-padding-block:6px]">
            <ul className="space-y-1">
              {ni('/', '总控台', LayoutGrid, pathname === '/')}
              {mainLinks.map(([item, label, icon, group], i) => ni(
                item?.path ?? '/plugins?group=' + group, label, iconFor(icon),
                i === 4 ? inCompute : !!item && activeNav === item, 'primary-' + group + '-' + i,
              ))}
            </ul>
            {extensions.length > 0 && <div>
              {!collapsed && <div className="px-2.5 mb-1.5 text-xs font-medium" style={MUTED}>扩展</div>}
              <ul className="space-y-0.5">
                {extensions.map(n => ni(n.path, n.label, iconFor(n.icon),
                  activeNav === n, n.pluginId + '-' + n.id))}
              </ul>
            </div>}
            <div className="relative mt-auto pt-3" style={{ borderTop: BDR }}>
              {!collapsed && visitorVisible && !spot && !quit && (
                <div className="absolute -inset-x-1.5 bottom-full flex justify-center pointer-events-none pb-1">
                  <React.Suspense fallback={null}><SidebarVisitor visitor={visitorVisible} index={spoken.current[visitorVisible]} onDismiss={hideVisitor} /></React.Suspense>
                </div>
              )}
              <ul className="space-y-0.5">{ni('/plugins', '插件', Puzzle, hit('/plugins'))}{ni('/settings', '设置', Settings, hit('/settings'))}</ul>
            </div>
          </nav>
          {!collapsed && (
            <div style={{ borderTop: BDR, ...MUTED }} className="pt-2.5 px-2.5 flex items-center justify-between gap-2 text-[11px]">
              <span ref={versionLabel} data-shell-version className="tabular-nums shrink-0 select-none"
                onPointerUp={finishVisitorPress} onPointerLeave={() => { if (visitorSequence.current.press) clearVisitorSequence(); }}>v{appVersion}</span>
              <Link to="/plugins" className="hover:underline tabular-nums [overflow-wrap:anywhere]">{pluginsError ? '加载失败' : pluginsLoading ? '加载中' : act.length + ' 活跃'}</Link>
            </div>
          )}
        </aside>
        <main style={{ background: 'var(--stelaxis-bg)' }} className="flex-1 min-w-0 overflow-y-auto select-text">
          {inCompute && compute && queue && <nav aria-label="算力与任务" className="flex gap-1 px-4 pt-2" style={{ borderBottom: BDR }}>
            {([compute, queue] as const).map((item, index) =>
              <Link key={item.id} to={item.path} aria-current={item === activeNav ? 'page' : undefined}
                className="px-3 py-2 text-[13px] font-medium border-b-2 hover:bg-[var(--stelaxis-surface-hover)]"
                style={{ borderColor: item === activeNav ? 'var(--stelaxis-accent)' : 'transparent' }}>
                {index ? '任务队列' : '云端算力'}
              </Link>)}
          </nav>}
          {children}
        </main>
      </div>
      {spot && <React.Suspense fallback={null}><SpotlightModal open onClose={() => setSpot(false)}
        plugins={plugins} navigation={navigation} host={host} readPluginVersion={readPluginVersion}
        onNavigate={host.navigate} onScanPlugins={onScanPlugins} /></React.Suspense>}
      <QuitGuardEntry onActiveChange={(n) => { qRef.current = n; setQuit(n); if (n) setSpot(false); }} />
    </div>
  );
};
