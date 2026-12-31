import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Save } from 'lucide-react';
import type { PluginDiagnosticItem, SettingsField } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, hasActiveOverlay, InfoTooltip, SchemaForm, Skeleton } from '@stelaxis/ui';
import { apiFetch } from '../lib/api.js';
import { backgroundNotificationsEnabled, isTauriDesktop, pickDirectory, pickFile, setBackgroundNotifications } from '../lib/desktopBridge.js';
import { useTheme } from '../lib/theme.js';
import { useToast } from '../lib/toast.js';

type Dict = Record<string, unknown>;
type NumMap = Record<string, number>;
interface SettingsScope {
  scope: string;
  title: string;
  description: string;
  pluginStatus?: 'active' | 'disabled' | 'error';
  fields: SettingsField[];
  values: Dict;
}

const REDACTED = '__REDACTED__';
const KEY = ['settings'] as const;
const API = '/api/core/';
const RED = 'var(--stelaxis-red)';
const SEC = 'var(--stelaxis-text-secondary)';
const isSec = (s: SettingsScope, k: string) => s.fields.some((f) => f.key === k && (f.secret || f.type === 'password'));
const matchesSaved = (s: SettingsScope, key: string, value: unknown, saved: Dict) => {
  const field = s.fields.find((f) => f.key === key);
  if (!field || field.secret || field.type === 'password') return false;
  const base = saved[key] === undefined ? field.defaultValue : saved[key];
  if (field.type === 'boolean') return value === Boolean(base);
  if (field.type === 'number') return typeof value !== 'string' && value === (base ?? null);
  return value === String(base ?? '');
};
const errOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const collectErrors = (fields: SettingsField[], vals: Dict, dirty?: Dict): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = vals[f.key], t = typeof v;
    if (f.type === 'number' && !f.secret && v != null && (t !== 'string' || (v as string).trim())) {
      // Only incomplete or malformed numeric edits arrive as text. A valid edit
      // is a number (or null for a cleared field), even for scientific notation.
      if (typeof dirty?.[f.key] === 'string') { out[f.key] = '请输入完整的数字'; continue; }
      const n = t === 'number' || t === 'string' ? +(v as number | string) : NaN;
      if (!isFinite(n)) out[f.key] = '无效数字';
      else if (Math.abs(n) > 9007199254740991) out[f.key] = '数值超限';
    }
  }
  return out;
};

const patchRec = <T,>(p: Record<string, T>, k: string, v?: T) => {
  if (!v && !(k in p)) return p;
  const c = { ...p };
  if (v) c[k] = v;
  else delete c[k];
  return c;
};

