import React, { useEffect, useState } from 'react';
import { ChevronDown, RotateCcw, Save } from 'lucide-react';
import type { GpuTier, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, InfoTooltip, Input, Select, Switch } from '@stelaxis/ui';
import { HARDWARE_CHOICES, type ColabDefaultsView } from './types.js';

interface GuardDefaultsTabProps {
  host: PluginClientHost;
  pluginId: string;
  defaults: ColabDefaultsView;
  onUpdated: () => void;
}

interface FormTextState {
  maxRuntimeMin: string;
  idleTimeoutMin: string;
  maxSpendCu: string;
  minBalanceCu: string;
  maxConcurrentSessions: string;
  winddownGraceSec: string;
  accelerator: GpuTier;
  minVramMib: string;
  onExhausted: 'stop_and_fail' | 'keep_last';
  maxAttempts: string;
  retryDelaySec: string;
  maxWaitMin: string;
  usagePollActiveSec: string;
  usagePollIdleSec: string;
  highMem: boolean;
}

type GroupKey = 'limits' | 'alloc' | 'polling';

function defaultsToForm(d: ColabDefaultsView): FormTextState {
  return {
    maxRuntimeMin: d.maxRuntimeSec !== null ? String(Math.round(d.maxRuntimeSec / 60)) : '',
    idleTimeoutMin: d.idleTimeoutSec !== null ? String(Math.round(d.idleTimeoutSec / 60)) : '',
    maxSpendCu: d.maxSpendCu !== null ? String(d.maxSpendCu) : '',
    minBalanceCu: d.minBalanceCu !== null ? String(d.minBalanceCu) : '',
    maxConcurrentSessions: String(d.maxConcurrentSessions),
    winddownGraceSec: String(d.winddownGraceSec),
    accelerator: d.accelerator,
    minVramMib: String(d.minVramMib),
    onExhausted: d.onExhausted,
    maxAttempts: String(d.maxAttempts),
    retryDelaySec: String(d.retryDelaySec),
    maxWaitMin: String(Math.round(d.maxWaitSec / 60)),
    usagePollActiveSec: String(d.usagePollActiveSec),
    usagePollIdleSec: String(d.usagePollIdleSec),
    highMem: d.highMem,
  };
}

function parseOptionalNumber(raw: string, mult: number, min: number, max: number, integer: boolean): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || (min > 0 && n <= 0)) return null;
  const scaled = integer ? Math.round(n * mult) : Math.round(n * mult * 100) / 100;
  return Math.max(min, Math.min(max, scaled));
}

function parseClampedInt(raw: string, fallback: number, min: number, max: number, mult = 1): number {
  const n = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n * mult)));
}

function formToPayload(f: FormTextState, fallback: ColabDefaultsView): ColabDefaultsView {
  return {
    maxRuntimeSec: parseOptionalNumber(f.maxRuntimeMin, 60, 300, 86_400, true),
    idleTimeoutSec: parseOptionalNumber(f.idleTimeoutMin, 60, 300, 43_200, true),
    maxSpendCu: parseOptionalNumber(f.maxSpendCu, 1, 0.1, 10_000, false),
    minBalanceCu: parseOptionalNumber(f.minBalanceCu, 1, 0, 10_000, false),
    maxConcurrentSessions: parseClampedInt(f.maxConcurrentSessions, fallback.maxConcurrentSessions, 1, 8),
    winddownGraceSec: parseClampedInt(f.winddownGraceSec, fallback.winddownGraceSec, 30, 1800),
    accelerator: f.accelerator,
    minVramMib: parseClampedInt(f.minVramMib, fallback.minVramMib, 0, 200_000),
    onExhausted: f.onExhausted,
    maxAttempts: parseClampedInt(f.maxAttempts, fallback.maxAttempts, 1, 20),
    retryDelaySec: parseClampedInt(f.retryDelaySec, fallback.retryDelaySec, 5, 300),
    maxWaitSec: parseClampedInt(f.maxWaitMin, fallback.maxWaitSec, 60, 7200, 60),
    usagePollActiveSec: parseClampedInt(f.usagePollActiveSec, fallback.usagePollActiveSec, 15, 300),
    usagePollIdleSec: parseClampedInt(f.usagePollIdleSec, fallback.usagePollIdleSec, 60, 1800),
    highMem: f.highMem,
  };
}

