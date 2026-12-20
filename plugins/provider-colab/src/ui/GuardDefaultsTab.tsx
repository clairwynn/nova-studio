import React, { useEffect, useState } from 'react';
import { Save, RotateCcw } from 'lucide-react';
import type { GpuTier, PluginClientHost } from '@nova/plugin-sdk';
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Select, Switch } from '@nova/ui';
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

  useEffect(() => {
    if (!dirty) {
      setForm(defaultsToForm(defaults));
    }
  }, [defaults, dirty]);

  const setField = <K extends keyof FormTextState>(key: K, value: FormTextState[K]) => {
    setDirty(true);
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload = formToPayload(form, defaults);
      const res = await host.fetchJson<{ defaults: ColabDefaultsView }>(`/api/plugins/${pluginId}/defaults`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setForm(defaultsToForm(res.defaults ?? payload));
      setDirty(false);
      host.toast('success', '计费守卫与默认策略已保存');
      onUpdated();
    } catch (err) {
      host.toast('error', '保存策略失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      const res = await host.fetchJson<{ defaults: ColabDefaultsView }>(`/api/plugins/${pluginId}/defaults/reset`, {
        method: 'POST',
        body: '{}',
      });
      setForm(defaultsToForm(res.defaults));
      setDirty(false);
      host.toast('info', '已恢复为官方默认计费守卫策略');
      onUpdated();
    } catch (err) {
      host.toast('error', '恢复默认失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card elevated>
      <CardHeader>
        <div>
          <CardTitle>双层防烧卡守卫 & 开卡默认策略（15 项）</CardTitle>
          <p className="text-xs mt-0.5" style={{ color: 'var(--nova-text-secondary)' }}>
            新建云卡时自动武装 VM 侧独立看门狗（退出客户端仍准点自停）+ 本机时长/花费/余额保底守卫
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" disabled={saving} onClick={handleReset}>
            <RotateCcw className="w-3.5 h-3.5" />
            恢复默认
          </Button>
          <Button variant="primary" size="sm" disabled={saving} onClick={handleSave}>
            <Save className="w-3.5 h-3.5" />
            {saving ? '保存中...' : dirty ? '保存策略 *' : '保存策略'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <Field label="默认自动停卡时长（分钟，空=不限）">
          <Input
            type="number"
            value={form.maxRuntimeMin}
            onChange={(e) => setField('maxRuntimeMin', e.target.value)}
            placeholder="例如 120"
          />
        </Field>
        <Field label="GPU 空闲自停超时（分钟，空=关闭）">
          <Input
            type="number"
            value={form.idleTimeoutMin}
            onChange={(e) => setField('idleTimeoutMin', e.target.value)}
            placeholder="例如 30"
          />
        </Field>
        <Field label="单次会话 CU 消费上限（空=不限）">
          <Input
            type="number"
            step="0.5"
            value={form.maxSpendCu}
            onChange={(e) => setField('maxSpendCu', e.target.value)}
          />
        </Field>
        <Field label="账号保底 CU 余额下限（空=不限）">
          <Input
            type="number"
            step="1"
            value={form.minBalanceCu}
            onChange={(e) => setField('minBalanceCu', e.target.value)}
          />
        </Field>
        <Field label="最大并发会话上限（1-8）">
          <Input
            type="number"
            min={1}
            max={8}
            value={form.maxConcurrentSessions}
            onChange={(e) => setField('maxConcurrentSessions', e.target.value)}
          />
        </Field>
        <Field label="收尾宽限期（秒，30-1800）">
          <Input
            type="number"
            min={30}
            max={1800}
            value={form.winddownGraceSec}
            onChange={(e) => setField('winddownGraceSec', e.target.value)}
          />
        </Field>

        <Field label="默认硬件档位">
          <Select value={form.accelerator} onChange={(e) => setField('accelerator', e.target.value as GpuTier)}>
            {HARDWARE_CHOICES.map((h) => (
              <option key={h.value} value={h.value}>
                {h.value} · {h.rate}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="默认最小显存门槛（MiB，0=不限）">
          <Input
            type="number"
            min={0}
            value={form.minVramMib}
            onChange={(e) => setField('minVramMib', e.target.value)}
          />
        </Field>
        <Field label="显存猎卡耗尽策略">
          <Select
            value={form.onExhausted}
            onChange={(e) => setField('onExhausted', e.target.value as 'stop_and_fail' | 'keep_last')}
          >
            <option value="stop_and_fail">全部释放并报错（防误烧卡）</option>
            <option value="keep_last">保留最后一次分配的卡</option>
          </Select>
        </Field>

        <Field label="最大抢卡尝试次数（1-20）">
          <Input
            type="number"
            min={1}
            max={20}
            value={form.maxAttempts}
            onChange={(e) => setField('maxAttempts', e.target.value)}
          />
        </Field>
        <Field label="排队重试间隔（秒，5-300）">
          <Input
            type="number"
            min={5}
            max={300}
            value={form.retryDelaySec}
            onChange={(e) => setField('retryDelaySec', e.target.value)}
          />
        </Field>
        <Field label="503 排队最长等待（分钟，1-120）">
          <Input
            type="number"
            min={1}
            max={120}
            value={form.maxWaitMin}
            onChange={(e) => setField('maxWaitMin', e.target.value)}
          />
        </Field>

        <Field label="有卡时 CU 刷新频率（秒，15-300）">
          <Input
            type="number"
            min={15}
            max={300}
            value={form.usagePollActiveSec}
            onChange={(e) => setField('usagePollActiveSec', e.target.value)}
          />
        </Field>
        <Field label="无卡时 CU 刷新频率（秒，60-1800）">
          <Input
            type="number"
            min={60}
            max={1800}
            value={form.usagePollIdleSec}
            onChange={(e) => setField('usagePollIdleSec', e.target.value)}
          />
        </Field>
        <div className="flex items-end pb-1">
          <Switch
            checked={form.highMem}
            onChange={(v) => setField('highMem', v)}
            label="默认启用高内存 (--high-mem)"
          />
        </div>
      </CardContent>
    </Card>
  );
};

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="space-y-1.5">
    <label className="text-xs font-medium">{label}</label>
    {children}
  </div>
);
