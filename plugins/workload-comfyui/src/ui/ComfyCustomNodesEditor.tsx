import React, { useEffect, useState } from 'react';
import { Check, Copy, FileCode, Plus, Save, Trash2 } from 'lucide-react';
import { Button, InfoTooltip, Input, Switch, Textarea } from '@stelaxis/ui';
import type { ComfyCustomNodeSpec } from './comfyTypes.js';

export interface ComfyCustomNodesEditorProps {
  nodes: ComfyCustomNodeSpec[];
  onChange: (next: ComfyCustomNodeSpec[]) => void;
  onJsonValidChange?: (valid: boolean) => void;
  onSavePreset: (input: { id: string; name: string; customNodes: ComfyCustomNodeSpec[] }) => Promise<boolean>;
  savingPreset: boolean;
}

function parseNodesJson(raw: string): { ok: true; nodes: ComfyCustomNodeSpec[] } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'JSON 语法无效，请检查格式' };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: '节点清单必须是 JSON 数组' };
  const out: ComfyCustomNodeSpec[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: `第 ${i + 1} 项必须是对象` };
    }
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const repoUrl = typeof rec.repoUrl === 'string' ? rec.repoUrl.trim() : '';
    const ref = typeof rec.ref === 'string' ? rec.ref.trim() : 'main';
    if (!name || !repoUrl.startsWith('https://') || !ref) {
      return { ok: false, error: `第 ${i + 1} 项需包含 name、https:// repoUrl 与 ref` };
    }
    out.push({ name, repoUrl, ref, installRequirements: rec.installRequirements !== false });
  }
  return { ok: true, nodes: out };
}

