# 卷 4：战役 II-下 — 炼丹主线与 ComfyUI 独立主线重构（Phase 08–10）

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本卷落地星枢的**两条独立核心产品主线**：
- **主线 A（Phase 08–09）**：彻底重构 `nova.trainer-studio`，落地极简 3 步向导、分层参数配置、实时显存/冲突校验与全屏专注监控台（Loss 曲线、按需采样预览、优雅早停与断点续训）。
- **主线 B（Phase 10）**：彻底重构 `nova.workload-comfyui`，打造不依附于炼丹的独立云端 ComfyUI 一键创作主线，并与本机 Comfy Desktop 资产安全协同。

---

## Phase 08：`nova.trainer-studio` 重构（上）— 极简 3 步向导与分层参数配置

### 1. 阶段目标与边界
- **目标**：废除原有平铺长表单，将炼丹配置重构为 Apple 极简 **3 步向导 + 分层参数面板**，聚合所有已启用训练引擎与 `ModelProfile`，提供实时显存预算条、参数冲突拦截与一键自动修复。
- **不做**：不在此阶段改造运行态监控页与云端下载编排（分别在 Phase 09 与 Phase 14 落地）。
- **前置依赖**：Phase 04、05、06、07。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/trainer-studio/src/ui/Step1DatasetModel.tsx`（第 1 步：选数据集 + 体检徽章 + 通用 `ModelProfile` 选择/导入 + 引擎切换）
- `[NEW]` `plugins/trainer-studio/src/ui/Step2ParamsPanel.tsx`（第 2 步：6 项核心参数直显 + `VramBudgetBar` + 冲突告警与「一键修复」按钮 + 右侧分组高级参数抽屉）
- `[NEW]` `plugins/trainer-studio/src/ui/Step3ComputeLaunch.tsx`（第 3 步：选卡/复用卡、底模下载源与缓存开关、结束收尾动作勾选、费用与时长预估摘要、启动按钮）
- `[NEW]` `plugins/trainer-studio/src/ui/ProfileImportModal.tsx`（自定义 `ModelProfile` JSON/YAML 热导入与 Schema 实时校验弹窗）
- `[NEW]` `plugins/trainer-studio/src/validator.ts`（前后端一致的参数校验与显存估算接口调用）
- `[MODIFY]` `plugins/trainer-studio/src/server.ts`（扩展 `GET /catalog` 返回 `profiles[]`、数据集健康摘要、`hasStorageCloud`、`hasWorkflowAutomation`；新增 `POST /estimate` 实时估算显存/耗时/CU/冲突；新增 `POST /profiles/import` & `DELETE /profiles/:id`）
- `[MODIFY]` `plugins/trainer-studio/src/client.tsx`（重构为清晰的双模式视图：无活跃任务展示 3 步向导，有活跃任务切换至 Phase 09 专注监控台；支持从 URL `?dataset=<id>` 自动选中数据集）
- `[DELETE]` 拆解并替换旧版臃肿的 `TrainerInspector.tsx`（保留其高级参数抽屉职责并重命名为 `AdvancedParamsDrawer.tsx`，严格控制单文件 ≤300 行）

### 3. 数据模型与接口契约
- `POST /api/plugins/nova.trainer-studio/estimate` 请求与响应：
  ```ts
  // Request
  { engineId: string; profileId: string; hardware: GpuTier; config: Record<string, unknown> }
  // Response
  {
    estimatedVramGb: number;
    gpuVramGb: number;
    estimatedDurationMin: number;
    estimatedCu: number;
    conflicts: { id: string; severity: 'error' | 'warning'; message: string; autoFixPatch?: Record<string, unknown> }[];
  }
  ```
- **Step 2 直显核心 6 参数**（严禁超量平铺）：
  1. 任务名称（`jobName`）
  2. 触发词（`triggerWord`）
  3. 总步数（`steps`）
  4. LoRA Rank（`loraRank`）
  5. 学习率（`learningRate`）
  6. 分辨率（`resolution`，胶囊选择器）
- **高级参数抽屉 4 分组**（点击右上角「高级参数」展开）：
  - `训练核心`（batchSize、gradAccum、optimizer、scheduler、dtype、seed）
  - `显存与量化`（quantizeMode、cacheTextEmbeddings、gradientCheckpointing）
  - `采样与保存`（saveEvery、disableSampling、sampleEvery、samplePrompts）
  - `断点与底模覆写`（resumeCheckpointPath、模型 Repo 覆写、引擎自定义字段）

### 4. 核心流程与状态机
- 切换 `ModelProfile` 时自动回填推荐参数，仅覆盖未被用户手工修改过的脏字段（保留用户已选数据集与任务名）。
- 任一核心/高级参数变更后 250ms 防抖调用 `POST /estimate`，即时更新 `VramBudgetBar` 与冲突提示；存在 `severity === 'error'` 冲突时禁用发车按钮并提供一键 `自动修复`。
- 支持将当前完整参数一键存为「用户自定义配方预设」，下次在 Step 1 直接选用。

### 5. 交互与极简 UI 规范
- 使用 Phase 03 的 `StepWizard` 展示 `1. 数据与模型` → `2. 参数` → `3. 算力与启动`。
- 主标题仅留 `炼丹`（删除全部副标题）；所有参数解释收进 `InfoTooltip`；Step 3 的预算摘要用 3 枚紧凑数字胶囊呈现：`预估显存` / `预估耗时` / `预估 CU`。

### 6. 跨插件联动与降级行为
- 自动发现全部已注册 `TrainingEngine`；若 `dataset-studio` 停用，Step 1 显示缺依赖轻提示；若 `storage-cloud` 未启用，Step 3 隐藏「云端镜像/缓存复用」开关；若 `workflow-automation` 启用，Step 3 额外呈现 `加入队列` / `批量对比实验` 次级按钮。

### 7. 硬验收门禁
- `plugins/trainer-studio/tests/trainer.test.ts` 补测：`POST /estimate` 显存/CU/冲突计算、`autoFixPatch` 应用后冲突清零、自定义 `ModelProfile` 导入校验与越权拦截。
- 浏览器 E2E：走完 Step 1 → Step 2（验证显存条与冲突一键修复、高级抽屉展开）→ Step 3；验证从 `dataset-studio` 点击「用于炼丹」自动落位并选中数据集；`pnpm verify` 全绿。

---

## Phase 09：`nova.trainer-studio` 重构（下）— 全屏专注监控台与训练干预

### 1. 阶段目标与边界
- **目标**：重构运行中的炼丹监控体验为 Apple 风格**全屏专注监控台**，支持阶段管线进度、实时 Loss 平滑折线图、训练中按需采样预览画廊、优雅早停保存（先存当前步权重再结束）与中断后一键断点续训。
- **不做**：不在此阶段实现 `storage-cloud` 多源下载与掉卡自动接力队列（留待 Phase 14–15）。
- **前置依赖**：Phase 08。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/trainer-studio/src/ui/FocusMonitor.tsx`（全屏专注监控主容器：顶部阶段管线 + 关键指标胶囊 + 双栏主区）
- `[NEW]` `plugins/trainer-studio/src/ui/SampleGallery.tsx`（训练中采样预览画廊：按步数分组展示回传的验证图，支持点击放大对比不同步数效果，提供「立即采样」按钮）
- `[NEW]` `plugins/trainer-studio/src/ui/RunHistoryDrawer.tsx`（历史炼丹记录与失败快照抽屉：查看历史 Loss、打开本机产物目录、一键「复现参数」或「从最新权重续训」）
- `[MODIFY]` `plugins/trainer-studio/src/monitor.ts`（消费 `TrainingEngine.parseTelemetryLine` 采集结构化 Loss 点列、显存使用、新 Checkpoint 与采样图路径；发现新采样图时异步下载至 `${dataDir}/previews/<runId>/` 并发射 `train.sample.ready` 事件）
- `[MODIFY]` `plugins/trainer-studio/src/server.ts`（新增 `POST /runs/:id/graceful-stop`、`POST /runs/:id/sample-now`、`GET /runs/:id/samples/:file` 安全图片预览路由、`POST /runs/:id/resume` 一键续训初始化）
- `[DELETE]` 替换旧版 `TrainerRunPanel.tsx`

