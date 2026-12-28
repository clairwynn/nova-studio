import React from 'react';
import { AlertTriangle, ArrowRight, Check, Database, RefreshCw, Sparkles, Trash2, Upload } from 'lucide-react';
import type { ModelProfile, TrainingRecipe } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, EmptyState, Input, Select } from '@stelaxis/ui';
import type {
  CatalogResponse,
  DatasetCatalogItem,
  EngineCatalogItem,
  UserTrainingPreset,
  WizardFormState,
} from './wizardTypes.js';
import type { FavoriteSource } from './useFavoriteSource.js';
import { useTrainingDeletion } from './useTrainingDeletion.js';

export interface Step1DatasetModelProps {
  catalog: CatalogResponse;
  state: WizardFormState;
  currentEngine: EngineCatalogItem | null;
  updateMsg: string;
  checkingUpdate: boolean;
  deletingId: string | null;
  onSelectDataset: (dataset: DatasetCatalogItem) => void;
  onLocalDatasetPath?: (path: string) => void;
  onPickLocalDataset?: () => void;
  favoriteSource?: FavoriteSource | null;
  onClearFavorite?: () => void;
  onSelectEngine: (engineId: string) => void;
  onSelectProfile: (profile: ModelProfile) => void;
  onSelectRecipe: (recipe: TrainingRecipe) => void;
  onSelectPreset: (preset: UserTrainingPreset) => void;
  onOpenImportProfile: () => void;
  onDeleteProfile: (profile: ModelProfile, engineId: string) => void | Promise<boolean>;
  onDeletePreset: (preset: UserTrainingPreset) => void | Promise<boolean>;
  onCheckUpdate: () => void;
  onNavigate: (path: string) => void;
  onNext: () => void;
}

const WARN_BOX = { background: 'rgba(255,149,0,0.09)', borderColor: 'rgba(255,149,0,0.28)', color: 'var(--stelaxis-amber)' };
const cardStyle = (selected: boolean) => ({
  background: selected ? 'var(--stelaxis-accent-soft)' : 'var(--stelaxis-surface)',
  borderColor: selected ? 'var(--stelaxis-accent)' : 'var(--stelaxis-border)',
});

