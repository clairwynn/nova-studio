# 卷 1：全局 SDK v2 契约、跨插件联动总线与 Apple 极简 UI 规范

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本卷定义贯穿 **Phase 01–20** 的统一技术契约与体验标准。所有插件在各自独立开发阶段必须严格实现本卷接口，以确保双主线（云端炼丹线 & 云端 ComfyUI 线）及 8 插件集合化后的无缝协作与零报错降级。

---

## 1. 插件集合化治理模型（Consolidation Architecture）

### 1.1 物理隔离 + 体验收拢原则
- **物理层**：8 个插件保持独立目录、独立 `nova.plugin.json`、独立 `dist/server.mjs` + `dist/client.mjs`，可各自热启停、热重载、独立升级。
- **体验层**：通过清单元数据 `contributes.group` 与 `contributes.navItems[].hiddenInSidebar` 实现**界面集合化**，避免侧边栏出现过多碎片入口：

| 侧边栏一级入口（仅保留 6 项） | 归属插件 | 集合挂载的子插件能力 |
| :--- | :--- | :--- |
| **总控台** (`/`) | 宿主核心 | 聚合活跃训练、活跃 ComfyUI、算力池余额、自动化队列摘要 |
| **炼丹** (`/p/nova.trainer-studio`) | `nova.trainer-studio` | 内部无缝聚合 `engine-headless-lora`、`engine-custom-script` 配方与版本控制，不再为每个训练引擎单独占一级菜单 |
| **数据集** (`/p/nova.dataset-studio`) | `nova.dataset-studio` | 直接提供「一键以此数据集开炼」跨插件跳转 |
| **ComfyUI** (`/p/nova.workload-comfyui`) | `nova.workload-comfyui` | 独立云端创作主线，内嵌本地 Comfy Desktop 资产面板与云端模型直下入口 |
| **模型与存储** (`/p/nova.storage-cloud`) | `nova.storage-cloud` | 统一模型源、云端缓存池、本地产物与 LoRA 资产归档 |
| **算力与任务**（分组下 2 项） | `nova.provider-colab` / `nova.workflow-automation` | 算力池（无感后台为主，顶栏提供极简状态胶囊）+ 自动化队列与批量实验 |

> 宿主底部固定保留「插件」(`/plugins`) 与「设置」(`/settings`) 两个系统入口；当所有插件被停用时，侧边栏仅展示总控台、插件与设置，零报错。

---

## 2. SDK v2 核心契约定义（`@nova/plugin-sdk`）

> 兼容约束：保持 `apiVersion: "1"` 向下兼容，v2 新能力全部作为**增量可选字段与新注册槽位**引入，或通过 `apiVersion: "2"` 显式声明。

### 2.1 通用可扩展模型画像：`ModelProfile`（`packages/plugin-sdk/src/modelProfile.ts`）

用于彻底解除对具体模型的硬编码锁死，任何新开源图像/视频模型均通过声明式 JSON/YAML Profile 接入：

