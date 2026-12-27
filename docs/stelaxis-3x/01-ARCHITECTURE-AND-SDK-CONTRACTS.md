# 01 · 架构重构与 SDK v3 契约

本文档定义 `Stelaxis` 3.x 的全量标识更名、插件合并/拆分去向、SDK v3 接口增量、跨插件降级表与公共锁契约。前置基线为 **3.0（P01–P20 完成后）**。

## 1. 全量标识更名映射

采用干净切换策略，一次性完成对外与内部标识统一。代码里不再保留旧前缀运行时兼容别名（历史 SQLite `runs` 行由只读视图适配器解析展示）。

| 类别 | 旧标识（3.0 基线） | 新标识（Stelaxis 3.x） |
| :--- | :--- | :--- |
| 显示名称 / 窗口标题 | `星枢 Nova Studio`（`tauri.conf.json:3,15`） | `Stelaxis` |
| Tauri 应用 ID | `studio.nova.desktop`（`tauri.conf.json:5`） | `app.stelaxis.desktop` |
| Tauri 壳标识与文案（P20 已拆为 `main.rs` + `sidecar.rs`） | `main.rs` 第 `22/23/58/65/72/80-85/91/108/114-115/148/166/178/201/238/266/269/272/289` 行（含 `nova-main`、`nova://request-quit`、`NOVA_DESKTOP_NONINTERACTIVE`、`NovaStudio/logs`、`星枢 · Nova Studio`、`显示星枢 Nova Studio`、`nova-kernel-supervisor`）；`sidecar.rs` 第 `17/75/84/90/170/193/210-214/225/283/286/291` 行（含 `NOVA_KERNEL_READY`、`NovaStudio/data`、`NOVA_*`、`nova-kernel-stdout`、`"Nova Studio"`） | 统一改为 `Stelaxis` / `stelaxis-*` / `stelaxis://request-quit` / `STELAXIS_*`（同步 `/api/core/health` 与 `apps/server/src/serverVersion.ts:7` 的 `'nova-studio' \| 'nova-studio-runtime'`） |
| 外部 HTTP `User-Agent` | `Nova-Studio-2.0`（原 `engine-headless-lora/src/server.ts:105`） | `Stelaxis/3.0` |
| 安装包文件名 | `NovaStudio-<ver>-win-x64-setup.exe` | `Stelaxis-<ver>-win-x64-setup.exe` |
| npm 作用域 | `@nova/plugin-sdk`、`@nova/ui`、`@nova/core` | `@stelaxis/plugin-sdk`、`@stelaxis/ui`、`@stelaxis/core` |
| 官方插件 ID 前缀 | `nova.*` | `stelaxis.*` |
| 保留前缀规则 | 外部插件禁止 `nova.*` | 外部插件禁止 `stelaxis.*` |
| 数据库路径 | `data/nova.db` | `data/stelaxis.db` |
| 桌面端数据目录 | `%LOCALAPPDATA%\NovaStudio\data` | `%LOCALAPPDATA%\Stelaxis\data` |
| 前端宿主全局对象 | `globalThis.__NOVA_HOST__` | `globalThis.__STELAXIS_HOST__` |
| CSS 自定义属性前缀 | `--nova-*` | `--stelaxis-*` |
| 遥测与下载行标记 | `__NOVA_TELEMETRY__`、`__NOVA_DL__` | `__STELAXIS_TELEMETRY__`、`__STELAXIS_DL__` |
| 环境变量与协议标记 | `NOVA_*`（含 `NOVA_DRIVE_*`、`NOVA_POLL:`、`NOVA_GRACEFUL_STOP_STATUS=`、`nova_check_safetensors`、`nova_is_model_rel`） | `STELAXIS_*` / `stelaxis_*` |
| 远端目录、日志与自有 XDG 状态路径 | `/content/.nova_graceful_stop`、`/root/.nova-studio/...`、`[nova-studio]`（含 `provisionerOps.ts:20`）、`${XDG_DATA_HOME:-$HOME/.local/share}/nova-studio/accounts/...` | `/content/.stelaxis_graceful_stop`、`/root/.stelaxis/...`、`[stelaxis]`、`${XDG_DATA_HOME:-$HOME/.local/share}/stelaxis/accounts/...`（严禁修改外部 `google-colab-cli` 自有状态目录） |
| 清单与用户插件目录 | `nova.plugin.json`、`data/user-plugins` | `stelaxis.plugin.json`、`data/user-plugins` |

