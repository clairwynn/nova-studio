import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Save, ShieldCheck, CheckCircle2, XCircle, RefreshCw } from 'lucide-react';
import type { SettingsField } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, SchemaForm } from '@nova/ui';
import { apiFetch } from '../lib/api.js';
import { pickDirectory, pickFile } from '../lib/desktopBridge.js';
import { useTheme, type ThemeMode } from '../lib/theme.js';
import { useToast } from '../lib/toast.js';

interface SettingsScope {
  scope: string;
  title: string;
  description: string;
  fields: SettingsField[];
  values: Record<string, unknown>;
}

interface HealthItem {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export const SettingsPage: React.FC = () => {
  const { toast } = useToast();
  const { setMode } = useTheme();
  const query = useQuery({
    queryKey: ['settings'],
    queryFn: () => apiFetch<{ scopes: SettingsScope[] }>('/api/core/settings'),
  });

  const [drafts, setDrafts] = useState<Record<string, Record<string, unknown>>>({});
  const [dirtyKeys, setDirtyKeys] = useState<Record<string, Set<string>>>({});
  const [savingScope, setSavingScope] = useState<string | null>(null);
  const [healthChecks, setHealthChecks] = useState<HealthItem[] | null>(null);
  const [checking, setChecking] = useState(false);

  // Merge fresh server values per-key ONLY for non-dirty keys so SSE settings.changed never wipes unsaved edits
  useEffect(() => {
    if (!query.data) return;
    setDrafts((prev) => {
      const next: Record<string, Record<string, unknown>> = { ...prev };
      for (const s of query.data.scopes) {
        const dirty = dirtyKeys[s.scope];
        if (!dirty || dirty.size === 0) {
          next[s.scope] = { ...s.values };
        } else {
          const merged: Record<string, unknown> = { ...s.values };
          const currentDraft = prev[s.scope] ?? {};
          for (const k of dirty) {
            if (k in currentDraft) merged[k] = currentDraft[k];
          }
          next[s.scope] = merged;
        }
      }
      return next;
    });
  }, [query.data, dirtyKeys]);

  const handleSave = async (scope: string) => {
    setSavingScope(scope);
    try {
      const dirty = dirtyKeys[scope];
      const fullDraft = drafts[scope] ?? {};
      const payload: Record<string, unknown> = {};
      if (dirty && dirty.size > 0) {
        for (const k of dirty) {
          payload[k] = fullDraft[k];
        }
      }
      const res = await apiFetch<{ values?: Record<string, unknown> }>(
        `/api/core/settings/${encodeURIComponent(scope)}`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        },
      );
      if (scope === 'core' && typeof payload.theme === 'string') {
        setMode(payload.theme as ThemeMode, false);
      }
      setDirtyKeys((prev) => {
        const next = { ...prev };
        delete next[scope];
        return next;
      });
      if (res.values) {
        setDrafts((prev) => ({ ...prev, [scope]: { ...res.values } }));
      }
      toast('success', '设置已保存', `作用域：${scope}`);
    } catch (err) {
      toast('error', '保存设置失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingScope(null);
    }
  };

