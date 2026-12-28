import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileCode, Upload } from 'lucide-react';
import type { ModelProfile, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Modal, Select, Textarea } from '@stelaxis/ui';
import type { EngineCatalogItem } from './wizardTypes.js';

export interface ProfileImportModalProps {
  open: boolean;
  onClose: () => void;
  host: PluginClientHost;
  pluginId: string;
  engines: EngineCatalogItem[];
  defaultEngineId: string;
  onImported: (profile: ModelProfile, engineId: string) => Promise<void> | void;
}

interface PreviewSummary {
  format: 'JSON' | 'YAML';
  ok: boolean;
  error?: string;
  id?: string;
  name?: string;
  family?: string;
  engineAdapter?: string;
  minVramGb?: number;
}

function inspectProfileDraft(raw: string): PreviewSummary | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { format: 'JSON', ok: false, error: '根结构必须为 JSON 对象' };
      }
      const obj = parsed as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      const family = typeof obj.family === 'string' ? obj.family.trim() : '';
      const engineAdapter = typeof obj.engineAdapter === 'string' ? obj.engineAdapter.trim() : '';
      const vram = obj.vram && typeof obj.vram === 'object' ? (obj.vram as Record<string, unknown>) : null;
      const minVramGb = typeof vram?.minSupportedVramGb === 'number' ? vram.minSupportedVramGb : undefined;
      if (!id || !name || !family || !engineAdapter) {
        return { format: 'JSON', ok: false, error: '缺少必填字段（id / name / family / engineAdapter）' };
      }
      if (!Array.isArray(obj.assets) || obj.assets.length === 0) {
        return { format: 'JSON', ok: false, error: 'assets 至少需要 1 项模型资产' };
      }
      return { format: 'JSON', ok: true, id, name, family, engineAdapter, minVramGb };
    } catch (err) {
      return {
        format: 'JSON',
        ok: false,
        error: `JSON 语法错误：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^\t/.test(line) || /^ +\t/.test(line)) {
      return { format: 'YAML', ok: false, error: `第 ${i + 1} 行不允许使用 Tab 缩进` };
    }
    if (/:\s+[&*][A-Za-z0-9_-]+/.test(line)) {
      return { format: 'YAML', ok: false, error: `第 ${i + 1} 行禁止使用 YAML 锚点或别名` };
    }
  }
  const pickYaml = (key: string): string => {
    const m = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm').exec(text);
    if (!m) return '';
    const rawVal = m[1]!.trim();
    if (rawVal.startsWith('"') || rawVal.startsWith("'")) {
      const q = rawVal[0]!;
      const end = rawVal.indexOf(q, 1);
      return end > 0 ? rawVal.slice(1, end).trim() : rawVal.slice(1).trim();
    }
    return rawVal.replace(/\s+#.*$/, '').trim();
  };
  const id = pickYaml('id');
  const name = pickYaml('name');
  const family = pickYaml('family');
  const engineAdapter = pickYaml('engineAdapter');
  const minRaw = /^\s+minSupportedVramGb\s*:\s*([0-9.]+)/m.exec(text);
  const minVramGb = minRaw ? Number(minRaw[1]) : undefined;
  if (!id || !name || !family || !engineAdapter) {
    return { format: 'YAML', ok: false, error: 'YAML 缺少必填顶层字段（id / name / family / engineAdapter）' };
  }
  return { format: 'YAML', ok: true, id, name, family, engineAdapter, minVramGb };
}

export const ProfileImportModal: React.FC<ProfileImportModalProps> = ({
  open,
  onClose,
  host,
  pluginId,
  engines,
  defaultEngineId,
  onImported,
}) => {
  const importableEngines = useMemo(() => engines.filter((e) => e.supportsProfileImport), [engines]);
  const [engineId, setEngineId] = useState(defaultEngineId);
  const [rawText, setRawText] = useState('');
  const [importing, setImporting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setSubmitError(null);
    if (defaultEngineId && importableEngines.some((e) => e.id === defaultEngineId)) {
      setEngineId(defaultEngineId);
    } else if (importableEngines[0]) {
      setEngineId(importableEngines[0].id);
    }
  }, [open, defaultEngineId, importableEngines]);

  const preview = useMemo(() => inspectProfileDraft(rawText), [rawText]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSubmitError(null);
    try {
      setRawText(await file.text());
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = async () => {
    if (!rawText.trim() || !preview?.ok || !engineId || importing) return;
    setImporting(true);
    setSubmitError(null);
    try {
      const res = await host.fetchJson<{ ok: boolean; engineId: string; profile: ModelProfile }>(
        `/api/plugins/${pluginId}/profiles/import`,
        {
          method: 'POST',
          body: JSON.stringify({ engineId, raw: rawText }),
        },
      );
      host.toast('success', '模型画像已导入', res.profile.name);
      setRawText('');
      await onImported(res.profile, res.engineId || engineId);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSubmitError(msg);
      host.toast('error', '导入画像失败', msg);
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      open={open}
      title="导入模型画像"
      maxWidthClass="max-w-xl"
      onClose={onClose}
      closeDisabled={importing}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {importableEngines.length > 1 ? (
            <div className="flex-1 min-w-[180px]">
              <Select value={engineId} onChange={(e) => setEngineId(e.target.value)}>
                {importableEngines.map((eng) => (
                  <option key={eng.id} value={eng.id}>
                    {eng.displayName}
                  </option>
                ))}
              </Select>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
              <FileCode className="w-3.5 h-3.5" />
              <span>支持 JSON 或 YAML 格式</span>
            </div>
          )}
          <input ref={fileRef} type="file" accept=".json,.yaml,.yml" className="hidden" onChange={handleFileChange} />
          <Button variant="secondary" size="sm" disabled={importing} onClick={() => fileRef.current?.click()}>
            <Upload className="w-3.5 h-3.5" />
            选择本地文件
          </Button>
        </div>

        <Textarea
          rows={10}
          className="font-mono text-xs"
          placeholder={'粘贴 ModelProfile JSON 或 YAML 内容'}
          value={rawText}
          onChange={(e) => {
            setRawText(e.target.value);
            setSubmitError(null);
          }}
        />

        {preview ? (
          preview.ok ? (
            <div
              style={{ background: 'rgba(52,199,89,0.09)', borderColor: 'rgba(52,199,89,0.28)' }}
              className="rounded-xl border px-3.5 py-2.5 text-xs space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--stelaxis-green)' }}>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>语法预检通过</span>
                </div>
                <Badge tone="neutral">{preview.format}</Badge>
              </div>
              <div className="flex flex-wrap gap-2 tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                <span>ID：{preview.id}</span>
                <span>名称：{preview.name}</span>
                <span>家族：{preview.family}</span>
                {typeof preview.minVramGb === 'number' ? <span>最低显存：{preview.minVramGb} GB</span> : null}
              </div>
            </div>
          ) : (
            <div
              style={{
                background: 'rgba(255,59,48,0.09)',
                borderColor: 'rgba(255,59,48,0.28)',
                color: 'var(--stelaxis-red)',
              }}
              className="rounded-xl border px-3.5 py-2.5 text-xs flex items-center gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span className="break-words">{preview.error}</span>
            </div>
          )
        ) : null}

        {submitError ? (
          <div
            style={{
              background: 'rgba(255,59,48,0.09)',
              borderColor: 'rgba(255,59,48,0.28)',
              color: 'var(--stelaxis-red)',
            }}
            className="rounded-xl border px-3.5 py-2.5 text-xs flex items-center gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="break-words">{submitError}</span>
          </div>
        ) : null}

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" disabled={importing} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={!preview?.ok || !engineId || importing}
            onClick={() => void handleSubmit()}
          >
            {importing ? '导入中...' : '确认导入'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