> 说明：远端协议前缀更名时，`stelaxis_train` 与 `stelaxis.training-engine` 同步切换；自定义脚本模板同步输出 `__STELAXIS_TELEMETRY__` 与 `STELAXIS_*` 变量。

## 2. 插件合并、拆分与文件去向

### 2.1 `engine-headless-lora` + `engine-custom-script` → `plugins/training-engine`

原两个目录在完成切换后删除，所有源码重组进 `plugins/training-engine/src/`（单文件均 `< 300` 行）：

| 原文件 | 新位置 | 动作 |
| :--- | :--- | :--- |
| `engine-headless-lora/src/server.ts` | `training-engine/src/server.ts` | 重写：统一注册 `TrainingEngine` v3 与路由 |
| `engine-headless-lora/src/configCompiler.ts`、`configValidation.ts`、`quantizeConfig.ts` | `training-engine/src/config/` | 重写：改为 `StelaxisTrainConfig` v3 校验与编译 |
| `engine-headless-lora/src/profile*.ts`、`profiles/*.json` | `training-engine/src/packs/` | 重写：升级为 `BaseModelPack` + 热导入清单 |
| `engine-headless-lora/src/vramEstimator.ts` | `training-engine/src/config/vramEstimator.ts` | 保留并扩展：支持视频/修图/分布式/Offload |
| `engine-headless-lora/src/diagnostics.ts`（3.0 基线） | `training-engine/src/telemetry/diagnostics.ts` | 重写：删除全部修改建议字段，仅保留 `code`/`title`/`fact` |
| `engine-headless-lora/src/scriptBuilder.ts`、`security.ts`、`repoUrlGuard.ts` | `training-engine/src/runtime/` | 保留安全校验，启动目标切换至自研 `stelaxis_train` |
| `engine-custom-script/src/builtinTemplates.ts`、`templates.ts`、`templateRunner.ts`、`templateScripts.ts` | `training-engine/src/scriptMode/` | 迁入并扩充：增加伴随配置文件上传与真实权重校验 |
| `engine-custom-script/src/envBuilder.ts`、`launchWrapper.ts` | `training-engine/src/scriptMode/envBuilder.ts` | 迁入：变量前缀改 `STELAXIS_*`，支持脱敏占位符 |
| `engine-custom-script/src/protocol.ts` + `engine-headless-lora/src/telemetryParser.ts` | `training-engine/src/telemetry/parser.ts` | 合并：单一 JSONL v3 + 安全正则兜底解析器 |
| 无 | `training-engine/src/control/` | 新建：原子控制指令下发（保存/采样/暂停/改参/停止） |
| 无 | `training-engine/src/hooks/` | 新建：6 节点钩子脚本校验与包装器 |
| 无 | `training-engine/src/client.tsx` | 新建：单页极简引擎管理页（挂载于 `设置 / 插件`） |
| 无 | `training-engine/runtime/stelaxis_train/` | 新建：独立 Python PyTorch 训练框架（见 02 号文档） |

### 2.2 `plugins/trainer-studio`（显示名：`训练`）

- 删除：`Step1DatasetModel.tsx` 中模型与预设混排逻辑、旧 `AdvancedParamsDrawer.tsx`、`ProfileImportModal.tsx`（模型包管理移至 `设置 / 插件 → 训练引擎`）、旧 `yamlParser.ts` 与所有自动修复逻辑。
- 重构：`ui/` 按 4 独立步骤与专注监控台重写（见 03 号文档）；拆瘦 7 个超 300 行文件（详见 08 号文档 §4）。
- 保留并加固：`policy.ts`（`shouldAutoStopAfterFinish()`）、`sessionReleaseGuard.ts`、`safetensorsCheck.ts`、以及 3.0 基线已有模块 `preflight.ts`、`assetPrep.ts`、`checkpointSync.ts`、`delivery.ts`（产物落盘清单与脱敏逻辑）。
- 数据策略：不写旧版预设、自定义脚本模板、模型画像与设置的迁移代码；若本机同时存在旧库 `data/nova.db`，首次启动时**仅以只读方式导入 `runs` 与 `run_events` 表记录**进 `data/stelaxis.db`，凡 `engineId` 属于已退役 ID（`nova.engine-headless-lora`、`nova.engine-custom-script`、`nova.trainer-studio`）的记录标记 `legacyReadOnly: true`，仅在历史抽屉供只读查看日志与输出路径。