### 3. 数据模型与接口契约
- `POST /api/plugins/nova.trainer-studio/runs/:id/graceful-stop`：
  - 调用引擎 `buildGracefulStopScript(ctx)`（写入早停标志并等待权重落盘）→ 进入 `finishing` 阶段校验并回传当前步权重 → 校验通过后执行 `shouldAutoStopAfterFinish()` 停卡。
- `POST /api/plugins/nova.trainer-studio/runs/:id/sample-now`：
  - 载荷 `{ prompt?: string }`，仅当引擎与当前 `ModelProfile.capabilities.supportsMidSampling` 为 `true` 且任务处于 `running` 时可用。
- `GET /api/plugins/nova.trainer-studio/runs/:id/samples/:file`：
  - 严格限制单段图片文件名（`.png/.jpg/.webp`）+ `fs.realpathSync` containment 校验，防止路径穿越。

### 4. 核心流程与状态机
```mermaid
stateDiagram-v2
    [*] --> grabbing: 抢卡
    grabbing --> preflight: 卡就绪
    preflight --> downloading: 预检通过
    downloading --> installing: 底模与数据就绪
    installing --> running: 启动训练
    running --> running: 遥测 Loss / Checkpoint / 按需采样
    running --> finishing: 达到总步数 或 优雅早停
    running --> cancelling: 强制中止
    finishing --> completed: 产物校验回传成功 + 守卫停卡
    finishing --> failed: 回传失败(严禁自动停卡)
    cancelling --> stopped: kill -TERM(ignoreCancel:true)
```