  const handleHealthCheck = async () => {
    setChecking(true);
    try {
      const checks: HealthItem[] = [];
      const [core, caps] = await Promise.all([
        apiFetch<{ ok: boolean; pluginsActive: number; version: string }>('/api/core/health'),
        apiFetch<{
          computeProviders: { id: string; displayName: string }[];
          hasDatasetProvider: boolean;
        }>('/api/core/capabilities'),
      ]);
      checks.push({
        id: 'core',
        label: 'Nova Studio 微内核服务',
        ok: core.ok,
        detail: `v${core.version} · ${core.pluginsActive} 个插件活跃`,
      });

      // Dynamically probe every registered compute provider
      if (caps.computeProviders.length === 0) {
        checks.push({ id: 'compute', label: '云端算力插件', ok: false, detail: '未启用任何算力插件' });
      } else {
        for (const cp of caps.computeProviders) {
          try {
            const res = await apiFetch<{ ok: boolean; checks: HealthItem[] }>(
              `/api/plugins/${encodeURIComponent(cp.id)}/health`,
            );
            checks.push(...res.checks.map((c) => ({ ...c, id: `${cp.id}:${c.id}` })));
          } catch {
            checks.push({ id: cp.id, label: cp.displayName, ok: false, detail: '健康检查路由未响应' });
          }
        }
      }

      // Probe Dataset root
      try {
        const ds = await apiFetch<{ root: string; datasets: unknown[] }>('/api/plugins/nova.dataset-studio/list');
        checks.push({
          id: 'datasets',
          label: '数据集目录',
          ok: Boolean(ds.root),
          detail: `${ds.root}（${ds.datasets.length} 个数据集）`,
        });
      } catch {
        checks.push({ id: 'datasets', label: '数据集插件', ok: false, detail: '未启用或不可用' });
      }

      // Probe ComfyUI metadata (read-only, never touches installations.json)
      try {
        const comfy = await apiFetch<{ desktopExists: boolean; workflowsDir: string; workflowCount: number }>(
          '/api/plugins/nova.workload-comfyui/meta',
        );
        checks.push({
          id: 'comfyui',
          label: 'ComfyUI 本地资产与工作流',
          ok: Boolean(comfy.workflowsDir) || comfy.desktopExists,
          detail: comfy.workflowsDir
            ? `已扫描 ${comfy.workflowCount} 个工作流 · Desktop ${comfy.desktopExists ? '就绪' : '未配置'}`
            : '可选：可在下方配置本机工作流与 Comfy Desktop 路径',
        });
      } catch {
        // ComfyUI plugin may be disabled
      }

      setHealthChecks(checks);
      const allOk = checks.every((c) => c.ok);
      toast(allOk ? 'success' : 'warning', allOk ? '全部环境联通自检通过' : '自检完成，部分项需配置');
    } catch (err) {
      toast('error', '自检失败', err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto px-7 py-7 space-y-6">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">系统设置</h1>
          <p className="text-[13px] mt-1" style={{ color: 'var(--nova-text-secondary)' }}>
            所有路径与密钥仅保存于本机 SQLite（零硬编码），各插件设置由清单 Schema 自动渲染
          </p>
        </div>
        <Button variant="secondary" disabled={checking} onClick={handleHealthCheck}>
          <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
          一键环境自检
        </Button>
      </div>

      {healthChecks ? (
        <Card elevated>
          <CardHeader>
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4" style={{ color: 'var(--nova-accent)' }} />
              <CardTitle>环境联通自检结果</CardTitle>
            </div>
          </CardHeader>
          <CardContent className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {healthChecks.map((item) => (
              <div
                key={item.id}
                style={{ background: 'var(--nova-surface)', border: '1px solid var(--nova-border)' }}
                className="p-3 rounded-xl flex items-start gap-2.5"
              >
                {item.ok ? (
                  <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: 'var(--nova-green)' }} />
                ) : (
                  <XCircle className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: 'var(--nova-amber)' }} />
                )}
                <div className="min-w-0">
                  <div className="text-xs font-medium">{item.label}</div>
                  <div className="text-[11px] mt-0.5 break-all" style={{ color: 'var(--nova-text-secondary)' }}>
                    {item.detail}
                  </div>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {(query.data?.scopes ?? []).map((scope) => {
        const isDirty = (dirtyKeys[scope.scope]?.size ?? 0) > 0;
        return (
          <Card key={scope.scope} elevated>
            <CardHeader>
              <div>
                <div className="flex items-center gap-2">
                  <CardTitle>{scope.title}</CardTitle>
                  {isDirty ? <Badge tone="warning">未保存</Badge> : null}
                </div>
                <p className="text-xs mt-0.5" style={{ color: 'var(--nova-text-secondary)' }}>
                  {scope.description}
                </p>
              </div>
              <Button
                variant="primary"
                size="sm"
                disabled={savingScope === scope.scope}
                onClick={() => handleSave(scope.scope)}
              >
                <Save className="w-3.5 h-3.5" />
                {savingScope === scope.scope ? '保存中...' : '保存'}
              </Button>
            </CardHeader>
            <CardContent>
              <SchemaForm
                fields={scope.fields}
                values={drafts[scope.scope] ?? {}}
                onChange={(key, value) => {
                  setDirtyKeys((prev) => {
                    const nextSet = new Set(prev[scope.scope] ?? []);
                    nextSet.add(key);
                    return { ...prev, [scope.scope]: nextSet };
                  });
                  setDrafts((prev) => ({
                    ...prev,
                    [scope.scope]: { ...(prev[scope.scope] ?? {}), [key]: value },
                  }));
                }}
                onPickFolder={(title) => pickDirectory(title)}
                onPickFile={(title) => pickFile({ title })}
              />
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
};
