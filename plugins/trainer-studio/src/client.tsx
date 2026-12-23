import React, { useMemo, useState } from 'react';
import { Activity, ArrowLeft } from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, StepWizard, type StepWizardItem } from '@nova/ui';
import { TrainerRunPanel } from './TrainerRunPanel.js';
import { AdvancedParamsDrawer } from './ui/AdvancedParamsDrawer.js';
import { ProfileImportModal } from './ui/ProfileImportModal.js';
import { Step1DatasetModel } from './ui/Step1DatasetModel.js';
import { Step2ParamsPanel } from './ui/Step2ParamsPanel.js';
import { Step3ComputeLaunch } from './ui/Step3ComputeLaunch.js';
import { useTrainerWizard } from './ui/useTrainerWizard.js';

const Page: React.FC<{ host: PluginClientHost; pluginId: string; subPath?: string }> = ({ host, pluginId, subPath }) => {
  const [activeStep, setActiveStep] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const w = useTrainerWizard(host, pluginId, subPath);

  const hasErrors = Boolean(w.estimate?.conflicts.some((c) => c.severity === 'error'));
  const hasWarnings = Boolean(w.estimate?.conflicts.some((c) => c.severity === 'warning'));
  const canProceedStep1 = Boolean(w.form.datasetId && w.form.engineId && (w.form.profileId || w.form.recipeId));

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

  return (
    <div className="max-w-5xl mx-auto px-6 py-6 space-y-5 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h1 className="text-[22px] font-semibold tracking-tight">炼丹</h1>
          {w.activeRun && w.isRunning && <Badge tone="accent">运行中</Badge>}
        </div>
        {w.activeRun && (
          <Button variant="secondary" size="sm" onClick={() => w.setViewMode((m) => (m === 'run' ? 'wizard' : 'run'))}>
            {w.viewMode === 'run' ? <><ArrowLeft className="w-3.5 h-3.5" />新建配置</> : <><Activity className="w-3.5 h-3.5" />查看任务</>}
          </Button>
        )}
      </div>

      {w.viewMode === 'run' && w.activeRun ? (
        <TrainerRunPanel
          host={host} pluginId={pluginId} activeRun={w.activeRun} logs={w.logs}
          cancelling={w.cancelling} onCancel={(stopSession) => void w.onCancel(stopSession)}
        />
      ) : (
        <>
          <StepWizard steps={wizardSteps} activeStep={activeStep} allowJumpForward={canProceedStep1} onStepChange={setActiveStep} />
          {activeStep === 0 && (
            <Step1DatasetModel
              catalog={w.catalog} state={w.form} currentEngine={w.currentEngine} updateMsg={w.updateMsg}
              checkingUpdate={w.checkingUpdate} deletingId={w.deletingId} onSelectDataset={w.onSelectDataset}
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
              catalog={w.catalog} state={w.form} currentProvider={w.currentProvider} estimate={w.estimate}
              estimating={w.estimating} starting={w.starting} isRunning={w.isRunning} onUpdateField={w.updateField}
              onApplyAutoFix={w.onApplyAutoFix} onPrev={() => setActiveStep(1)} onStart={() => void w.onStart()}
              onWorkflowAction={(mode) => {
                host.toast('info', mode === 'queue' ? '前往自动化队列' : '前往批量对比实验');
                host.navigate('/p/nova.workflow-automation');
              }}
              onNavigate={host.navigate}
            />
          )}
        </>
      )}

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