### 5. 交互与极简 UI 规范
- 顶部横向 6 节点阶段推进条：`抢卡 → 预检 → 下载 → 安装 → 训练 → 交付`。
- 核心指标 4 枚大字等宽数字胶囊：`步数 (850 / 2000)`、`Loss (0.0384)`、`速度 (6.2 s/it · 剩 1h58m)`、`显存 (18.4 / 22.5 GB)`。
- 左侧呈现 `MetricSparkline` Loss 折线图 + 采样画廊；右侧为可折叠终端日志（默认收起至 8 行高度，一键展开全屏日志）。
- 操作按钮清晰分层：`立即采样`（次级）、`优雅早停（保存当前权重）`（琥珀警示）、`强制停止`（危险红色，需二次确认）。

### 6. 跨插件联动与降级行为
- 实时向全站 SSE 发射 `train.checkpoint.saved`、`train.sample.ready`、`train.artifact.delivered` 事件；所有运行态变化全走单条 `/api/core/events` SSE，前端 0 轮询。

### 7. 硬验收门禁
- `plugins/trainer-studio/tests/trainer.test.ts` 补测：优雅早停仍严格遵守 `shouldAutoStopAfterFinish()` 零丢数据守卫、强制停止保留 `ignoreCancel: true`、样本图片路由路径穿越拦截、Loss 采样点上限 200 裁剪不胀内存。
- 浏览器 E2E：模拟运行中 SSE 推送步数/Loss/采样图，验证 `MetricSparkline` 实时绘制、采样画廊展示、历史抽屉一键复现参数；`pnpm verify` 全绿。

---

## Phase 10：`nova.workload-comfyui` 独立重构 — 云端 ComfyUI 独立创作主线