export const Step1DatasetModel: React.FC<Step1DatasetModelProps> = ({
  catalog, state, currentEngine, updateMsg, checkingUpdate, deletingId,
  onSelectDataset, onSelectEngine, onSelectProfile, onSelectRecipe, onSelectPreset,
  onOpenImportProfile, onDeleteProfile, onDeletePreset, onCheckUpdate, onNavigate, onNext,
  onLocalDatasetPath, onPickLocalDataset, favoriteSource, onClearFavorite,
}) => {
  const deletion = useTrainingDeletion(onDeleteProfile, onDeletePreset);
  const hasSelection = Boolean((state.datasetId || state.localDatasetPath?.trim()) && state.engineId
    && (state.profileId || state.recipeId) && (!favoriteSource || 'favorite' in favoriteSource));
  const profiles = currentEngine?.profiles ?? [];
  const recipes = currentEngine?.recipes ?? [];
  const datasetNameCounts = new Map<string, number>();
  for (const dataset of catalog.datasets) datasetNameCounts.set(dataset.name, (datasetNameCounts.get(dataset.name) ?? 0) + 1);

  return (
    <div className="space-y-4 min-w-0">
      <Card elevated className="min-w-0">
        <CardHeader>
          <div className="flex items-center gap-2 min-w-0">
            <Database className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
            <CardTitle>数据集</CardTitle>
            {catalog.datasets.length > 0 && <Badge tone="neutral" className="tabular-nums">{catalog.datasets.length} 个</Badge>}
          </div>
          {catalog.hasDatasetProvider && (
            <Button variant="ghost" size="sm" onClick={() => onNavigate(catalog.datasetManagePath || '/plugins')}>管理数据集</Button>
          )}
        </CardHeader>
        <CardContent>
          {onLocalDatasetPath && (!catalog.hasDatasetProvider || state.localDatasetPath) ? (
            <div className="space-y-2">
              <label className="text-xs font-medium" htmlFor="trainer-local-dataset-path">本机数据文件夹</label>
              <div className="flex flex-wrap items-center gap-2">
                <Input id="trainer-local-dataset-path" value={state.localDatasetPath ?? ''} onChange={(e) => onLocalDatasetPath(e.target.value)} placeholder="输入训练图片所在的绝对路径" className="flex-1 min-w-52" />
                {onPickLocalDataset && <Button variant="secondary" size="sm" onClick={onPickLocalDataset}>选择文件夹</Button>}
                {catalog.hasDatasetProvider && <Button variant="ghost" size="sm" onClick={() => onLocalDatasetPath('')}>选择数据集</Button>}
              </div>
            </div>
          ) : !catalog.hasDatasetProvider ? (
            <div style={WARN_BOX} className="rounded-xl border px-3.5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>数据集插件未启用，请前往插件中心开启后再选择数据</span>
              </div>
              <Button variant="secondary" size="sm" onClick={() => onNavigate('/plugins')}>前往插件中心</Button>
            </div>
          ) : catalog.datasets.length === 0 ? (
            <EmptyState
              title="暂无数据集"
              description="先导入图片目录或压缩包"
              action={<Button variant="primary" size="sm" onClick={() => onNavigate(catalog.datasetManagePath || '/plugins')}>前往导入</Button>}
            />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 min-w-0">
              {catalog.datasets.map((ds) => {
                const selected = ds.id === state.datasetId && ds.providerId === state.datasetProviderId;
                const h = ds.health;
                const issueCount = h ? h.corruptedCount + h.captionReadErrorCount : 0;
                const imgCount = h ? h.totalImages : ds.fileCount;
                const duplicateName = (datasetNameCounts.get(ds.name) ?? 0) > 1;
                const origin = duplicateName && [
                  ds.localPath.split(/[\\/]+/).filter(Boolean).slice(-2).join(' / '),
                  `${ds.providerId} / ${ds.id}`,
                ].filter(Boolean).join(' · ');
                return (
                  <div data-testid={`dataset-summary-${ds.id}`} data-dataset-provider={ds.providerId} key={`${ds.providerId}:${ds.id}`} style={cardStyle(selected)} className="relative min-w-0 space-y-2 rounded-xl border p-3.5 text-left transition-colors">
                    <button type="button" data-testid={`dataset-card-${ds.id}`} aria-label={origin ? `选择 ${ds.name}，${origin}` : `选择 ${ds.name}`} aria-pressed={selected}
                      onClick={() => onSelectDataset(ds)} className="absolute inset-0 z-10 cursor-pointer rounded-xl focus-visible:outline-2 focus-visible:outline-[var(--stelaxis-accent)]" />
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span className="text-sm font-semibold [overflow-wrap:anywhere]">{ds.name}</span>
                      {selected && <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />}
                    </div>
                    {origin && <div data-testid="trainer-dataset-origin" className="text-xs [overflow-wrap:anywhere]" style={{ color: 'var(--stelaxis-text-muted)' }}>{origin}</div>}
                    <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                      <Badge tone="neutral">{imgCount} 张</Badge>
                      {h?.status === 'ready' && <Badge tone="success">健康</Badge>}
                      {h?.status === 'empty' && <Badge tone="danger">空数据集</Badge>}
                      {h && h.missingCaptionCount > 0 && <Badge tone="warning">缺标注 {h.missingCaptionCount}</Badge>}
                      {issueCount > 0 && <Badge tone="danger">损坏/读错 {issueCount}</Badge>}
                      {h && h.suggestedResolution > 0 && <Badge tone="neutral">建议 {h.suggestedResolution}</Badge>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Card elevated className="min-w-0">
        <CardHeader className="flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />
            <CardTitle>引擎与模型</CardTitle>
            {currentEngine && <Badge tone="neutral">{currentEngine.versionInfo.pinnedRef}</Badge>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {currentEngine?.supportsUpdateCheck && (
              <Button variant="ghost" size="sm" disabled={checkingUpdate} onClick={onCheckUpdate}>
                <RefreshCw className="w-3.5 h-3.5" />
                {checkingUpdate ? '检查中...' : '检查更新'}
              </Button>
            )}
            <Button variant="secondary" size="sm" disabled={!currentEngine?.supportsProfileImport} onClick={onOpenImportProfile}>
              <Upload className="w-3.5 h-3.5" />
              导入画像
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {favoriteSource && <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="trainer-storage-favorite">
            <Badge tone={'error' in favoriteSource ? 'warning' : 'accent'}>云存储模型收藏</Badge>
            <span>{'favorite' in favoriteSource ? [favoriteSource.favorite.name, favoriteSource.favorite.filename, favoriteSource.favorite.revision].filter(Boolean).join(' · ') : 'error' in favoriteSource ? favoriteSource.error : '正在核验收藏…'}</span>
            <Button size="sm" variant="ghost" onClick={onClearFavorite}>取消使用收藏</Button>
          </div>}
          {catalog.engines.length === 0 ? (
            <div style={WARN_BOX} className="rounded-xl border px-3.5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>未启用训练引擎插件</span>
              </div>
              <Button variant="secondary" size="sm" onClick={() => onNavigate('/plugins')}>前往插件中心</Button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <label htmlFor="trainer-engine-select" className="text-xs font-medium shrink-0">训练引擎</label>
                <div className="flex-1 min-w-[200px] max-w-md">
                  <Select id="trainer-engine-select" value={state.engineId} onChange={(e) => onSelectEngine(e.target.value)}>
                    {catalog.engines.map((eng) => <option key={eng.id} value={eng.id}>{eng.displayName}</option>)}
                  </Select>
                </div>
              </div>
              {updateMsg && <div className="text-xs px-3 py-2 rounded-xl" style={{ background: 'var(--stelaxis-surface)' }}>{updateMsg}</div>}
              {profiles.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                  {profiles.map((prof) => {
                    const selected = prof.id === state.profileId;
                    const busyDel = deletingId === `profile:${prof.id}`;
                    return (
                      <div
                        key={prof.id}
                        data-testid={`profile-card-${prof.id}`}
                        role="button"
                        tabIndex={0}
                        aria-pressed={selected}
                        onClick={() => onSelectProfile(prof)}
                        onKeyDown={(e) => { if (e.target === e.currentTarget && !e.nativeEvent.isComposing && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onSelectProfile(prof); } }}
                        style={cardStyle(selected)}
                        className="rounded-xl border p-3.5 space-y-2 transition cursor-pointer min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--stelaxis-accent)]"
                      >
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <div className="min-w-0">
                            <div className="text-[13px] font-semibold truncate">{prof.name}</div>
                            <div className="text-[11px] mt-0.5 tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                              {prof.family} · 最低 {prof.vram.minSupportedVramGb} GB · 推荐 {prof.vram.recommendedVramGb} GB
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {!prof.isBuiltin && (
                              <Button
                                type="button" variant="ghost" size="sm" disabled={busyDel} aria-label={`删除画像 ${prof.name}`} data-testid={`trainer-delete-profile-${prof.id}`}
                                onClick={(e) => { e.stopPropagation(); deletion.requestProfile(prof, state.engineId); }}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </Button>
                            )}
                            {selected && <Check className="w-3.5 h-3.5" style={{ color: 'var(--stelaxis-accent)' }} />}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={prof.isBuiltin ? 'neutral' : 'accent'}>{prof.isBuiltin ? '内置' : '自定义'}</Badge>
                          {prof.capabilities.supportsQuantize && <Badge tone="neutral">支持量化</Badge>}
                          {prof.tags.slice(0, 2).map((tag) => <Badge key={tag} tone="neutral">{tag}</Badge>)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : recipes.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                  {recipes.map((rec) => {
                    const selected = rec.id === state.recipeId && !state.profileId;
                    return (
                      <button
                        key={rec.id} type="button" aria-pressed={selected} onClick={() => onSelectRecipe(rec)}
                        style={cardStyle(selected)} className="text-left rounded-xl border p-3.5 space-y-1.5 transition cursor-pointer min-w-0"
                      >
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <span className="text-[13px] font-semibold truncate">{rec.name}</span>
                          {selected && <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--stelaxis-accent)' }} />}
                        </div>
                        <div className="flex flex-wrap gap-1.5 tabular-nums">
                          <Badge tone="neutral">{rec.modelArch}</Badge>
                          <Badge tone="neutral">推荐 {rec.recommendedGpu}</Badge>
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </>
          )}

          {catalog.presets.length > 0 && (
            <div className="pt-3 space-y-2.5" style={{ borderTop: '1px solid var(--stelaxis-border)' }}>
              <div className="text-xs font-medium" style={{ color: 'var(--stelaxis-text-secondary)' }}>我的预设</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 min-w-0">
                {catalog.presets.map((preset) => (
                  <div
                    key={preset.id} role="button" tabIndex={0} onClick={() => onSelectPreset(preset)}
                    onKeyDown={(e) => { if (e.target === e.currentTarget && !e.nativeEvent.isComposing && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onSelectPreset(preset); } }}
                    style={{ background: 'var(--stelaxis-surface)', borderColor: 'var(--stelaxis-border)' }}
                    className="rounded-xl border px-3 py-2.5 flex items-center justify-between gap-2 cursor-pointer hover:opacity-90 min-w-0"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold truncate">{preset.name}</div>
                      <div className="text-[11px] truncate tabular-nums" style={{ color: 'var(--stelaxis-text-secondary)' }}>
                        {preset.profileId}{preset.hardware ? ` · ${preset.hardware}` : ''}
                      </div>
                    </div>
                    <Button
                      type="button" variant="ghost" size="sm" disabled={deletingId === `preset:${preset.id}`}
                      aria-label={`删除预设 ${preset.name}`} data-testid={`trainer-delete-preset-${preset.id}`}
                      onClick={(e) => { e.stopPropagation(); deletion.requestPreset(preset); }}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex items-center justify-between gap-3">
        <span className="text-xs" style={{ color: 'var(--stelaxis-text-secondary)' }}>
          {!state.datasetId && !state.localDatasetPath?.trim() ? '请选择训练数据' : !state.engineId ? '请启用训练引擎' : ''}
        </span>
        <Button variant="primary" disabled={!hasSelection} onClick={onNext}>
          下一步
          <ArrowRight className="w-3.5 h-3.5" />
        </Button>
      </div>
      {deletion.dialog}
    </div>
  );
};