```ts
import { z } from 'zod';
import { SettingsFieldSchema } from './manifest.js';

export const ModelAssetSourceSchema = z.object({
  role: z.enum(['transformer', 'unet', 'vae', 'text_encoder', 'text_encoder_2', 'lora_base', 'repo', 'auxiliary']),
  sourceType: z.enum(['huggingface', 'modelscope', 'civitai', 'direct_url', 'local_path']),
  repoOrUrl: z.string().min(1),
  revision: z.string().default('main'),
  filename: z.string().optional(),
  targetSubdir: z.string().default(''),
  requiresAuth: z.boolean().default(false),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  approxBytes: z.number().nonnegative().optional(),
});

export const VramRuleSchema = z.object({
  baseModelGb: z.number().positive(),
  quantizedModelGb: z.number().positive(),
  teOffloadSavingGb: z.number().nonnegative().default(0),
  perBatch1024Gb: z.number().nonnegative().default(2.0),
  rank32OverheadGb: z.number().nonnegative().default(0.5),
  minSupportedVramGb: z.number().positive(),
  recommendedVramGb: z.number().positive(),
});

export const ParamConflictRuleSchema = z.object({
  id: z.string().min(1),
  when: z.record(z.unknown()),
  severity: z.enum(['error', 'warning']),
  message: z.string().max(60),
  autoFixPatch: z.record(z.unknown()).optional(),
});

export const ModelProfileSchema = z.object({
  schemaVersion: z.literal(2).default(2),
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
  name: z.string().min(1).max(40),
  family: z.string().min(1), // 例如: anima | moss_image | flux | sdxl | qwen_image | dit_generic
  engineAdapter: z.string().min(1), // 对应训练引擎内部模板适配器名
  tags: z.array(z.string()).default([]),
  isBuiltin: z.boolean().default(false),
  assets: z.array(ModelAssetSourceSchema).min(1),
  vram: VramRuleSchema,
  capabilities: z.object({
    supportsQuantize: z.boolean().default(true),
    quantizeModes: z.array(z.string()).default(['qfloat8', 'fp8', 'none']),
    supportsTeCache: z.boolean().default(true),
    supportsGradientCheckpointing: z.boolean().default(true),
    supportsMidSampling: z.boolean().default(true),
    supportsResume: z.boolean().default(true),
    supportedResolutions: z.array(z.number().int().positive()).default([512, 768, 1024]),
  }),
  defaults: z.object({
    steps: z.number().int().min(50).max(50_000).default(2000),
    learningRate: z.number().positive().default(1e-4),
    loraRank: z.number().int().min(4).max(256).default(32),
    batchSize: z.number().int().min(1).max(16).default(1),
    gradAccum: z.number().int().min(1).max(64).default(4),
    resolution: z.number().int().min(256).max(2048).default(1024),
    saveEvery: z.number().int().min(25).max(10_000).default(250),
    optimizer: z.string().default('adamw8bit'),
    scheduler: z.string().default('constant'),
    dtype: z.enum(['bf16', 'fp16', 'fp32']).default('bf16'),
    quantizeMode: z.string().default('qfloat8'),
    cacheTextEmbeddings: z.boolean().default(false),
    disableSampling: z.boolean().default(true),
    sampleEvery: z.number().int().min(50).max(10_000).default(500),
  }),
  advancedFields: z.array(SettingsFieldSchema).default([]),
  conflictRules: z.array(ParamConflictRuleSchema).default([]),
  estimatedSecPerStepL4: z.number().positive().default(6.0),
  outputFormat: z.enum(['safetensors', 'diffusers']).default('safetensors'),
});

export type ModelAssetSource = z.infer<typeof ModelAssetSourceSchema>;
export type ModelProfile = z.infer<typeof ModelProfileSchema>;
```

### 2.2 云端存储与模型源契约：`StorageCloudProvider`（`packages/plugin-sdk/src/storage.ts`）

```ts
import type { ComputeSession } from './compute.js';
import type { ModelAssetSource } from './modelProfile.js';

export interface CloudDownloadProgress {
  taskId: string;
  assetRole: string;
  sourceLabel: string;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  cacheHit: boolean;
  stage: 'checking_cache' | 'downloading' | 'verifying' | 'linking' | 'done' | 'failed';
}

export interface EnsureAssetsRequest {
  session: ComputeSession;
  assets: ModelAssetSource[];
  remoteTargetDir: string; // 例如 /content/models/<profileId>
  preferMirror?: boolean;
  useRemoteCache?: boolean; // 命中 Drive / 持久化卷缓存时直接软链或秒复制
  hfToken?: string;
  civitaiToken?: string;
  signal?: AbortSignal;
  onProgress?: (p: CloudDownloadProgress) => void;
}

export interface EnsureAssetsResult {
  ok: boolean;
  resolvedPaths: Record<string, string>; // role -> 云端真实路径
  cacheHits: number;
  downloadedBytes: number;
  elapsedMs: number;
  error?: string;
}

export interface ArchiveArtifactRequest {
  localArtifactDir: string;
  runId: string;
  jobName: string;
  targets: {
    localOutputDir?: string;
    comfyLoraDir?: string;
    cloudDriveSubdir?: string;
  };
}

export interface StorageCloudProvider {
  readonly id: string;
  readonly displayName: string;
  ensureAssetsOnSession(req: EnsureAssetsRequest): Promise<EnsureAssetsResult>;
  listCachedModels(): Promise<{ key: string; repoOrUrl: string; sizeBytes: number; location: string; updatedAt: number }[]>;
  evictCacheEntry(key: string): Promise<boolean>;
  archiveArtifacts(req: ArchiveArtifactRequest): Promise<{ ok: boolean; destinations: { target: string; path: string }[]; error?: string }>;
  checkSourceAccess(opts: { sourceType: ModelAssetSource['sourceType']; repoOrUrl: string; token?: string }): Promise<{ ok: boolean; detail: string }>;
}
```