export const GuardDefaultsTab: React.FC<GuardDefaultsTabProps> = ({ host, pluginId, defaults, onUpdated }) => {
  const [form, setForm] = useState<FormTextState>(() => defaultsToForm(defaults));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<GroupKey, boolean>>({
    limits: true,
    alloc: false,
    polling: false,
  });

  useEffect(() => {
    if (!dirty) setForm(defaultsToForm(defaults));
  }, [defaults, dirty]);

  const setField = <K extends keyof FormTextState>(key: K, value: FormTextState[K]) => {
    setDirty(true);
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const toggleGroup = (key: GroupKey) => {
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const payload = formToPayload(form, defaults);
      const res = await host.fetchJson<{ defaults: ColabDefaultsView }>(`/api/plugins/${pluginId}/defaults`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setForm(defaultsToForm(res.defaults ?? payload));
      setDirty(false);
      host.toast('success', '已保存策略');
      onUpdated();
    } catch (err) {
      host.toast('error', '保存失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await host.fetchJson<{ defaults: ColabDefaultsView }>(`/api/plugins/${pluginId}/defaults/reset`, {
        method: 'POST',
        body: '{}',
      });
      setForm(defaultsToForm(res.defaults));
      setDirty(false);
      host.toast('info', '已恢复默认');
      onUpdated();
    } catch (err) {
      host.toast('error', '恢复失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card elevated>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>自动停卡守卫</CardTitle>
            <InfoTooltip content="G4 与复用会话不自动停卡。其他新会话可设置时长、花费和余额下限。" />
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="secondary" size="sm" disabled={saving} onClick={() => void handleReset()}>
            <RotateCcw className="w-3.5 h-3.5" />
            恢复默认
          </Button>
          <Button variant="primary" size="sm" disabled={saving} onClick={() => void handleSave()}>
            <Save className="w-3.5 h-3.5" />
            {saving ? '保存中...' : dirty ? '保存 *' : '保存'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <FoldSection title="安全上限" count={6} open={openGroups.limits} onToggle={() => toggleGroup('limits')}>
          <NumField label="自动停卡" unit="分钟" tip="留空表示不限制单次运行时长（5–1440）">
            <Input type="number" className="tabular-nums" value={form.maxRuntimeMin} onChange={(e) => setField('maxRuntimeMin', e.target.value)} placeholder="120" />
          </NumField>
          <NumField label="空闲自停" unit="分钟" tip="GPU 持续空闲超时自动停卡，留空关闭（5–720）">
            <Input type="number" className="tabular-nums" value={form.idleTimeoutMin} onChange={(e) => setField('idleTimeoutMin', e.target.value)} placeholder="30" />
          </NumField>
          <NumField label="CU 上限" unit="CU" tip="单次会话估算消费上限，留空不限（0.1–10000）">
            <Input type="number" step="0.5" className="tabular-nums" value={form.maxSpendCu} onChange={(e) => setField('maxSpendCu', e.target.value)} placeholder="不限" />
          </NumField>
          <NumField label="余额保底" unit="CU" tip="账号余额低于或等于此值时拦截开卡，留空不限">
            <Input type="number" step="1" className="tabular-nums" value={form.minBalanceCu} onChange={(e) => setField('minBalanceCu', e.target.value)} placeholder="不限" />
          </NumField>
          <NumField label="并发上限" unit="张" tip="单账号最大并发云卡数（1–8）">
            <Input type="number" min={1} max={8} className="tabular-nums" value={form.maxConcurrentSessions} onChange={(e) => setField('maxConcurrentSessions', e.target.value)} />
          </NumField>
          <NumField label="收尾宽限" unit="秒" tip="触发自停前预留的落盘缓冲时长（30–1800）">
            <Input type="number" min={30} max={1800} className="tabular-nums" value={form.winddownGraceSec} onChange={(e) => setField('winddownGraceSec', e.target.value)} />
          </NumField>
        </FoldSection>

        <FoldSection title="抢卡策略" count={7} open={openGroups.alloc} onToggle={() => toggleGroup('alloc')}>
          <Field label="默认硬件" tip="新建会话默认选用的 GPU/TPU 档位">
            <Select value={form.accelerator} onChange={(e) => setField('accelerator', e.target.value as GpuTier)}>
              {HARDWARE_CHOICES.map((h) => (
                <option key={h.value} value={h.value}>{h.value} · {h.rate}</option>
              ))}
            </Select>
          </Field>
          <NumField label="最小显存" unit="MiB" tip="猎卡模式显存门槛，0 表示不限">
            <Input type="number" min={0} className="tabular-nums" value={form.minVramMib} onChange={(e) => setField('minVramMib', e.target.value)} />
          </NumField>
          <Field label="耗尽策略" tip="显存猎卡尝试次数用尽后的处理方式">
            <Select value={form.onExhausted} onChange={(e) => setField('onExhausted', e.target.value as 'stop_and_fail' | 'keep_last')}>
              <option value="stop_and_fail">释放并报错</option>
              <option value="keep_last">保留最后一张</option>
            </Select>
          </Field>
          <NumField label="尝试次数" unit="次" tip="最大抢卡或猎卡尝试次数（1–20）">
            <Input type="number" min={1} max={20} className="tabular-nums" value={form.maxAttempts} onChange={(e) => setField('maxAttempts', e.target.value)} />
          </NumField>
          <NumField label="重试间隔" unit="秒" tip="503 排队重试间隔（5–300）">
            <Input type="number" min={5} max={300} className="tabular-nums" value={form.retryDelaySec} onChange={(e) => setField('retryDelaySec', e.target.value)} />
          </NumField>
          <NumField label="最长等待" unit="分钟" tip="503 排队累计最长等待时长（1–120）">
            <Input type="number" min={1} max={120} className="tabular-nums" value={form.maxWaitMin} onChange={(e) => setField('maxWaitMin', e.target.value)} />
          </NumField>
          <div className="flex items-end pb-1.5 gap-2">
            <Switch checked={form.highMem} onChange={(v) => setField('highMem', v)} label="高内存" />
            <InfoTooltip content="仅 CPU / T4 / A100 支持 --high-mem" />
          </div>
        </FoldSection>

        <FoldSection title="轮询间隔" count={2} open={openGroups.polling} onToggle={() => toggleGroup('polling')}>
          <NumField label="有卡刷新" unit="秒" tip="有活跃云卡时刷新余额与会话的间隔（15–300）">
            <Input type="number" min={15} max={300} className="tabular-nums" value={form.usagePollActiveSec} onChange={(e) => setField('usagePollActiveSec', e.target.value)} />
          </NumField>
          <NumField label="无卡刷新" unit="秒" tip="无活跃云卡时刷新余额的间隔（60–1800）">
            <Input type="number" min={60} max={1800} className="tabular-nums" value={form.usagePollIdleSec} onChange={(e) => setField('usagePollIdleSec', e.target.value)} />
          </NumField>
        </FoldSection>
      </CardContent>
    </Card>
  );
};

const FoldSection: React.FC<{ title: string; count: number; open: boolean; onToggle: () => void; children: React.ReactNode }> = ({
  title, count, open, onToggle, children,
}) => (
  <div style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }} className="rounded-xl">
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={`w-full px-4 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-[var(--stelaxis-surface-hover)] transition-colors cursor-pointer ${open ? 'rounded-t-xl' : 'rounded-xl'}`}
    >
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold">{title}</span>
        <Badge tone="neutral" className="tabular-nums">{count} 项</Badge>
      </div>
      <ChevronDown className={`w-4 h-4 opacity-60 transition-transform ${open ? '' : '-rotate-90'}`} />
    </button>
    {open ? (
      <div className="px-4 pb-4 pt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5" style={{ borderTop: '1px solid var(--stelaxis-border)' }}>
        {children}
      </div>
    ) : null}
  </div>
);

const Field: React.FC<{ label: string; tip: string; children: React.ReactNode }> = ({ label, tip, children }) => (
  <div className="space-y-1.5 min-w-0">
    <div className="flex items-center gap-1.5 text-xs font-medium">
      <span>{label}</span>
      <InfoTooltip content={tip} />
    </div>
    {children}
  </div>
);

const NumField: React.FC<{ label: string; unit: string; tip: string; children: React.ReactNode }> = ({ label, unit, tip, children }) => (
  <div className="space-y-1.5 min-w-0">
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="inline-flex items-center gap-1.5 font-medium">
        <span>{label}</span>
        <InfoTooltip content={tip} />
      </span>
      <span className="text-[11px] tabular-nums shrink-0" style={{ color: 'var(--stelaxis-text-muted)' }}>{unit}</span>
    </div>
    {children}
  </div>
);
