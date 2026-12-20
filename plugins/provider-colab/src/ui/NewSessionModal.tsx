import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import type { GpuTier, PluginClientHost } from '@nova/plugin-sdk';
import { Button, Input, Modal, SegmentedControl, Select, Switch } from '@nova/ui';
import { HARDWARE_CHOICES, type ColabDefaultsView } from './types.js';

interface NewSessionModalProps {
  open: boolean;
  onClose: () => void;
  host: PluginClientHost;
  pluginId: string;
  defaults: ColabDefaultsView;
  onStarted: () => void;
}

export const NewSessionModal: React.FC<NewSessionModalProps> = ({
  open,
  onClose,
  host,
  pluginId,
  defaults,
  onStarted,
}) => {
  const [sessionName, setSessionName] = useState('');
  const [hardware, setHardware] = useState<GpuTier>(defaults.accelerator);
  const [highMem, setHighMem] = useState(defaults.highMem);
  const [minVramGb, setMinVramGb] = useState(Math.round(defaults.minVramMib / 1024));
  const [maxRuntimeMin, setMaxRuntimeMin] = useState(
    defaults.maxRuntimeSec ? String(Math.round(defaults.maxRuntimeSec / 60)) : '',
  );
  const [maxSpendCu, setMaxSpendCu] = useState(defaults.maxSpendCu !== null ? String(defaults.maxSpendCu) : '');
  const [maxAttempts, setMaxAttempts] = useState(String(defaults.maxAttempts));
  const [retryDelaySec, setRetryDelaySec] = useState(String(defaults.retryDelaySec));
  const [busy, setBusy] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setSessionName('');
    setHardware(defaults.accelerator);
    setHighMem(defaults.highMem);
    setMinVramGb(Math.round(defaults.minVramMib / 1024));
    setMaxRuntimeMin(defaults.maxRuntimeSec ? String(Math.round(defaults.maxRuntimeSec / 60)) : '');
    setMaxSpendCu(defaults.maxSpendCu !== null ? String(defaults.maxSpendCu) : '');
    setMaxAttempts(String(defaults.maxAttempts));
    setRetryDelaySec(String(defaults.retryDelaySec));
  }, [open, defaults]);

  const vramOptions = useMemo(() => {
    const base = [0, 22, 40, 70];
    if (!base.includes(minVramGb) && minVramGb > 0) {
      base.push(minVramGb);
      base.sort((a, b) => a - b);
    }
    return base.map((gb) => ({ value: String(gb), label: gb === 0 ? '不限' : `${gb} GB` }));
  }, [minVramGb]);

  const hwMeta = HARDWARE_CHOICES.find((h) => h.value === hardware) ?? HARDWARE_CHOICES[0]!;
  const isGpuTier = hardware !== 'CPU' && hardware !== 'V5E1' && hardware !== 'V6E1';

  const presetToMib = (gb: number): number => {
    if (gb <= 0) return 0;
    // Account for real nvidia-smi reporting (e.g. A100-40GB reports 40536 MiB, L4 reports 23034 MiB)
    if (gb === 22) return 22_000;
    if (gb === 40) return 39_000;
    if (gb === 70) return 70_000;
    return gb * 1024;
  };

  const handleSubmit = async () => {
    let maxRuntimeSec: number | null = null;
    if (maxRuntimeMin.trim()) {
      const runtimeVal = Number(maxRuntimeMin.trim());
      if (!Number.isFinite(runtimeVal) || runtimeVal < 5 || runtimeVal > 1440) {
        host.toast('error', '自动停卡时长无效', '请输入 5~1440 之间的分钟数，或留空表示不限时');
        return;
      }
      maxRuntimeSec = Math.round(runtimeVal * 60);
    }
    let maxSpendVal: number | null = null;
    if (maxSpendCu.trim()) {
      const spendVal = Number(maxSpendCu.trim());
      if (!Number.isFinite(spendVal) || spendVal < 0.1 || spendVal > 10_000) {
        host.toast('error', 'CU 消费上限无效', '请输入 0.1~10000 之间的 CU 数值，或留空表示不设单次上限');
        return;
      }
      maxSpendVal = spendVal;
    }
    const attemptsVal = Number(maxAttempts.trim());
    if (!Number.isInteger(attemptsVal) || attemptsVal < 1 || attemptsVal > 20) {
      host.toast('error', '最大重试次数无效', '请输入 1~20 之间的整数');
      return;
    }
    const delayVal = Number(retryDelaySec.trim());
    if (!Number.isFinite(delayVal) || delayVal < 5 || delayVal > 300) {
      host.toast('error', '排队重试间隔无效', '请输入 5~300 秒之间的数值');
      return;
    }

    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/sessions/start`, {
        method: 'POST',
        body: JSON.stringify({
          sessionName: sessionName.trim() || undefined,
          hardware,
          highMem: hwMeta.supportsHighMem ? highMem : false,
          minVramMib: isGpuTier ? presetToMib(minVramGb) : 0,
          maxRuntimeSec,
          maxSpendCu: maxSpendVal,
          maxAttempts: attemptsVal,
          retryIntervalSec: Math.round(delayVal),
        }),
      });
      host.toast('success', '已提交云端开卡请求', `目标：${hardware}`);
      onStarted();
      onClose();
    } catch (err) {
      host.toast('error', '提交开卡失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} title="新建云端 GPU / TPU 会话" onClose={onClose} maxWidthClass="max-w-xl">
      <div className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div className="space-y-1.5 sm:col-span-2">
            <label className="text-xs font-medium">目标硬件档位（预估参考：{hwMeta.rate}）</label>
            <Select value={hardware} onChange={(e) => setHardware(e.target.value as GpuTier)}>
              {HARDWARE_CHOICES.map((h) => (
                <option key={h.value} value={h.value}>
                  {h.label} · {h.rate}
                </option>
              ))}
            </Select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium">会话名称（留空自动生成）</label>
            <Input
              value={sessionName}
              onChange={(e) => setSessionName(e.target.value)}
              placeholder="例如：nova-l4-dev"
              className="font-mono"
            />
          </div>

          <div className="space-y-1.5 flex flex-col justify-end pb-1">
            <Switch
              checked={hwMeta.supportsHighMem && highMem}
              disabled={!hwMeta.supportsHighMem}
              onChange={setHighMem}
              label={hwMeta.supportsHighMem ? '高内存模式 (--high-mem)' : '该档位为单一规格，不支持高内存'}
            />
          </div>

          {isGpuTier ? (
            <div className="space-y-1.5 sm:col-span-2">
              <label className="text-xs font-medium">最小显存门槛（猎卡模式，如 A100 选 70 GB 专挑 80G 卡）</label>
              <SegmentedControl
                value={String(minVramGb)}
                onChange={(v) => setMinVramGb(Number(v))}
                options={vramOptions}
              />
            </div>
          ) : null}

          <div className="space-y-1.5">
            <label className="text-xs font-medium">自动停卡时长（分钟，留空不限时）</label>
            <Input
              type="number"
              min={5}
              value={maxRuntimeMin}
              onChange={(e) => setMaxRuntimeMin(e.target.value)}
              placeholder="默认 120 分钟（VM 看门狗独立生效）"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium">本次 CU 消费上限（选填）</label>
            <Input
              type="number"
              step="0.5"
              value={maxSpendCu}
              onChange={(e) => setMaxSpendCu(e.target.value)}
              placeholder="留空不设单次上限"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium">最大重试次数（1-20）</label>
            <Input type="number" min={1} max={20} value={maxAttempts} onChange={(e) => setMaxAttempts(e.target.value)} />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium">排队重试间隔（秒）</label>
            <Input
              type="number"
              min={5}
              max={300}
              value={retryDelaySec}
              onChange={(e) => setRetryDelaySec(e.target.value)}
            />
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={busy} onClick={handleSubmit}>
            <Play className="w-3.5 h-3.5" />
            {busy ? '提交中...' : '开始抢卡并启动'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