### 2.3 `TrainingEngine` v2 扩展方法（增量加入 `packages/plugin-sdk/src/training.ts`）

```ts
export interface PreflightReport {
  ok: boolean;
  estimatedVramGb: number;
  availableVramGb?: number;
  checks: {
    id: 'disk' | 'token' | 'dataset' | 'vram' | 'smoke' | 'assets';
    label: string;
    ok: boolean;
    severity: 'ok' | 'warning' | 'error';
    detail: string;
  }[];
}

export interface SampleImageEvent {
  step: number;
  promptIndex: number;
  remotePath: string;
  localPreviewPath?: string;
  createdAt: number;
}

export interface TrainingEngineV2Extensions {
  listModelProfiles?(): Promise<ModelProfile[]>;
  importModelProfile?(profile: ModelProfile): Promise<ModelProfile>;
  deleteModelProfile?(profileId: string): Promise<boolean>;
  estimateVramGb?(profile: ModelProfile, config: Record<string, unknown>): number;
  buildSmokeTestScript?(spec: TrainJobSpec, ctx: RemoteTrainContext): string;
  buildGracefulStopScript?(ctx: RemoteTrainContext): string; // 先触发保存当前步 checkpoint 再退出
  buildOnDemandSampleScript?(ctx: RemoteTrainContext, prompt: string): string;
  parseTelemetryLine?(line: string): {
    step?: number;
    totalSteps?: number;
    loss?: number;
    lr?: number;
    vramUsedGb?: number;
    speedText?: string;
    checkpointPath?: string;
    samplePath?: string;
    oomDetected?: boolean;
  } | null;
}
```

### 2.4 自动化与工作流触发契约：`WorkflowAutomationPort`（`packages/plugin-sdk/src/workflow.ts`）

```ts
export interface AutomationJobEnqueueRequest {
  kind: 'train_single' | 'train_resume' | 'train_grid_sweep';
  title: string;
  payload: Record<string, unknown>;
  scheduleAt?: number | null;
  autoRelayOnDisconnect?: boolean;
  autoSwitchAccountOnLowCu?: boolean;
  notifyOnFinish?: boolean;
}

export interface WorkflowAutomationPort {
  readonly id: string;
  enqueue(req: AutomationJobEnqueueRequest): Promise<{ queueId: string }>;
  listQueue(): Promise<{ id: string; title: string; status: 'queued' | 'running' | 'paused' | 'completed' | 'failed'; createdAt: number }[]>;
}
```

### 2.5 全站联动事件总线：`NovaEvent` v2（增量加入 `packages/plugin-sdk/src/plugin.ts`）

```ts
export type NovaEventV2Additions =
  | { type: 'storage.download.progress'; runId?: string; progress: CloudDownloadProgress }
  | { type: 'storage.cache.changed' }
  | { type: 'dataset.ready_for_train'; datasetId: string; datasetName: string }
  | { type: 'train.checkpoint.saved'; runId: string; step: number; remotePath: string; syncedLocalPath?: string }
  | { type: 'train.sample.ready'; runId: string; step: number; previewUrl: string }
  | { type: 'train.artifact.delivered'; runId: string; jobName: string; loraFiles: string[]; comfyImported: boolean }
  | { type: 'comfyui.ready'; runId: string; localUrl: string; sessionName: string }
  | { type: 'workflow.queue.updated'; activeCount: number; queuedCount: number };
```

---

## 3. 跨插件降级契约（Zero-Crash Matrix）

