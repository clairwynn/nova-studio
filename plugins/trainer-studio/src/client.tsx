import React, { useCallback, useMemo, useState } from 'react';
import { Activity, ArrowLeft, Clock, Cpu, Database, Key, Puzzle, RotateCcw, XCircle, Zap } from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Modal, StepWizard, type StepWizardItem } from '@nova/ui';
import { AdvancedParamsDrawer } from './ui/AdvancedParamsDrawer.js';
import { FocusMonitor } from './ui/FocusMonitor.js';
import type { ApplyRunConfigOptions } from './ui/monitorTypes.js';
import { ProfileImportModal } from './ui/ProfileImportModal.js';
import { RunHistoryDrawer } from './ui/RunHistoryDrawer.js';
import { Step1DatasetModel } from './ui/Step1DatasetModel.js';
import { Step2ParamsPanel } from './ui/Step2ParamsPanel.js';
import { Step3ComputeLaunch } from './ui/Step3ComputeLaunch.js';
import { useTrainerMonitor } from './ui/useTrainerMonitor.js';
import { useTrainerWizard } from './ui/useTrainerWizard.js';
import { resolvePreflightBlockingSummary, type PreflightActionHint } from './ui/wizardTypes.js';

const PREFLIGHT_ERR_BOX = { background: 'rgba(255,59,48,0.08)', borderColor: 'rgba(255,59,48,0.28)' };

function ModalActionIcon({ kind }: { kind: PreflightActionHint['kind'] }) {
  if (kind === 'open_settings_hf' || kind === 'open_settings_civitai') return <Key className="w-3.5 h-3.5" />;
  if (kind === 'open_dataset') return <Database className="w-3.5 h-3.5" />;
  if (kind === 'apply_autofix') return <Zap className="w-3.5 h-3.5" />;
  if (kind === 'switch_gpu') return <Cpu className="w-3.5 h-3.5" />;
  if (kind === 'disable_smoke') return <RotateCcw className="w-3.5 h-3.5" />;
  return <Puzzle className="w-3.5 h-3.5" />;
}

