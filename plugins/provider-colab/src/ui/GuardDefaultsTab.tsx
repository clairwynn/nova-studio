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

export const GuardDefaultsTab: React.FC<GuardDefaultsTabProps> = ({ host, pluginId, defaults, onUpdated }) => {
  const [draft, setDraft] = useState<ColabDefaultsView>(defaults);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(defaults);
  }, [defaults]);

  const setNumOrNull = (key: 'maxRuntimeSec' | 'maxSpendCu' | 'minBalanceCu' | 'idleTimeoutSec', val: string, mult = 1) => {
    const trimmed = val.trim();
    if (!trimmed) return setDraft((p) => ({ ...p, [key]: null }));
    const n = Number(trimmed);
    if (Number.isFinite(n)) setDraft((p) => ({ ...p, [key]: Math.round(n * mult * 100) / 100 }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/defaults`, {
        method: 'PUT',
        body: JSON.stringify(draft),
      });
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
      setDraft(res.defaults);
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
            {saving ? '保存中...' : '保存策略'}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <Field label="默认自动停卡时长（分钟，空=不限）">
          <Input
            type="number"
            value={draft.maxRuntimeSec !== null ? String(Math.round(draft.maxRuntimeSec / 60)) : ''}
            onChange={(e) => setNumOrNull('maxRuntimeSec', e.target.value, 60)}
          />
        </Field>
        <Field label="GPU 空闲自停超时（分钟，空=关闭）">
          <Input
            type="number"
            value={draft.idleTimeoutSec !== null ? String(Math.round(draft.idleTimeoutSec / 60)) : ''}
            onChange={(e) => setNumOrNull('idleTimeoutSec', e.target.value, 60)}
            placeholder="例如 30"
          />
        </Field>
        <Field label="单次会话 CU 消费上限（空=不限）">
          <Input
            type="number"
            step="0.5"
            value={draft.maxSpendCu !== null ? String(draft.maxSpendCu) : ''}
            onChange={(e) => setNumOrNull('maxSpendCu', e.target.value)}
          />
        </Field>
        <Field label="账号保底 CU 余额下限（空=不限）">
          <Input
            type="number"
            step="1"
            value={draft.minBalanceCu !== null ? String(draft.minBalanceCu) : ''}
            onChange={(e) => setNumOrNull('minBalanceCu', e.target.value)}
          />
        </Field>
        <Field label="最大并发会话上限（1-8）">
          <Input
            type="number"
            min={1}
            max={8}
            value={String(draft.maxConcurrentSessions)}
            onChange={(e) => setDraft((p) => ({ ...p, maxConcurrentSessions: Math.max(1, Number(e.target.value) || 2) }))}
          />
        </Field>
        <Field label="收尾宽限期（秒）">
          <Input
            type="number"
            min={30}
            value={String(draft.winddownGraceSec)}
            onChange={(e) => setDraft((p) => ({ ...p, winddownGraceSec: Math.max(30, Number(e.target.value) || 300) }))}
          />
        </Field>

        <Field label="默认硬件档位">
          <Select
            value={draft.accelerator}
            onChange={(e) => setDraft((p) => ({ ...p, accelerator: e.target.value as GpuTier }))}
          >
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
            value={String(draft.minVramMib)}
            onChange={(e) => setDraft((p) => ({ ...p, minVramMib: Math.max(0, Number(e.target.value) || 0) }))}
          />
        </Field>
        <Field label="显存猎卡耗尽策略">
          <Select
            value={draft.onExhausted}
            onChange={(e) => setDraft((p) => ({ ...p, onExhausted: e.target.value as 'stop_and_fail' | 'keep_last' }))}
          >
            <option value="stop_and_fail">全部释放并报错（防误烧卡）</option>
            <option value="keep_last">保留最后一次分配的卡</option>
          </Select>
        </Field>

        <Field label="最大抢卡尝试次数（1-8）">
          <Input
            type="number"
            min={1}
            max={8}
            value={String(draft.maxAttempts)}
            onChange={(e) => setDraft((p) => ({ ...p, maxAttempts: Math.max(1, Math.min(8, Number(e.target.value) || 3)) }))}
          />
        </Field>
        <Field label="排队重试间隔（秒）">
          <Input
            type="number"
            min={5}
            value={String(draft.retryDelaySec)}
            onChange={(e) => setDraft((p) => ({ ...p, retryDelaySec: Math.max(5, Number(e.target.value) || 20) }))}
          />
        </Field>
        <Field label="503 排队最长等待（分钟）">
          <Input
            type="number"
            min={1}
            value={String(Math.round(draft.maxWaitSec / 60))}
            onChange={(e) => setDraft((p) => ({ ...p, maxWaitSec: Math.max(60, (Number(e.target.value) || 30) * 60) }))}
          />
        </Field>

        <Field label="有卡时 CU 刷新频率（秒）">
          <Input
            type="number"
            min={15}
            value={String(draft.usagePollActiveSec)}
            onChange={(e) => setDraft((p) => ({ ...p, usagePollActiveSec: Math.max(15, Number(e.target.value) || 30) }))}
          />
        </Field>
        <Field label="无卡时 CU 刷新频率（秒）">
          <Input
            type="number"
            min={60}
            value={String(draft.usagePollIdleSec)}
            onChange={(e) => setDraft((p) => ({ ...p, usagePollIdleSec: Math.max(60, Number(e.target.value) || 300) }))}
          />
        </Field>
        <div className="flex items-end pb-1">
          <Switch
            checked={draft.highMem}
            onChange={(v) => setDraft((p) => ({ ...p, highMem: v }))}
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
