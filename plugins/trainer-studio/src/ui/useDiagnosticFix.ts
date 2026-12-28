import { useCallback, useRef, useState, type RefObject } from 'react';
import type { PluginClientHost, RunRecord } from '@stelaxis/plugin-sdk';
import { getTrainingDiagnostic, isDiagnosticRecord, readDiagnosticPatch } from './diagnosticUi.js';
import type { ApplyRunConfigOptions } from './monitorTypes.js';

interface Options {
  host: PluginClientHost;
  pluginId: string;
  selectedRun: RunRecord | null;
  selectionEpoch: RefObject<number>;
  onApplyRunConfig: (config: Record<string, unknown>, opts: ApplyRunConfigOptions) => void;
}

interface DiagnosticFixResponse {
  ok?: boolean;
  runId?: string;
  wizardPatch?: unknown;
  autoFixPatch?: unknown;
}

export function useDiagnosticFix({ host, pluginId, selectedRun, selectionEpoch, onApplyRunConfig }: Options) {
  const inFlight = useRef(false);
  const attempt = useRef(0);
  const cancel = useCallback(() => { attempt.current += 1; setFailure(null); }, []);
  const [busyRunId, setBusyRunId] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ runId: string; epoch: number } | null>(null);
  const apply = useCallback(async () => {
    if (!selectedRun || selectedRun.status !== 'failed' || inFlight.current) return;
    const diagnostic = getTrainingDiagnostic(selectedRun);
    if (!diagnostic || !readDiagnosticPatch(diagnostic.autoFixPatch)) return;
    const { id, engineId, providerId } = selectedRun;
    const epoch = selectionEpoch.current;
    const request = ++attempt.current;
    const current = () => selectionEpoch.current === epoch && attempt.current === request;
    inFlight.current = true;
    setBusyRunId(id);
    setFailure(null);
    try {
      const prefix = '/api/plugins/' + pluginId + '/runs/';
      const res = await host.fetchJson<DiagnosticFixResponse>(prefix + encodeURIComponent(id) + '/diagnostic-fix', {
        method: 'POST',
        body: '{}',
      });
      if (!current()) return;
      const { wizardPatch } = res;
      const fix = readDiagnosticPatch(res.autoFixPatch);
      if (res.ok !== true || res.runId !== id || !isDiagnosticRecord(wizardPatch) || !fix
        || !Object.entries(fix).some(([key, value]) => key !== 'quantize' && !Object.is(wizardPatch[key], value))) {
        setFailure({ runId: id, epoch });
        return;
      }
      onApplyRunConfig({ ...wizardPatch, ...fix }, { mode: 'diagnostic', engineId, providerId });
      host.toast('success', '已载入修复参数', '检查配置后运行预检');
    } catch {
      if (current()) setFailure({ runId: id, epoch });
    } finally {
      inFlight.current = false;
      setBusyRunId(null);
    }
  }, [host, onApplyRunConfig, pluginId, selectedRun, selectionEpoch]);

  return {
    apply, cancel,
    busy: Boolean(busyRunId),
    error: failure && failure.runId === selectedRun?.id && failure.epoch === selectionEpoch.current
      ? '无法载入修复，请重试或查看日志' : null,
  };
}