### 2.3 `dataset-studio` 物理拆分为 3 个插件

全部归属 `contributes.group = "training"`，主侧栏只保留 `stelaxis.dataset-studio`：

- `plugins/dataset-studio`（`数据集`）：删除网络相关代码与权限，保留并升级本地素材库（详见 06 号文档）。
- `plugins/dataset-tagger`（`打标`，`hiddenInSidebar: true`）：承载本机运行与外部 OpenAI 兼容 API 打标、视频抽帧反推与自然语言改写。
- `plugins/dataset-collector`（`采集`，`hiddenInSidebar: true`）：承载 Danbooru 拉图、过滤预设与中英标签字典。

### 2.4 其余 4 实装 + 1 预留插件

- `plugins/workload-comfyui`（`ComfyUI`）：目录不变，扩充云端快照、磁盘保护、双向备份、隧道重连、依赖体检与运行中热装（04 号文档）。
- `plugins/storage-cloud`（`模型与存储`）：目录不变，升级为 4 标签页、无云盘模式与产物库（05 号文档）。
- `plugins/workflow-automation`（`任务队列`）：目录不变，升级为 3 标签页、多阶段流水线、网格实验与无云盘掉卡接力（07 号文档）。
- `plugins/provider-colab`（`云端算力`）：目录不变，拆瘦 9 个超 300 行文件并适配独占锁与余额未知状态（07、08 号文档）。
- `plugins/workload-workspace`（`云端应用`）：仅定义接口占位，暂不创建业务实现目录（07 号文档）。

## 3. SDK v3 契约（`packages/plugin-sdk`）

### 3.1 版本与稳定性规则

- `apiVersion` 扩充为 `"1" | "2" | "3"`；所有 9 个实装官方插件清单统一声明 `"apiVersion": "3"`。
- `dataset-tagger` 与 `dataset-collector` 的清单 `category` 均使用既有枚举 `"dataset"`（无需新增分类枚举）。
- **公开稳定面**：仅 `packages/plugin-sdk/src/index.ts` 与 `packages/ui/src/index.ts` 导出的符号属于稳定 API。
- **禁止访问面**：外部插件严禁导入 `packages/core/*`、`apps/*` 或任何其他插件目录；违反者由 `scripts/verify-plugin-contract.mjs` 阻断。
- **弃用策略**：主版本内不删除已稳定导出；需要变更时新增可选方法并标记 `@deprecated`，至少保留 1 个完整次版本周期。

### 3.2 `RunStatus` 与 `NovaEvent` → `StelaxisEvent` 增量

```ts
export type RunStatus =
  | 'idle' | 'preflight' | 'downloading' | 'grabbing' | 'mounting'
  | 'awaiting_auth' | 'uploading' | 'installing' | 'running' | 'paused'
  | 'finishing' | 'cancelling' | 'completed' | 'stopped' | 'failed';

// paused 属于非终态、可恢复状态：
// - 已完成释放 GPU 时立即释放会话独占锁（其他任务可使用该卡）；
// - 资源引用保护只锁定已落盘的 checkpoint 文件（防误删中断续训），不锁死数据集。
export type StelaxisEventV3Additions =
  | { type: 'train.health.alert'; runId: string; code: 'GRAD_EXPLODE' | 'GRAD_ZERO' | 'NAN_LOSS' | 'OVERFIT_SIGNAL'; step: number; fact: string }
  | { type: 'train.paused'; runId: string; step: number; checkpointPath: string }
  | { type: 'train.resumed'; runId: string; fromStep: number }
  | { type: 'train.param.patched'; runId: string; patch: Record<string, unknown>; appliedAtStep?: number }
  | { type: 'train.model_pack.changed' }
  | { type: 'storage.queue.updated'; activeCount: number; queuedCount: number }
  | { type: 'storage.artifact.changed' }
  | { type: 'comfyui.backup.status'; runId: string; dirtyWorkflows: number; dirtyNodes: number }
  | { type: 'dataset.tagger.progress'; datasetId: string; done: number; total: number; stage: string }
  | { type: 'dataset.collector.progress'; jobId: string; done: number; total: number; stage: string };
```