### 1. 阶段目标与边界
- **目标**：将 `workload-comfyui` 打造为与炼丹线**完全平等、完全独立**的云端创作主线——实现「选环境预设 → 选卡 → 云端一键拉起 ComfyUI → 自动打通本地端口与只读复用本机 Comfy Desktop 资产」，同时可选联动 `storage-cloud` 拉底模、可选接收最新炼丹 LoRA 验丹。
- **不做**：**绝不修改本机 `Comfy Desktop\installations.json`**；绝不强依赖 `trainer-studio`。
- **前置依赖**：Phase 04（使用无感算力池与稳定 OpenSSH 隧道）。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/workload-comfyui/src/comfyPresets.ts`（声明式云端 ComfyUI 环境预设：标准图像版 / FLUX & Anima 生态版 / 自定义节点清单；支持用户导出/编辑 JSON 节点列表）
- `[NEW]` `plugins/workload-comfyui/src/localDesktopReader.ts`（纯只读探测本机 Comfy Desktop 目录：扫描工作流 `.json` 与本地 LoRA 列表，严禁对 `Comfy Desktop` 配置做任何写操作）
- `[NEW]` `plugins/workload-comfyui/src/ui/ComfyLauncher.tsx`（极简启动卡片：选预设 + 选卡/复用卡 + 勾选需要同步的本机工作流/LoRA + 「启动 ComfyUI」一键发车）
- `[NEW]` `plugins/workload-comfyui/src/ui/ComfyRunningPanel.tsx`（运行专注态：服务健康绿灯、本地访问地址一键打开/复制、云端动态追加模型/LoRA 同步、热重启 ComfyUI、一键停卡）
- `[MODIFY]` `plugins/workload-comfyui/src/server.ts` & `client.tsx`（新增 `GET /presets`、`POST /sync-lora`、`POST /restart-service`；监听 `train.artifact.delivered` 缓存最近可挂载的炼丹产物清单）

### 3. 数据模型与接口契约
- `ComfyLaunchRequest`（Zod 强校验）：
  ```ts
  {
    providerId?: string;
    hardware: GpuTier;
    reuseSession?: string;
    presetId: string;
    localPort: number; // 默认 8188，禁止 8080
    syncWorkflows?: string[];
    syncLocalLoras?: string[];
    cloudModelAssets?: ModelAssetSource[]; // 若启用 storage-cloud，可一键云端直下底模
    autoStopMin?: number | null;
  }
  ```
- 隧道就绪探测：OpenSSH `-L 127.0.0.1:<localPort>:127.0.0.1:8188` 建立后，轮询 `/system_stats` 直至返回 HTTP 200，随即向全站发射 `comfyui.ready` 事件。

### 4. 核心流程与状态机
1. 预检本机 `localPort` 占用（冲突时自动建议空闲端口如 `8189`）→ 抢卡或复用卡 → 并行安装 ComfyUI + 预设自定义节点（含 Git Ref 校验防注入）→ 若勾选云端底模且 `storage-cloud` 可用则并发直下至 `/content/ComfyUI/models/...` → 同步选中的工作流与 LoRA（按子目录隔离防重名）→ 启动 ComfyUI 并拉起受管 OpenSSH 隧道 → 就绪绿灯 + 一键打开浏览器或本机 Comfy Desktop。
2. 运行期间支持**动态热同步新 LoRA**：用户点击同步或炼丹线产出新权重时，无需重启云端 ComfyUI 即可上传至 `/content/ComfyUI/models/loras/nova/` 并在网页端刷新列表立刻出图。

### 5. 交互与极简 UI 规范
- 主标题仅留 `ComfyUI`（清除所有长副标题）；启动页精简为单屏居中布局（选预设 + 选卡 + 折叠的资产同步抽屉 + 蓝色主按钮 `启动云端 ComfyUI`）。
- 运行态顶部以醒目绿色胶囊展示 `已就绪 · http://127.0.0.1:8188`，附带 `打开界面`、`同步 LoRA`、`停卡` 三个直达按钮。

### 6. 跨插件联动与降级行为
- **完全独立运行**：停用 `trainer-studio`、`dataset-studio`、`storage-cloud`、`workflow-automation` 后，`workload-comfyui` 100% 正常工作。
- 当 `storage-cloud` 启用时，开放「云端直下底模」快捷选择器；当 `trainer-studio` 刚完成炼丹并触发 `train.artifact.delivered` 时，在运行态顶部轻提示「发现新炼成 LoRA，一键同步到当前 ComfyUI」。

### 7. 硬验收门禁
- `plugins/workload-comfyui/tests/comfyui.test.ts` 补测：端口冲突自动探测、`localDesktopReader` 严格只读验证、预设 Git Ref 安全校验、无其他插件时独立路由 200 OK。
- 实测核验 `C:\Users\<user>\AppData\Roaming\Comfy Desktop\installations.json` 的 `LastWriteTime` 与内容 100% 未修改。
- 浏览器 E2E 验证一键配置界面、运行态交互与去冗余文案；`pnpm verify` 全绿。