任何插件调用跨插件能力前必须先经 `ctx.registry` 检查可用性，严禁假设对方存在：

| 调用方 | 依赖能力 | 存在时行为 | 缺席/停用时降级行为 |
| :--- | :--- | :--- | :--- |
| `trainer-studio` | `StorageCloudProvider` | 启用多源并发直下 + 云端缓存复用 + 多目标归档 | 退回训练器引擎自带 HF 下载 + 仅分片回传本机 `data/output` |
| `trainer-studio` | `DatasetProvider` | 直接选择已托管数据集 + 展示分桶健康徽章 | 显示引导条并允许直接输入本机文件夹路径或跳转插件中心 |
| `trainer-studio` | `WorkflowAutomationPort` | 开放「加入排队」「批量对比实验」「掉卡自动接力」开关 | 仅保留单次即时启动，自动隐藏队列与批量对比入口 |
| `workload-comfyui` | `StorageCloudProvider` | 一键勾选云端直下底模与 LoRA 到云端 ComfyUI | 退回仅使用 ComfyUI 默认环境 + 本机上传模式 |
| `workload-comfyui` | `trainer-studio` 产物事件 | 侧栏/弹窗列出最近炼成的 LoRA 一键挂载验丹 | 完全独立运行，不显示「最近炼丹权重」分区 |
| `workflow-automation` | `ComputeProvider` | 支持多账号余额检测与自动切号接力 | 退回单账号执行，并在队列项标明「未启用算力池插件」 |

---

## 4. Apple 桌面级极简文案与细节打磨红线

全仓及 8 个插件的所有界面严格遵守以下文案与视觉纪律：

### 4.1 强制清洗的冗余文案模式（禁止出现）

| 违禁类别 | 重构前反例（必须删除） | 重构后标准（Apple 极简） |
| :--- | :--- | :--- |
| **页面副标题自夸技术实现** | `星枢原生驱动 · 多账号独立 Keyring · 自动代理桥接 · 双层防烧卡看门狗 · 原生 OpenSSH 隧道` | **删除整行副标题**（标题仅留 `云端算力`，状态直接用顶部胶囊表达） |
| **教学式长段落卡片说明** | `新建云卡时自动武装 VM 侧独立看门狗（退出客户端仍准点自停）+ 本机时长/花费/余额保底守卫` | 标题 `自动停卡守卫`，说明收进 `?` 悬浮提示 |
| **重复啰嗦按钮文案** | `立即登录首个账号` / `开始抢卡并启动` / `停卡结束计费` | `登录账号` / `开始开卡` / `停卡` |
| **表单项括号内嵌说明书** | `默认自动停卡时长（分钟，空=不限）` / `最小显存门槛（猎卡模式，如 A100 选 70 GB 专挑 80G 卡）` | 标签 `自动停卡` + 右侧单位 `分钟` + `?` 提示；`最小显存` + 胶囊选项 `不限 / 22G / 40G / 70G` |
| **空态堆砌技术名词** | `支持本机文件夹零拷贝联接、多级子目录预览、.zip/.tar/.tar.gz 安全解压与图文标注编辑` | 标题 `暂无数据集`，副文 `导入本地文件夹或压缩包开始训练`（≤18字） |

### 4.2 视觉与交互统一基线
1. **标题长度**：主标题 `2–6` 个汉字，分区标题 `2–8` 个汉字。
2. **渐进披露**：默认首屏只展示 80% 高频操作；高级参数、原始日志、诊断细节默认折叠进抽屉（`InspectorDrawer`）或折叠面板。
3. **数字与状态**：所有数字强制 `tabular-nums` 等宽对齐；运行态/余额/显存/进度优先采用图形化进度条、折线图（`MetricSparkline`）与紧凑状态胶囊，杜绝大段纯文字。
4. **即时反馈**：所有写操作按钮自带加载态与防双击锁；表单校验实时内联提示，绝不让用户点提交后才碰服务端 400。
5. **键盘优先**：`Ctrl+K` 全局命令面板支持跨插件直达；弹窗统一支持 `Esc` 关闭（高危执行中锁定除外）与 `Enter` 确认。