### 3.3 核心新增与扩展接口

1. **`ModelPackMeta` 与 `TrainingEngineV3Extensions`**（去建议化命名）：
   - 原 `recommendedGpu` → `defaultHardware: GpuTier`
   - 原 `recommendedVramGb` → `targetVramGb: number`
   - 原 `suggestedResolution` → `dominantResolution: number`
   - `TrainingDiagnostic` 仅含 `{ code, title, fact }`（删除 `suggestion` 与 `autoFixPatch`）。
   - 新增方法签名：
     - `listModelPacks(): Promise<ModelPackMeta[]>`
     - `importModelPack(source: { kind: 'local_dir' | 'zip' | 'git'; pathOrUrl: string; ref?: string }): Promise<ModelPackMeta>`
     - `deleteModelPack(packId: string): Promise<boolean>`
     - `checkModelPackUpdates(): Promise<{ packId: string; currentVersion: string; latestRef: string | null; hasUpdate: boolean }[]>`
     - `buildControlCommandScript(ctx: RemoteTrainContext, cmd: TrainControlCommand): string`（`kind`: `'save_now' | 'sample_now' | 'pause' | 'patch_params' | 'graceful_stop'`）
     - `parseTelemetryLine(line: string): TrainTelemetryEventV3 | null`（含 `gradNorm`、`layerHealth`、`gpuUtilPct`、`lrMap`、`paused`、`paramPatched`）

2. **`DatasetTaggerProvider`**：
   - `listBackends(): Promise<{ id: string; kind: 'local' | 'api'; name: string; ready: boolean; detail: string }[]>`（不含明文 Key）
   - `startTagJob(req: { datasetId: string; backendId: string; mode: 'tags' | 'natural' | 'hybrid' | 'video_frames'; scope: 'missing' | 'selected' | 'all'; selectedFiles?: string[]; overwriteMode: 'skip' | 'append' | 'overwrite'; triggerPrefix?: string }): Promise<{ jobId: string }>`
   - `cancelTagJob(jobId: string): Promise<boolean>`
   - `rewriteCaption(req: { backendId: string; text: string; maxLength?: number; stylePrompt?: string }): Promise<{ text: string }>`

3. **`DatasetCollectorProvider`**：
   - `searchDictionary(query: string, limit?: number): Promise<{ tag: string; zh: string; aliases: string[]; count: number }[]>`
   - `startCollectJob(req: { targetDatasetDir: string; tags: string[]; preset: 'character' | 'style' | 'denoise' | 'none'; sort: 'score' | 'favcount' | 'new'; minResolution?: number; rating?: string[]; maxCount: number }): Promise<{ jobId: string }>`
   - `cancelCollectJob(jobId: string): Promise<boolean>`

4. **`StorageCloudProvider` 增量**：
   - `uploadLocalToSession(req: { session: ComputeSession; localPath: string; remoteTargetPath: string; expectedSha256?: string; signal?: AbortSignal }): Promise<{ ok: boolean; remotePath: string; bytes: number; sha256: string; error?: string }>`
   - `enqueueDownloads(req: EnsureAssetsRequest): Promise<{ taskIds: string[] }>`
   - `controlDownloadTask(taskId: string, action: 'pause' | 'resume' | 'cancel' | 'retry'): Promise<boolean>`
   - `listArtifacts(filter?: { kind?: 'weight' | 'comfy_output'; starred?: boolean; query?: string }): Promise<ArtifactEntry[]>`
   - `readArtifactManifest(artifactId: string): Promise<Record<string, unknown> | null>`
   - `deleteArtifact(artifactId: string): Promise<boolean>`
   - `getCacheMode(): 'ephemeral' | 'local' | 'remote_drive'`

5. **`ComfyWorkloadPort`**：
   - `listActiveInstances(): Promise<{ instanceId: string; runId: string; sessionName: string; localUrl: string; hardware: string }[]>`
   - `hotInstallAsset(instanceId: string, req: { kind: 'lora' | 'model' | 'vae' | 'text_encoder' | 'node'; localPath?: string; sourceId?: string; repoUrl?: string; targetSubdir?: string; onConflict: 'skip' | 'rename' }): Promise<{ ok: boolean; installedPath?: string; conflict?: boolean; error?: string }>`