export const ComfyCustomNodesEditor: React.FC<ComfyCustomNodesEditorProps> = ({
  nodes,
  onChange,
  onJsonValidChange,
  onSavePreset,
  savingPreset,
}) => {
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonDraft, setJsonDraft] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [newName, setNewName] = useState('');
  const [newRepo, setNewRepo] = useState('');
  const [newRef, setNewRef] = useState('main');
  const [newReq, setNewReq] = useState(true);
  const [addError, setAddError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [presetId, setPresetId] = useState('');
  const [presetName, setPresetName] = useState('');

  useEffect(() => {
    if (!jsonMode) {
      setJsonError(null);
      onJsonValidChange?.(true);
    }
  }, [jsonMode, onJsonValidChange]);

  const handleJsonChange = (val: string) => {
    setJsonDraft(val);
    const res = parseNodesJson(val);
    setJsonError(res.ok ? null : res.error);
    onJsonValidChange?.(res.ok);
    if (res.ok) onChange(res.nodes);
  };

  const handleApplyJson = () => {
    const res = parseNodesJson(jsonDraft);
    if (!res.ok) {
      setJsonError(res.error);
      onJsonValidChange?.(false);
      return;
    }
    onChange(res.nodes);
    setJsonError(null);
    onJsonValidChange?.(true);
    setJsonMode(false);
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard?.writeText(jsonMode ? jsonDraft : JSON.stringify(nodes, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleAddNode = () => {
    const name = newName.trim();
    const repoUrl = newRepo.trim();
    const ref = newRef.trim() || 'main';
    if (!name) return setAddError('请填写节点目录名');
    if (!repoUrl.startsWith('https://')) return setAddError('仓库地址须以 https:// 开头');
    if (nodes.some((n) => n.name.toLowerCase() === name.toLowerCase())) return setAddError(`节点 ${name} 已存在`);
    setAddError(null);
    onChange([...nodes, { name, repoUrl, ref, installRequirements: newReq }]);
    setNewName('');
    setNewRepo('');
    setNewRef('main');
  };

  const handleSave = async () => {
    let targetNodes = nodes;
    if (jsonMode) {
      const res = parseNodesJson(jsonDraft);
      if (!res.ok) return setJsonError(res.error);
      targetNodes = res.nodes;
      onChange(targetNodes);
    }
    const id = presetId.trim();
    const name = presetName.trim();
    if (!id || !name) return;
    if (await onSavePreset({ id, name, customNodes: targetNodes })) {
      setSaveOpen(false);
      setPresetId('');
      setPresetName('');
      setJsonMode(false);
    }
  };

  return (
    <div style={{ background: 'var(--stelaxis-surface)', borderColor: 'var(--stelaxis-border)' }} className="rounded-xl border p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium">
          <span>自定义节点清单</span>
          <span className="tabular-nums" style={{ color: 'var(--stelaxis-text-muted)' }}>({nodes.length})</span>
          <InfoTooltip content="仅允许公网 https:// Git 仓库与合法分支或提交哈希" />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="ghost" size="sm" onClick={() => void handleCopyJson()}>
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? '已复制' : '导出 JSON'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              if (jsonMode) setJsonMode(false);
              else {
                setJsonDraft(JSON.stringify(nodes, null, 2));
                setJsonError(null);
                setJsonMode(true);
              }
            }}
          >
            <FileCode className="w-3.5 h-3.5" />
            {jsonMode ? '返回列表' : '编辑 JSON'}
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => setSaveOpen((v) => !v)}>
            <Save className="w-3.5 h-3.5" />
            存为预设
          </Button>
        </div>
      </div>

      {jsonMode ? (
        <div className="space-y-2">
          <Textarea
            rows={5}
            value={jsonDraft}
            onChange={(e) => handleJsonChange(e.target.value)}
            placeholder='[{"name":"ComfyUI-Manager","repoUrl":"https://github.com/ltdrdata/ComfyUI-Manager.git","ref":"main"}]'
            className="font-mono text-xs"
          />
          {jsonError ? <div className="text-xs" style={{ color: 'var(--stelaxis-red)' }}>{jsonError}</div> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setJsonMode(false)}>取消</Button>
            <Button type="button" variant="primary" size="sm" disabled={Boolean(jsonError)} onClick={handleApplyJson}>应用清单</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {nodes.length > 0 ? (
            <div className="space-y-1.5 max-h-36 overflow-y-auto">
              {nodes.map((node, idx) => (
                <div
                  key={`${node.name}-${idx}`}
                  style={{ background: 'var(--stelaxis-surface-elevated)', borderColor: 'var(--stelaxis-border)' }}
                  className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs min-w-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium truncate">
                      {node.name}{' '}
                      <span className="font-mono text-[11px]" style={{ color: 'var(--stelaxis-text-muted)' }}>@{node.ref}</span>
                    </div>
                    <div className="font-mono text-[11px] truncate" style={{ color: 'var(--stelaxis-text-secondary)' }}>{node.repoUrl}</div>
                  </div>
                  <Button type="button" variant="ghost" size="sm" aria-label={`移除节点 ${node.name}`} onClick={() => onChange(nodes.filter((_, i) => i !== idx))}>
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-xs py-1.5 text-center" style={{ color: 'var(--stelaxis-text-muted)' }}>暂未添加自定义节点</div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="节点目录名" className="sm:col-span-3 h-8 text-xs" />
            <Input value={newRepo} onChange={(e) => setNewRepo(e.target.value)} placeholder="https://github.com/org/repo.git" className="sm:col-span-6 h-8 text-xs font-mono" />
            <Input value={newRef} onChange={(e) => setNewRef(e.target.value)} placeholder="main" className="sm:col-span-3 h-8 text-xs font-mono" />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Switch checked={newReq} onChange={setNewReq} label="安装 requirements.txt" />
            <Button type="button" variant="secondary" size="sm" onClick={handleAddNode}>
              <Plus className="w-3.5 h-3.5" />
              添加节点
            </Button>
          </div>
          {addError ? <div className="text-xs" style={{ color: 'var(--stelaxis-red)' }}>{addError}</div> : null}
        </div>
      )}

      {saveOpen ? (
        <div style={{ borderColor: 'var(--stelaxis-border)' }} className="pt-2.5 border-t grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
          <Input value={presetId} onChange={(e) => setPresetId(e.target.value)} placeholder="预设 ID（如 my-anima）" className="sm:col-span-4 h-8 text-xs font-mono" />
          <Input value={presetName} onChange={(e) => setPresetName(e.target.value)} placeholder="显示名称" className="sm:col-span-5 h-8 text-xs" />
          <Button type="button" variant="primary" size="sm" disabled={savingPreset || !presetId.trim() || !presetName.trim()} onClick={() => void handleSave()} className="sm:col-span-3 h-8">
            {savingPreset ? '保存中...' : '保存预设'}
          </Button>
        </div>
      ) : null}
    </div>
  );
};
