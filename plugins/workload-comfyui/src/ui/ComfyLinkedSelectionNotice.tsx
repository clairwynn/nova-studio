import React from 'react';
import { Link2 } from 'lucide-react';
import { Button, Card, CardContent } from '@stelaxis/ui';
import type { ComfySelectionPreview } from '../comfySelectionTypes.js';

const CATEGORY: Record<string, string> = {
  base_model: '底模', vae: 'VAE', lora: 'LoRA', text_encoder: '文本编码器', controlnet: 'ControlNet',
};

export const ComfyLinkedSelectionNotice: React.FC<{
  preview?: ComfySelectionPreview;
  clear: () => void;
  onSync?: () => void;
  syncing?: boolean;
}> = ({ preview, clear, onSync, syncing }) => (
  <Card>
    <CardContent className="flex flex-wrap items-center justify-between gap-3" data-testid="comfy-linked-selection">
      <div className="flex min-w-0 items-start gap-2.5" aria-live="polite">
        <Link2 className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
        <div className="min-w-0 space-y-1">
          <div className="text-xs font-semibold">从其他插件选择的模型</div>
          {preview?.ok ? (
            <div className="space-y-1 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              {preview.delivery ? <p className="break-all">训练交付 · {preview.delivery.fileName}</p> : null}
              {preview.storage ? <p className="break-all">模型收藏 · {preview.storage.label} · {CATEGORY[preview.storage.category] ?? '模型'}</p> : null}
            </div>
          ) : <p className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>{preview ? preview.error || '关联模型不可用，请重新选择' : '正在核对关联模型…'}</p>}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {onSync ? <Button type="button" variant="primary" size="sm" data-testid="btn-sync-linked-delivery" disabled={syncing} onClick={onSync}>{syncing ? '同步中…' : '同步到会话'}</Button> : null}
        <Button type="button" variant="secondary" size="sm" data-testid="btn-clear-comfy-selection" onClick={clear}>清除选择</Button>
      </div>
    </CardContent>
  </Card>
);