6. **`WorkflowAutomationPort` 增量**：
   - `enqueuePipeline(req: { title: string; stages: { title: string; config: Record<string, unknown>; handoffMode: 'initWeightsPath' | 'resumeStatePath' | 'none' }[]; notifyOnFinish?: boolean; pushFinalToComfy?: boolean }): Promise<{ pipelineId: string }>`
   - `kind` 扩充为 `'train_single' | 'train_resume' | 'train_grid_sweep' | 'train_pipeline'`。

### 3.4 公共锁契约（微内核 `packages/core` 提供）

- **会话独占锁**：`ctx.runs.acquireSessionLock(sessionKey, ownerRunId, label): Disposable | null`
  - 当训练或 ComfyUI 尝试绑定同一活跃云端会话时必须先抢锁；若已被占用，拒绝启动并返回 `{ ok: false, code: 'SESSION_LOCKED', fact: '会话正被任务 <label> 占用' }`。
- **资源引用保护表**：`ctx.registry.registerResourceRefProvider(fn)`（返回 `{ resourceType: 'dataset' | 'model_source' | 'model_pack' | 'artifact' | 'checkpoint', resourceId, refLabel }[]`）
  - 数据集、模型源、模型包、产物删除或清理前，统一经微内核聚合查询引用；存在活跃或排队中引用时硬拦截并返回全部引用任务名。

## 4. 跨插件降级表（零崩溃）

| 调用方 | 依赖能力 | 缺席或停用时的确定性行为 |
| :--- | :--- | :--- |
| `trainer-studio` | `training-engine` | Step 2 显示 `未启用训练引擎` + 跳转插件页按钮，禁用启动 |
| `trainer-studio` | `dataset-studio` | Step 1 保留直填本机路径输入 |
| `trainer-studio` | `storage-cloud` | Step 3 隐藏缓存/镜像开关；下载由引擎自带拉取逻辑接管 |
| `trainer-studio` | `workflow-automation` | Step 4 隐藏 `加入队列 / 流水线 / 对比实验` 入口，保留单次启动 |
| `trainer-studio` | `provider-colab` | Step 3 显示 `未启用算力插件` + 跳转插件页按钮，禁用启动 |
| `dataset-studio` | `dataset-tagger` | 隐藏 `打标` 标签页与抽屉内 `AI 改写` 按钮；手动编辑正常 |
| `dataset-studio` | `dataset-collector` | 首页隐藏 `采集` 按钮；标签编辑器退回纯文本输入 |
| `workload-comfyui` | `storage-cloud` | 仅保留默认环境预设与本机文件上传 |
| `storage-cloud` | `workload-comfyui` | 产物详情抽屉隐藏 `推送到 ComfyUI` 按钮 |
| `workflow-automation` | `provider-colab` | 禁用多账号切换，队列项标明 `未启用算力插件` |
| 任意插件停用 | 全局宿主 | 前端订阅 `plugin.changed` 后 300ms 内刷新能力清单，不再向停用插件发请求 |

## 5. 架构分层图

```mermaid
flowchart TD
    subgraph Core["微内核 @stelaxis/core + Fastify 网关"]
        DB["data/stelaxis.db (WAL)"]
        BUS["单条 SSE /api/core/events"]
        REG["CapabilityRegistry + 引用保护表"]
        LOCK["RunOrchestrator + 会话独占锁"]
    end

    subgraph Primary["主侧栏 6 项"]
        T["训练 (trainer-studio)"]
        D["数据集 (dataset-studio)"]
        C["ComfyUI (workload-comfyui)"]
        S["模型与存储 (storage-cloud)"]
        A["任务队列 (workflow-automation)"]
        P["云端算力 (provider-colab)"]
    end

    subgraph Ext["隐藏侧栏附属插件"]
        TE["训练引擎 (training-engine)"]
        DT["打标 (dataset-tagger)"]
        DC["采集 (dataset-collector)"]
    end

    subgraph Res["预留槽位"]
        WS["云端应用 (workload-workspace)"]
    end

    Core --- Primary
    T <--> TE
    D -.-> DT
    D -.-> DC
    S -.-> T
    S -.-> C
    A -.-> T
    P -.-> T
    P -.-> C
    P -.-> WS
```