export const SettingsPage: React.FC<{ children?:React.ReactNode }> = ({ children }) => {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { setMode } = useTheme();
  const q = useQuery({ queryKey: KEY, queryFn: () => apiFetch<{ scopes: SettingsScope[] }>(`${API}settings`) });
  const [dirtyKeys, setDirtyKeys] = useState<Record<string, Dict>>({});
  const [savingScopes, setSavingScopes] = useState<ReadonlySet<string>>(() => new Set<string>());
  const focusedScope = useRef<string>('');
  const [scopeErrors, setScopeErrors] = useState<Record<string, string>>({});
  const [checks, setChecks] = useState<PluginDiagnosticItem[] | null>(null);
  const [checking, setChecking] = useState(false);
  // Only hold ordinary edits made during a save, to compare them with its returned snapshot.
  const savingRef = useRef(new Map<string, Map<string, unknown>>());
  const seqRef = useRef<Record<string, NumMap>>({});
  const verRef = useRef(0);

  const setErr = (id: string, msg?: string) => setScopeErrors((p) => patchRec(p, id, msg));
  const setDirty = (id: string, fn: (d: Dict) => void) =>
    setDirtyKeys((p) => {
      const d = { ...p[id] };
      fn(d);
      return patchRec(p, id, Object.keys(d).length ? d : undefined);
    });
  const setSave = (id: string, busy: boolean) => {
    if (busy) savingRef.current.set(id, new Map());
    else savingRef.current.delete(id);
    setSavingScopes(new Set(savingRef.current.keys()));
  };

  const onField = (s: SettingsScope, k: string, v: unknown) => {
    const id = s.scope, sv = s.values[k], saving = savingRef.current.get(id), sec = isSec(s, k), sameR = sv === REDACTED && v === REDACTED;
    const dm = (seqRef.current[id] ??= {});
    if (sec && saving && sameR && dirtyKeys[id]?.[k] === '') return;
    if (!sec) saving?.set(k, v);
    const rev = sec
      ? sameR || (sv !== REDACTED && v === '')
      : !saving && matchesSaved(s, k, v, s.values);
    if (rev) delete dm[k];
    else dm[k] = ++verRef.current;
    setDirty(id, (d) => { if (rev) delete d[k]; else d[k] = v; });
    setErr(id);
  };

  const onSave = async (s: SettingsScope, draft: Dict, errs: Record<string, string>) => {
    if (savingRef.current.has(s.scope)) return;
    const id = s.scope, bad = s.fields.find((f) => errs[f.key]);
    const fail = (msg: string) => { setErr(id, msg); };
    if (bad) return fail(`${bad.label}：${errs[bad.key]}`);
    setSave(id, true);
    setErr(id);
    try {
      const dm = (seqRef.current[id] ??= {}), payload: Dict = {}, sent: NumMap = {};
      for (const k in dm) if (!isSec(s, k) || draft[k] !== REDACTED) { payload[k] = draft[k]; sent[k] = dm[k]!; }
      const { values: sv } = await apiFetch<{ values?: Dict }>(`${API}settings/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
      const t = payload.theme;
      if (id === 'core' && (t === 'light' || t === 'dark' || t === 'system')) setMode(t, false);
      if (sv) await qc.cancelQueries?.({ queryKey: KEY });
      for (const k in sent) if (dm[k] === sent[k]) delete dm[k];
      if (sv) {
        for (const [k, value] of savingRef.current.get(id) ?? []) {
          if (matchesSaved(s, k, value, sv)) delete dm[k];
        }
      }
      setDirty(id, (d) => { for (const k in d) if (!dm[k]) delete d[k]; });
      if (sv) qc.setQueryData<{ scopes: SettingsScope[] }>(KEY, (o) =>
        o && { ...o, scopes: o.scopes.map((x) => (x.scope === id ? { ...x, values: sv } : x)) },
      );
      toast('success', '已保存', id);
    } catch (e) { fail(errOf(e)); }
    finally { setSave(id, false); }
  };

  const [notices, setNotices] = useState(() => backgroundNotificationsEnabled());
  const [changingNotices, setChangingNotices] = useState(false);
  const saveDirtyRef = useRef<(event: KeyboardEvent) => void>(() => {});
  saveDirtyRef.current = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat || event.altKey ||
        event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's' || hasActiveOverlay()) return;
    event.preventDefault();
    const dirty = (q.data?.scopes ?? []).filter(s => dirtyKeys[s.scope]);
    const selected = dirty.find(s => s.scope === focusedScope.current) ?? dirty[0];
    if (!selected) return;
    const draft = { ...selected.values, ...dirtyKeys[selected.scope] };
    void onSave(selected, draft, collectErrors(selected.fields, draft, dirtyKeys[selected.scope]));
  };
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onKey = (event: KeyboardEvent) => saveDirtyRef.current(event);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  const qErr = q.isError;
  return (
    <div className="max-w-4xl mx-auto p-4 sm:p-7 space-y-5 min-w-0" data-stelaxis-unsaved={Object.keys(dirtyKeys).length > 0}>
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold tracking-tight truncate">系统设置</h1>
        <Button disabled={checking} onClick={async () => {
          setChecking(true);
          try {
            const r = await apiFetch<{ ok: boolean; checks: PluginDiagnosticItem[] }>(`${API}diagnostics`);
            setChecks(r.checks);
            toast(r.ok ? 'success' : 'warning', r.ok ? '自检通过' : '部分项需配置');
          } catch (e) { toast('error', '自检失败', errOf(e)); }
          finally { setChecking(false); }
        }}>
          <RefreshCw className={`size-3.5 ${checking ? 'animate-spin' : ''}`} />环境自检
        </Button>
      </div>
      {children}
      {isTauriDesktop() && <Card elevated>
        <CardContent className="flex items-center justify-between gap-3">
          <div><h2 className="text-sm font-medium">后台系统通知</h2>
            <p className="mt-1 text-xs text-[var(--stelaxis-text-secondary)]">仅在窗口失去焦点或最小化时发送，应用内通知始终可见。</p>
          </div>
          <Button role="switch" aria-label="后台系统通知" aria-checked={notices} disabled={changingNotices}
            onClick={async () => {
              setChangingNotices(true);
              try {
                if (await setBackgroundNotifications(!notices)) setNotices(!notices);
                else toast('warning', '系统通知权限未开启');
              } catch { toast('error', '无法更新系统通知设置'); }
              finally { setChangingNotices(false); }
            }}>{notices ? '已开启' : '已关闭'}</Button>
        </CardContent>
      </Card>}
      {checks && (
        <Card elevated>
          <CardHeader><CardTitle>环境自检结果</CardTitle></CardHeader>
          <CardContent className="grid sm:grid-cols-2 gap-3">
            {checks.map((c) => (
              <Card key={c.id} className="p-3 space-y-1 text-xs min-w-0">
                <Badge tone={c.severity === 'info' ? 'neutral' : c.ok ? 'success' : 'warning'}>{c.label}</Badge>
                <div className="break-words" style={{ color: SEC }}>{c.detail}</div>
              </Card>
            ))}
          </CardContent>
        </Card>
      )}
      {q.isLoading && !qErr && <Card elevated><CardContent><Skeleton lines={4} label="加载设置" /></CardContent></Card>}
      {qErr && (
        <Card elevated>
          <CardContent className="flex items-center justify-between gap-3 text-xs">
            <span role={qErr ? 'alert' : undefined} className="break-words min-w-0" style={{ color: qErr ? RED : SEC }}>
              {qErr ? `加载失败：${errOf(q.error)}` : '加载中...'}
            </span>
            {qErr && <Button size="sm" onClick={() => q.refetch()}>重试</Button>}
          </CardContent>
        </Card>
      )}
      {(q.data?.scopes ?? []).map((s) => {
        const id = s.scope, ps = s.pluginStatus, dirty = dirtyKeys[id], vals = dirty ? { ...s.values, ...dirty } : s.values, errs = collectErrors(s.fields, vals, dirty), busy = savingScopes.has(id);
        const editField = (key: string, value: unknown) => onField(s, key, value);
        return (
          <Card key={id} elevated onFocusCapture={() => { focusedScope.current = id; }}>
            <CardHeader>
              <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
                <CardTitle>{s.title}</CardTitle>
                {s.description && <InfoTooltip content={s.description} label={`${s.title}说明`} />}
                {ps && ps !== 'active' && <Badge tone={ps === 'error' ? 'danger' : 'neutral'}>{ps === 'error' ? '激活异常' : '已停用'}</Badge>}
                {dirty && <Badge tone="warning">未保存</Badge>}
              </div>
              <Button variant="primary" size="sm" disabled={busy} aria-busy={busy} onClick={() => onSave(s, vals, errs)}>
                <Save className="size-3.5" />{busy ? '保存中...' : '保存'}
              </Button>
            </CardHeader>
            <CardContent>
              {scopeErrors[id] && <Card role="alert" style={{ borderColor: RED, color: RED }} className="mb-4 p-3 text-xs break-words">{scopeErrors[id]}</Card>}
              <SchemaForm fields={s.fields} values={vals} savedValues={s.values} errors={errs} onChange={editField}
                onInvalidNumber={editField} onPickFolder={pickDirectory} onPickFile={(title) => pickFile({ title })} />
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
};
