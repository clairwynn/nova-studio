import React from 'react';
import { AlertTriangle, ArrowRight, Shield, Wrench } from 'lucide-react';
import type { TrainingDiagnostic } from '@stelaxis/plugin-sdk';
import { Button } from '@stelaxis/ui';

interface Props {
  diagnostic: TrainingDiagnostic;
  terminal: boolean;
  sessionPreserved: boolean;
  busy: boolean;
  error?: string | null;
  onApply?: () => void;
  manualAction: { label: string; invoke: () => void };
}

export const TrainingDiagnosticCard: React.FC<Props> = ({
  diagnostic, terminal, sessionPreserved, busy, error, onApply, manualAction,
}) => {
  const tone = terminal ? 'var(--stelaxis-red)' : 'var(--stelaxis-amber)';
  return (
    <section
      className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 rounded-xl border px-3.5 py-3 min-w-0"
      style={{
        background: 'color-mix(in srgb, ' + tone + ' 9%, var(--stelaxis-surface))',
        borderColor: 'color-mix(in srgb, ' + tone + ' 30%, var(--stelaxis-border))',
      }}
      aria-label="训练诊断" data-testid="training-diagnostic-card" data-diagnostic-code={diagnostic.code}
    >
      <div className="flex items-start gap-2 min-w-0">
        <AlertTriangle aria-hidden className="w-4 h-4 shrink-0 mt-0.5" style={{ color: tone }} />
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-semibold break-words" data-testid="training-diagnostic-title">{diagnostic.title}</h3>
          <p className="text-xs break-words" style={{ color: 'var(--stelaxis-text-secondary)' }} data-testid="training-diagnostic-suggestion">{diagnostic.suggestion}</p>
          {sessionPreserved && <p className="flex items-center gap-1 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}><Shield aria-hidden className="w-3.5 h-3.5 shrink-0" />云卡已保留</p>}
          {error && <p role="alert" className="text-xs" style={{ color: 'var(--stelaxis-red)' }}>{error}</p>}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 max-w-full">
        {onApply && (
          <Button type="button" variant="primary" size="sm" disabled={busy} aria-busy={busy} data-testid="btn-apply-training-diagnostic" onClick={onApply}>
            <Wrench aria-hidden className="w-3.5 h-3.5" />{busy ? '正在载入' : '应用修复并重试'}
          </Button>
        )}
        {(!onApply || error) && (
          <Button type="button" variant="secondary" size="sm" data-testid="btn-training-diagnostic-details" onClick={manualAction.invoke}>
            {manualAction.label}<ArrowRight aria-hidden className="w-3.5 h-3.5" />
          </Button>
        )}
      </div>
    </section>
  );
};

