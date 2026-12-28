import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import type { GpuTier, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Button, InfoTooltip, Input, Modal, SegmentedControl, Select, Switch } from '@stelaxis/ui';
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
  const [autoSwitchAccount, setAutoSwitchAccount] = useState(false);
  const [minVramGb, setMinVramGb] = useState(Math.round(defaults.minVramMib / 1024));
  const [maxRuntimeMin, setMaxRuntimeMin] = useState(defaults.maxRuntimeSec ? String(Math.round(defaults.maxRuntimeSec / 60)) : '');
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
    setAutoSwitchAccount(false);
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
    return base.map((gb) => ({ value: String(gb), label: gb === 0 ? '不限' : `${gb}G` }));
  }, [minVramGb]);

  const hwMeta = HARDWARE_CHOICES.find((h) => h.value === hardware) ?? HARDWARE_CHOICES[0]!;
  const isGpuTier = hardware !== 'CPU' && hardware !== 'V5E1' && hardware !== 'V6E1';

  const presetToMib = (gb: number): number => {
    if (gb <= 0) return 0;
    if (gb === 22) return 22_000;
    if (gb === 40) return 39_000;
    if (gb === 70) return 70_000;
    return gb * 1024;
  };

  const runtimeTrim = hardware === 'G4' ? '' : maxRuntimeMin.trim();
  const runtimeVal = runtimeTrim ? Number(runtimeTrim) : null;
  const runtimeErr = runtimeVal !== null && (!Number.isFinite(runtimeVal) || runtimeVal < 5 || runtimeVal > 1440) ? '需在 5–1440 分钟之间' : null;

  const spendTrim = maxSpendCu.trim();
  const spendVal = spendTrim ? Number(spendTrim) : null;
  const spendErr = spendVal !== null && (!Number.isFinite(spendVal) || spendVal < 0.1 || spendVal > 10_000) ? '需在 0.1–10000 之间' : null;

  const attemptsVal = Number(maxAttempts.trim());
  const attemptsErr = !Number.isInteger(attemptsVal) || attemptsVal < 1 || attemptsVal > 20 ? '需为 1–20 整数' : null;

  const delayVal = Number(retryDelaySec.trim());
  const delayErr = !Number.isFinite(delayVal) || delayVal < 5 || delayVal > 300 ? '需在 5–300 秒之间' : null;

  const formInvalid = Boolean(runtimeErr || spendErr || attemptsErr || delayErr);

  const handleSubmit = async () => {
    if (busy || formInvalid) return;
    setBusy(true);
    try {
      await host.fetchJson(`/api/plugins/${pluginId}/sessions/start`, {
        method: 'POST',
        body: JSON.stringify({
          sessionName: sessionName.trim() || undefined,
          hardware,
          highMem: hwMeta.supportsHighMem ? highMem : false,
          minVramMib: isGpuTier ? presetToMib(minVramGb) : 0,
          maxRuntimeSec: runtimeVal !== null ? Math.round(runtimeVal * 60) : null,
          maxSpendCu: spendVal,
          maxAttempts: attemptsVal,
          retryIntervalSec: Math.round(delayVal),
          autoSwitchAccount,
        }),
      });
      host.toast('success', '已提交开卡', hardware);
      onStarted();
      onClose();
    } catch (err) {
      host.toast('error', '开卡失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} title="新建会话" onClose={onClose} closeDisabled={busy} onConfirm={() => void handleSubmit()} confirmDisabled={busy || formInvalid} maxWidthClass="max-w-xl">
      <div className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div className="space-y-1.5 sm:col-span-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span>目标硬件</span>
                <InfoTooltip side="bottom" content="选择 GPU 或 TPU 档位，费率仅供参考" />
              </span>
              <span className="tabular-nums text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>{hwMeta.rate}</span>
            </div>
            <Select value={hardware} onChange={(e) => setHardware(e.target.value as GpuTier)}>
              {HARDWARE_CHOICES.map((h) => (
                <option key={h.value} value={h.value}>{h.value} · {h.rate}</option>
              ))}
            </Select>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-xs font-medium">
              <span>会话名称</span>
              <InfoTooltip content="留空自动生成唯一名称" />
            </div>
            <Input value={sessionName} onChange={(e) => setSessionName(e.target.value)} placeholder="stelaxis-l4-dev" className="font-mono" />
          </div>

          <div className="flex items-end gap-4 pb-1.5 flex-wrap">
            <span className="inline-flex items-center gap-1.5">
              <Switch checked={hwMeta.supportsHighMem && highMem} disabled={!hwMeta.supportsHighMem} onChange={setHighMem} label="高内存" />
              <InfoTooltip content="仅 CPU / T4 / A100 支持 --high-mem" />
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Switch checked={autoSwitchAccount} onChange={setAutoSwitchAccount} label="自动切号" />
              <InfoTooltip content="余额不足或 412 且无活跃隧道时自动切换健康账号重试" />
            </span>
          </div>

          {isGpuTier ? (
            <div className="space-y-1.5 sm:col-span-2">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <span>最小显存</span>
                <InfoTooltip content="猎卡模式：如 A100 选 70G 专挑 80G 显卡" />
              </div>
              <SegmentedControl value={String(minVramGb)} onChange={(v) => setMinVramGb(Number(v))} options={vramOptions} />
            </div>
          ) : null}

          {hardware === 'G4' ? <p className="text-xs">G4 不自动停卡，达到上限时仅提醒。连接期间持续计费。</p> :
          <ModalNumField label="自动停卡" unit="分钟" tip="留空不限时，VM 看门狗独立生效" error={runtimeErr}>
            <Input type="number" min={5} className="tabular-nums" value={maxRuntimeMin} onChange={(e) => setMaxRuntimeMin(e.target.value)} placeholder="120" />
          </ModalNumField>}

          <ModalNumField label="CU 上限" unit="CU" tip="单次估算消费上限，留空不限" error={spendErr}>
            <Input type="number" step="0.5" className="tabular-nums" value={maxSpendCu} onChange={(e) => setMaxSpendCu(e.target.value)} placeholder="不限" />
          </ModalNumField>

          <ModalNumField label="尝试次数" unit="次" tip="最大抢卡或猎卡次数（1–20）" error={attemptsErr}>
            <Input type="number" min={1} max={20} className="tabular-nums" value={maxAttempts} onChange={(e) => setMaxAttempts(e.target.value)} />
          </ModalNumField>

          <ModalNumField label="重试间隔" unit="秒" tip="503 排队重试间隔（5–300）" error={delayErr}>
            <Input type="number" min={5} max={300} className="tabular-nums" value={retryDelaySec} onChange={(e) => setRetryDelaySec(e.target.value)} />
          </ModalNumField>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" disabled={busy} onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={busy || formInvalid} onClick={() => void handleSubmit()}>
            <Play className="w-3.5 h-3.5" />
            {busy ? '提交中...' : '开始开卡'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};

const ModalNumField: React.FC<{ label: string; unit: string; tip: string; error: string | null; children: React.ReactNode }> = ({
  label, unit, tip, error, children,
}) => (
  <div className="space-y-1 min-w-0">
    <div className="flex items-center justify-between text-xs">
      <span className="inline-flex items-center gap-1.5 font-medium">
        <span>{label}</span>
        <InfoTooltip content={tip} />
      </span>
      <span className="text-[11px] tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>{unit}</span>
    </div>
    {children}
    {error ? <div className="text-[11px]" style={{ color: 'var(--stelaxis-red)' }}>{error}</div> : null}
  </div>
);