const Page: React.FC<{ host: PluginClientHost; pluginId: string; subPath?: string }> = ({ host, pluginId, subPath }) => {
  const [viewMode, setViewMode] = useState<'wizard' | 'run'>('wizard');
  const [activeStep, setActiveStep] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const w = useTrainerWizard(host, pluginId, subPath);

  const handleApplyRunConfig = useCallback((cfg: Record<string, unknown>, opts: ApplyRunConfigOptions) => {
    w.applyRunSnapshot(cfg, opts);
    setHistoryOpen(false);
    setViewMode('wizard');
    setActiveStep(1);
  }, [w.applyRunSnapshot]);

  const handleSwitchToRun = useCallback(() => setViewMode('run'), []);

  const m = useTrainerMonitor({
    host,
    pluginId,
    catalog: w.catalog,
    hasUrlDataset: w.hasUrlDataset,
    onSwitchToRunView: handleSwitchToRun,
    onApplyRunConfig: handleApplyRunConfig,
  });

  const handleStart = useCallback(async () => {
    const run = await w.onStart();
    if (!run) return;
    m.selectRun(run);
    setViewMode('run');
    void m.loadHistory(false);
  }, [m, w]);

  const handlePreflightAction = useCallback((action: PreflightActionHint) => {
    w.setPreflightModalOpen(false);
    if (action.kind === 'open_settings_hf' || action.kind === 'open_settings_civitai') {
      host.navigate(action.route || '/settings');
      return;
    }
    if (action.kind === 'open_dataset') {
      if (w.form.localDatasetPath || !w.catalog.hasDatasetProvider) { setViewMode('wizard'); setActiveStep(0); }
      else host.navigate(action.route || w.catalog.datasetManagePath || '/p/nova.dataset-studio');
      return;
    }
    if (action.kind === 'open_plugins') {
      host.navigate(action.route || '/plugins');
      return;
    }
    if (action.kind === 'disable_smoke') {
      w.updateField('enableSmokeTest', false, true);
      w.clearPreflight();
      setViewMode('wizard');
      setActiveStep(2);
      host.toast('info', '已关闭 1 步冒烟探测，可立即重试启动');
      return;
    }
    if (action.kind === 'apply_autofix') {
      const patch = action.autoFixPatch ?? w.preflightReport?.autoFixPatch;
      if (patch && Object.keys(patch).length > 0) w.onApplyAutoFix(patch);
      else w.clearPreflight();
      setViewMode('wizard');
      setActiveStep(2);
      return;
    }
    if (action.kind === 'switch_gpu') {
      if (action.autoFixPatch && Object.keys(action.autoFixPatch).length > 0) w.onApplyAutoFix(action.autoFixPatch);
      else w.clearPreflight();
      setViewMode('wizard');
      setActiveStep(2);
      if (typeof document !== 'undefined') {
        queueMicrotask(() => { document.getElementById('compute-hardware')?.focus(); });
      }
    }
  }, [host, w]);

  const handleCopyPath = useCallback((text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => host.toast('success', '已复制路径', text)).catch(() => {});
    }
  }, [host]);

  const blockingSummary = useMemo(() => resolvePreflightBlockingSummary(w.preflightReport), [w.preflightReport]);
  const hasErrors = Boolean(w.estimate?.conflicts.some((c) => c.severity === 'error'));
  const hasWarnings = Boolean(w.estimate?.conflicts.some((c) => c.severity === 'warning'));
  const canProceedStep1 = Boolean((w.form.datasetId || w.form.localDatasetPath?.trim()) && w.form.engineId
    && (w.form.profileId || w.form.recipeId) && !w.favoriteBlocked);
  const hasComfyUi = host.isPluginActive?.('nova.workload-comfyui') ?? Boolean((w.catalog as { hasComfyUi?: boolean }).hasComfyUi);

  const wizardSteps: StepWizardItem[] = useMemo(
    () => [
      { id: 'dataset-model', label: '1. 数据与模型', status: activeStep === 0 ? 'active' : canProceedStep1 ? 'completed' : 'error' },
      {
        id: 'params',
        label: '2. 参数',
        status: activeStep === 1 ? 'active' : hasErrors ? 'error' : hasWarnings ? 'warning' : activeStep > 1 ? 'completed' : 'pending',
        badge: hasErrors ? '有错误' : hasWarnings ? '有提醒' : undefined,
      },
      { id: 'compute-launch', label: '3. 算力与启动', status: activeStep === 2 ? 'active' : 'pending' },
    ],
    [activeStep, canProceedStep1, hasErrors, hasWarnings],
  );

  const isMonitorView = viewMode === 'run' && Boolean(m.selectedRun);

  return (
    <div className={`${isMonitorView ? 'max-w-6xl' : 'max-w-5xl'} mx-auto px-6 py-6 space-y-5 min-w-0`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h1 className="text-[22px] font-semibold tracking-tight">炼丹</h1>
          {m.hasAnyActiveRun && <Badge tone="accent">运行中</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button" variant="secondary" size="sm" data-testid="btn-open-history"
            onClick={() => { setHistoryOpen(true); void m.loadHistory(false); }}
          >
            <Clock className="w-3.5 h-3.5" />
            历史记录
            {m.history.length > 0 && <span className="tabular-nums opacity-70">({m.history.length})</span>}
          </Button>
          {m.selectedRun && (
            <Button
              type="button" variant="secondary" size="sm" data-testid="btn-toggle-view"
              onClick={() => {
                if (viewMode === 'run') { m.diagnosticFix.cancel(); setViewMode('wizard'); void w.refreshCatalog(); }
                else setViewMode('run');
              }}
            >
              {viewMode === 'run' ? <><ArrowLeft className="w-3.5 h-3.5" />新建配置</> : <><Activity className="w-3.5 h-3.5" />查看监控</>}
            </Button>
          )}
        </div>
      </div>

      {isMonitorView && m.selectedRun ? (
        <FocusMonitor
          host={host} pluginId={pluginId} run={m.selectedRun} logs={m.logs} samples={m.samples}
          liveDownloadProgress={m.liveDownloadProgress} hasComfyUi={hasComfyUi}
          hasComputeProvider={w.catalog.providers.some((provider) => provider.id === m.selectedRun?.providerId)} diagnosticFix={m.diagnosticFix}
          latestCheckpoint={m.latestCheckpoint} deliveredLoraFiles={m.deliveredLoraFiles}
          canSampleNow={m.canSampleNow} sampleDisabledReason={m.sampleDisabledReason}
          canGracefulStop={m.canGracefulStop} gracefulStopDisabledReason={m.gracefulStopDisabledReason}
          canResume={m.canResume} resumeDisabledReason={m.resumeDisabledReason}
          sampling={m.sampling} gracefulStopping={m.gracefulStopping} cancelling={m.cancelling}
          confirmingDrive={m.confirmingDrive} resuming={m.resumingRunId === m.selectedRun.id}
          onSampleNow={(prompt) => void m.onSampleNow(prompt)}
          onGracefulStop={m.onGracefulStop} onCancel={m.onCancel}
          onConfirmDrive={() => void m.onConfirmDrive()}
          onReproduceRun={() => void m.onReproduceRun()}
          onResumeRun={() => void m.onResumeRun()}
          onApplyPreflightFix={handlePreflightAction}
          onNavigate={host.navigate}
          onDeliveryUpdated={m.onDeliveryUpdated}
        />
      ) : (
        <>
          <StepWizard steps={wizardSteps} activeStep={activeStep} allowJumpForward={canProceedStep1} onStepChange={setActiveStep} />
          {activeStep === 0 && (
            <Step1DatasetModel
              catalog={w.catalog} state={w.form} currentEngine={w.currentEngine} updateMsg={w.updateMsg}
              checkingUpdate={w.checkingUpdate} deletingId={w.deletingId} onSelectDataset={w.onSelectDataset}
              onLocalDatasetPath={(path) => w.updateField('localDatasetPath', path)}
              onPickLocalDataset={() => { void host.pickDirectory('选择本机训练数据文件夹').then((path) => { if (path) w.updateField('localDatasetPath', path); }).catch(() => host.toast('error', '无法打开文件夹选择器')); }}
              favoriteSource={w.favoriteSource} onClearFavorite={() => w.updateField('storageFavorite', '')}
              onSelectEngine={w.onSelectEngine} onSelectProfile={w.onSelectProfile} onSelectRecipe={w.onSelectRecipe}
              onSelectPreset={w.onSelectPreset} onOpenImportProfile={() => setImportOpen(true)}
              onDeleteProfile={(p) => void w.onDeleteProfile(p)} onDeletePreset={(p) => void w.onDeletePreset(p)}
              onCheckUpdate={() => void w.onCheckUpdate()} onNavigate={host.navigate} onNext={() => setActiveStep(1)}
            />
          )}
          {activeStep === 1 && (
            <Step2ParamsPanel
              state={w.form} profile={w.currentProfile} estimate={w.estimate} estimating={w.estimating}
              estimateError={w.estimateError} savingPreset={w.savingPreset} onUpdateField={w.updateField}
              onApplyAutoFix={w.onApplyAutoFix} onSavePreset={w.onSavePreset} onOpenAdvanced={() => setDrawerOpen(true)}
              onPrev={() => setActiveStep(0)} onNext={() => setActiveStep(2)}
            />
          )}
          {activeStep === 2 && (
            <Step3ComputeLaunch
              catalog={{ ...w.catalog, hasWorkflowAutomation: w.hasWorkflow }} state={w.form} currentProvider={w.currentProvider} estimate={w.estimate} favoriteBlocked={w.favoriteBlocked}
              estimating={w.estimating} preflightReport={w.preflightReport} preflighting={w.preflighting}
              starting={w.starting} isRunning={m.hasAnyActiveRun} onUpdateField={w.updateField}
              onApplyAutoFix={w.onApplyAutoFix} onRunPreflight={() => void w.onRunPreflight()}
              onExecutePreflightAction={handlePreflightAction} onPrev={() => setActiveStep(1)}
              onStart={() => void handleStart()}
              onWorkflowAction={(mode) => {
                if (!w.hasWorkflow || host.isPluginActive?.('nova.workflow-automation') === false || w.favoriteBlocked || !w.form.datasetId || w.form.localDatasetPath?.trim()) return;
                const draft = w.getStartRequest();
                host.navigate('/p/nova.workflow-automation', { kind: 'trainer.workflow-draft', payload: {
                  mode: mode === 'queue' ? 'queue' : 'grid', draft, autoRelayOnDisconnect: Boolean(draft.autoRelayOnDisconnect), estimatedCu: w.estimatedCuForHandoff,
                } });
              }}
              onNavigate={host.navigate}
            />
          )}
        </>
      )}

      <Modal
        open={w.preflightModalOpen && Boolean(blockingSummary)}
        title="启动前预检未通过"
        onClose={() => w.setPreflightModalOpen(false)}
        onConfirm={blockingSummary?.action ? () => handlePreflightAction(blockingSummary.action!) : undefined}
      >
        {blockingSummary && (
          <div className="space-y-4 text-xs min-w-0" data-testid="preflight-error-modal">
            <div style={PREFLIGHT_ERR_BOX} className="rounded-xl border px-3.5 py-3 flex items-start gap-2.5 min-w-0">
              <XCircle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--nova-red)' }} />
              <div className="font-medium break-words min-w-0 flex-1" style={{ color: 'var(--nova-red)' }} data-testid="preflight-error-reason">
                {blockingSummary.reason}
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => w.setPreflightModalOpen(false)}>关闭</Button>
              {blockingSummary.action && (
                <Button
                  type="button" variant="primary"
                  data-testid="btn-preflight-modal-fix" data-action-kind={blockingSummary.action.kind}
                  onClick={() => handlePreflightAction(blockingSummary.action!)}
                >
                  <ModalActionIcon kind={blockingSummary.action.kind} />
                  {blockingSummary.action.label}
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>

      <RunHistoryDrawer
        open={historyOpen} onClose={() => setHistoryOpen(false)} items={m.history}
        selectedRunId={m.selectedRun?.id ?? null} loading={m.historyLoading} resumingRunId={m.resumingRunId}
        onRefresh={() => void m.loadHistory(false)}
        onSelectRun={(item) => { m.selectRun(item.run); setViewMode('run'); }}
        onReproduceRun={(item) => void m.onReproduceRun(item)}
        onResumeRun={(item) => void m.onResumeRun(item)}
        onCopyPath={handleCopyPath}
      />

      <AdvancedParamsDrawer
        open={drawerOpen} onClose={() => setDrawerOpen(false)} host={host} profile={w.currentProfile}
        recipe={w.currentRecipe} state={w.form} onUpdateField={w.updateField} onUpdateExtraField={w.updateExtraField}
      />

      <ProfileImportModal
        open={importOpen} onClose={() => setImportOpen(false)} host={host} pluginId={pluginId}
        engines={w.catalog.engines} defaultEngineId={w.form.engineId} onImported={w.onProfileImported}
      />
    </div>
  );
};

export default { Page };
