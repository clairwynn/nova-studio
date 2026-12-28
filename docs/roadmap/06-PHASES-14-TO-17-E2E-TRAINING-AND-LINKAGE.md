# 卷 6：战役 IV — 云端全周期训练闭环、多模型调试与 8 插件联动（Phase 14–17）

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本卷将前面 13 个阶段独立打磨的底座、6 大重构插件与 2 大新插件彻底串联为生产级全自动流水线，重点攻克：**云端模型下载与预检冒烟**、**容错训练与零丢数据收尾**、**通用 `ModelProfile` 多模型调试体系**以及**全站 8 插件双主线联动与降级矩阵**。

---

## Phase 14：云端模型下载与训练前预检（Dry-Run / Smoke Check）全打通

### 1. 阶段目标与边界
- **目标**：打通 `trainer-studio` → `storage-cloud` → `engine-*` 的**启动前预检 + 云端底模多源直下 + 可选 1 步冒烟探测**流水线，在正式进入数小时计费训练前，提前拦截 95% 的磁盘不足、受限底模无权限、数据集缺标注、显存超限与依赖异常。
- **不做**：不在此阶段修改训练中断续训与结束归档逻辑（在 Phase 15 完成）。
- **前置依赖**：Phase 09、Phase 12。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/trainer-studio/src/preflight.ts`（5 项预检编排器：本机与远端磁盘余量、源站 Token/权限、数据集健康度、显存公式核验、可选 1 步云端冒烟测试）
- `[NEW]` `plugins/trainer-studio/src/assetPrep.ts`（调用 `StorageCloudProvider.ensureAssetsOnSession` 并发拉取 `ModelProfile.assets`，实时转发下载速率/百分比与缓存命中状态到 RunOrchestrator 与 SSE）
- `[MODIFY]` `plugins/trainer-studio/src/server.ts`（将 `preflight` 与 `downloading` 正式编入 `startTrainingPipeline` 主状态机；新增 `POST /preflight` 免费预检路由，允许用户在抢卡前先跑本机+源站预检）
- `[MODIFY]` `plugins/trainer-studio/src/ui/Step3ComputeLaunch.tsx` & `FocusMonitor.tsx`（Step 3 增加「开启 1 步冒烟探测」开关与预检预览；专注监控台在 `downloading` 阶段展示底模分文件下载速率、MB/s 与 `缓存命中` 绿色徽章）

### 3. 数据模型与接口契约
- 5 项预检清单（严格区分**阻断错误**与**可忽略警告**）：
  | 检查项 | 执行位置 | 阻断条件（`error`） | 警告条件（`warning`） |
  | :--- | :--- | :--- | :--- |
  | `token` | 本机（抢卡前） | 底模声明 `requiresAuth: true` 且 `checkSourceAccess` 返回 401/403 | 源站网络超时无法预判 |
  | `dataset` | 本机（抢卡前） | 0 张有效图片，或损坏图占比 > 20% | 存在缺 `.txt` 标注图片或短边 < 512px |
  | `vram` | 本机+云端实测 | 估算显存 > 实卡可用显存 | 估算显存 > 实卡显存 × 0.92 |
  | `disk` | 云端（开卡后） | `/content` 剩余空间 < `sum(assets.approxBytes) × 1.4 + 6 GB` | 剩余空间 < 20 GB |
  | `smoke` | 云端（可选） | 1 步前向+反向抛出 `CUDA out of memory` 或导入异常 | 步耗时显著高于预估 |

### 4. 核心流程与状态机
1. **抢卡前预检（零费用）**：在调用 `ComputeProvider.acquire` 之前，先执行 `token` + `dataset` + `vram(预估)` 检查，任何 `error` 立即终止，**零 CU 浪费**。
2. **开卡后云端准备**：抢卡成功 → 若用户启用云端缓存且需挂载 Drive 则完成挂载 → 执行 `disk` 检查 → 调用 `StorageCloudProvider.ensureAssetsOnSession` 并发直下或秒级复用缓存底模 → 写入 `resolvedAssetPaths` 传给 `engine.buildJobFiles()`。
3. **1 步冒烟探测（可选，默认新 Profile 首次开启）**：运行 `engine.buildSmokeTestScript`，实测 1 步显存峰值与步耗时并回填至监控台；若触发 OOM，立即返回自动降显存建议（如开启 `cacheTextEmbeddings` 或降 `resolution`）并按守卫策略释放卡。

### 5. 交互与极简 UI 规范
- 下载阶段监控区仅展示 1 条干净的组合进度条：`底模下载 · 14.2 / 23.8 GB · 385 MB/s`（或 `底模缓存命中 · 0.8s 就绪`）。
- 预检失败弹窗直接给出 1 句原因 + 1 个修复动作按钮（如 `去填写 HF_TOKEN` / `自动开启低显存策略`），绝不贴满屏 Python Traceback。

### 6. 跨插件联动与降级行为
- 若 `storage-cloud` 未启用，`assetPrep.ts` 自动跳过显式预下载阶段并进入 `installing`，由训练器引擎自身逻辑按原始 Repo 拉取模型，全程 0 报错。

### 7. 硬验收门禁
- `plugins/trainer-studio/tests/trainer.test.ts` 补测：抢卡前 `token` 403 / 0 图数据集拦截（验证 `acquire` 未被调用，0 CU 浪费）、云端 `disk` 不足拦截、`storage-cloud` 缺席平滑跳过。
- 真机/模拟全链路验证：验证 `preflight → downloading → installing` 状态迁移与 SSE 实时进度推送；`pnpm verify` 全绿。

---

## Phase 15：容错训练、Checkpoint 增量同步与零丢数据收尾闭环

### 1. 阶段目标与边界
- **目标**：构建云端长时训练的**生产级容错与零丢数据收尾事务**——训练过程中每产出一个 Checkpoint 自动后台增量同步，掉卡/超时支持一键或经 `workflow-automation` 自动接力续训；训练结束时全量核验打包回传所有产物（最终权重 + 完整日志 + 冻结参数快照 + 采样图），按需分发至本地目录/云盘/ComfyUI LoRA 目录，**100% 校验通过后才允许停卡**。
- **不做**：严禁弱化或绕过 `shouldAutoStopAfterFinish()` 与 `kill -TERM` 上的 `ignoreCancel: true`（`AGENTS.md §2.4` 铁律）。
- **前置依赖**：Phase 13、Phase 14。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/trainer-studio/src/checkpointSync.ts`（后台增量同步守护：监听 `telemetryParser` 发现的新 `checkpointPath`，以非阻塞串行队列同步至本机 `${outputDir}/${jobName}/checkpoints/` 或云盘，记录 `lastSyncedCheckpoint` 与 SHA-256）
- `[NEW]` `plugins/trainer-studio/src/delivery.ts`（终态交付事务器：收集最终权重 + `train.log` + 脱敏后的冻结配置快照 `run_manifest.json` + 采样预览图 → 分片下载 + SHA-256 核验 → 调用 `StorageCloudProvider.archiveArtifacts` 分发至本机/云盘/本机 ComfyUI LoRA 目录）
- `[MODIFY]` `plugins/trainer-studio/src/monitor.ts`（集成 `checkpointSync` 与 `delivery`；区分「正常结束 / 优雅早停 / 云卡意外断开 / 进程 OOM 崩溃」，在云卡意外断开且存在 `lastSyncedCheckpoint` 时将 Run 标记可接力并通知 `workflow-automation`）
- `[MODIFY]` `plugins/trainer-studio/src/policy.ts`（强化 `shouldAutoStopAfterFinish()`：必须满足 `autoStopOnFinish && !reusedSession && deliveryVerified === true && archivedAllRequiredTargets === true` 才返回 `true`）

### 3. 数据模型与接口契约
- 冻结产物清单 `run_manifest.json`（随最终权重一同落盘，**强制脱敏所有 Token**）：
  ```json
  {
    "schemaVersion": 2,
    "runId": "run_xxx",
    "jobName": "anima_style_v1",
    "profileId": "anima",
    "engineId": "nova.engine-headless-lora",
    "engineRef": "pinned-commit-sha",
    "datasetName": "my_chars",
    "completedSteps": 2000,
    "finalLoss": 0.0342,
    "config": { "...": "脱敏后的完整参数" },
    "artifacts": [
      { "file": "anima_style_v1.safetensors", "bytes": 152043520, "sha256": "..." }
    ],
    "deliveredAt": "2026-12-20T16:00:00Z"
  }
  ```

### 4. 核心流程与状态机
```mermaid
flowchart TD
    S1["训练达成总步数 / 优雅早停"] --> S2["等待后台 Checkpoint 同步队列排干"]
    S2 --> S3["云端汇总最终权重 + train.log + 采样图 + SHA256 清单"]
    S3 --> S4["12 MiB 分片下载至本机临时目录 + 逐文件 SHA256 校验"]
    S4 --> S5{"校验 100% 通过?"}
    S5 -- 否 --> F1["标记 deliveryVerified=false · 严禁自动停卡 · 告警人工抢救"]
    S5 -- 是 --> S6["原子移入正式产物目录 + 写入 run_manifest.json"]
    S6 --> S7["调用 archiveArtifacts（可选同步云盘 / 导入本机 ComfyUI LoRA）"]
    S7 --> S8["发射 train.artifact.delivered 事件"]
    S8 --> S9{"shouldAutoStopAfterFinish()?"}
    S9 -- 是 --> S10["释放云卡结束计费"]
    S9 -- 否 --> S11["保留复用会话"]
```

### 5. 交互与极简 UI 规范
- 训练完成进入极简「交付完成卡片」：展示最终权重文件名与大小、最终 Loss、耗时、采样最佳预览图，以及 3 个直达按钮：`打开产物文件夹`、`发送到 ComfyUI 验丹`、`以此配置再炼一轮`。

### 6. 跨插件联动与降级行为
- 校验通过后发射 `train.artifact.delivered`：
  - 若 `workload-comfyui` 正在运行，立即提示一键热同步该 LoRA；
  - 若 `workflow-automation` 启用，自动触发完成通知（桌面/Webhook）并推进队列下一个任务；
  - 若上述插件均未启用，仅安静完成本机交付与安全停卡。

### 7. 硬验收门禁
- `plugins/trainer-studio/tests/trainer.test.ts` 补测：SHA256 失败时 `shouldAutoStopAfterFinish()` 必须返回 `false`（绝不误停卡丢权重）、`run_manifest.json` 绝对不含 `hf_` / `Bearer` 密钥、优雅早停与强停均保留 `ignoreCancel: true`、掉卡后正确读取 `lastSyncedCheckpoint` 构造续训 `TrainJobSpec`。
- 运行 `pnpm verify` 全绿。

---

## Phase 16：通用 `ModelProfile` 多模型调试体系与 OOM 诊断规则库

### 1. 阶段目标与边界
- **目标**：建立面向未来所有开源模型的**标准化调试、校准与排障体系**——完善 5 套标杆内置参考 Profile（Anima、MOSS-Image、FLUX.1、SDXL/Illustrious、通用新一代 DiT 模板），落地云端 OOM / NaN Loss / 梯爆 / 过拟合自动诊断规则库，并提供「15 分钟接入全新开源模型」的工程调试规程。
- **不做**：不把特定模型写死进 `trainer-studio` 或宿主代码（全部通过 `ModelProfile` 数据驱动）。
- **前置依赖**：Phase 06、Phase 15。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/engine-headless-lora/src/diagnostics.ts`（日志与遥测诊断引擎：正则+数值规则自动识别 CUDA OOM、NaN/Inf Loss、BF16 不支持（如 T4 需 FP16）、HF 401/403、学习率过高震荡、显存碎片，并输出 1 句原因 + 可直接点击应用的 `autoFixPatch`）
- `[MODIFY]` `plugins/engine-headless-lora/src/profiles/*.json`（补齐并实卡校准 5 套参考 Profile 的 `vram`、`conflictRules`、`supportedResolutions`、`sampleEvery` 与推荐优化器/调度器组合）
- `[NEW]` `docs/MODEL_PROFILE_DEBUGGING.md`（独立模型接入与调试手册：新开源模型 Profile 编写字段表、L4/A100 显存校准 4 步法、学习率/Rank/量化网格调试指南、常见问题速查表）
- `[MODIFY]` `plugins/trainer-studio/src/ui/FocusMonitor.tsx`（训练失败或出现 NaN/OOM 时，直接展示诊断卡 + `应用修复并重试` 一键按钮）

### 3. 数据模型与接口契约
- 诊断引擎输出（`TrainingDiagnostic`）：
  ```ts
  export interface TrainingDiagnostic {
    code: 'CUDA_OOM' | 'NAN_LOSS' | 'BF16_UNSUPPORTED' | 'HF_UNAUTHORIZED' | 'DISK_FULL' | 'NETWORK_DROP' | 'UNKNOWN';
    title: string;        // ≤12字，如 "显存不足 (OOM)"
    suggestion: string;   // ≤36字
    autoFixPatch?: Record<string, unknown>; // 如 { cacheTextEmbeddings: true, batchSize: 1, resolution: 768 }
  }
  ```
- 典型内置冲突与诊断规则示例：
  - `T4`（Compute Capability 7.5 不支持原生 BF16）+ `dtype: 'bf16'` → 警告并 `autoFixPatch: { dtype: 'fp16' }`；
  - `MOSS-Image` + `L4 (22.5G)` + `cacheTextEmbeddings: false` → 阻断并 `autoFixPatch: { cacheTextEmbeddings: true }`；
  - `CUDA out of memory` → 依次建议开启 `qfloat8` → 开启 `cacheTextEmbeddings` → 降 `resolution`（1024 → 768）→ 降 `loraRank`（32 → 16）。

### 4. 核心流程与状态机
- 训练失败或检测到 `oomDetected` / 连续 3 步 `loss === NaN` 时，监控器立即调用 `diagnostics.analyze(recentLogs, lossHistory, spec, session)`，生成结构化诊断卡随 `run.updated` 持久化并推送前端；用户点击 `应用修复并重试` 直接带着 `autoFixPatch` 跳回向导 Step 2/3 或原地重启。

### 5. 交互与极简 UI 规范
- 诊断结果以极简琥珀/红色提示卡呈现：`显存不足 · 建议开启文本嵌入缓存并降至 768` + `一键应用并重试`。

### 6. 跨插件联动与降级行为
- 若启用 `workflow-automation`，网格对比实验可自动记录每组参数的诊断码（如某高 LR 触发 `NAN_LOSS` 自动标记淘汰而不拖累后续实验）。

### 7. 硬验收门禁
- `plugins/engine-headless-lora/tests/headless.test.ts` 补测：全部 6 类故障日志输入准确命中诊断码并产出合法 `autoFixPatch`；5 套参考 Profile 在 T4/L4/A100/H100 显存矩阵下校验全通过。
- 运行 `pnpm verify` 全绿。

---

## Phase 17：全站 8 插件联动总线与独立降级矩阵验收

### 1. 阶段目标与边界
- **目标**：系统化打通并验证全站 **6 条核心跨插件联动链路** 与 **双主线完全独立运行能力**，确保插件集合化后体验如同一体化原生应用，同时任意 1~7 个插件热停用/热重载时零报错、零白屏、零死链。
- **不做**：不引入新的大型功能模块，专注全站联动收口、边缘态修复与契约集成测试。
- **前置依赖**：Phase 10、12、15、16。

### 2. 涉及文件与插件清单
- `[MODIFY]` `apps/web/src/pages/DashboardPage.tsx`（聚合 8 插件实时卡片：主线 A 炼丹态 + 主线 B ComfyUI 态 + 算力池余额 + 存储缓存体积 + 自动化队列数；缺失对应插件时自动折叠隐藏对应卡片，绝不留空壳）
- `[MODIFY]` `plugins/trainer-studio/src/client.tsx` & `plugins/workload-comfyui/src/client.tsx` & `plugins/dataset-studio/src/client.tsx`（补齐双主线间快捷跳转：`dataset → trainer`、`trainer 完成产物 → comfyui 热挂载验丹`、`storage 模型收藏 → trainer / comfyui 快速填入`）
- `[NEW]` `apps/server/tests/linkage-matrix.test.ts`（自动化全矩阵集成测试：0 插件、仅 ComfyUI 线、仅炼丹线、缺 `storage-cloud`、缺 `workflow-automation`、8 插件全开共 6 种拓扑组合）

### 3. 数据模型与接口契约
- 6 条全站联动链路验收清单：
  1. **数据集 → 炼丹**：`dataset-studio` 点击「用于炼丹」→ `trainer-studio` Step 1 自动选中该数据集并展示健康徽章；
  2. **存储 → 炼丹**：`trainer-studio` 启动前经 `storage-cloud` 预检源站 + 云端直下/缓存复用底模 + 结束后多目标归档；
  3. **存储 → ComfyUI**：`workload-comfyui` 启动时经 `storage-cloud` 云端直下底模至 `/content/ComfyUI/models/`；
  4. **炼丹 → ComfyUI（松耦合验丹）**：`train.artifact.delivered` 推送后，若云端 ComfyUI 运行中则弹出「一键同步最新 LoRA」轻条；若未运行则提供「带此 LoRA 启动云端 ComfyUI」快捷入口；
  5. **自动化 → 炼丹 & 算力池**：`workflow-automation` 串行推进排队任务、掉卡接力续训、低 CU 自动触发 `provider-colab` 切号；
  6. **双主线完全独立**：停用炼丹全套插件后 ComfyUI 主线 100% 可用；停用 ComfyUI 插件后炼丹主线 100% 可用。

### 4. 核心流程与状态机
- 任意插件被停用或热重载时，所有订阅 `plugin.changed` 的前端页面 300ms 内防抖重拉能力目录，动态更新联动按钮显隐，绝不向已停用插件发请求产生 404。

### 5. 交互与极简 UI 规范
- 总控台严格控制信息密度：顶部双主线快捷入口（2 张大卡），中部紧凑状态胶囊行（算力 / 缓存 / 队列），底部最近任务列表（≤5 条）。

### 6. 跨插件联动与降级行为
- 本阶段以自动化测试强制锁死 [`01-CONTRACTS-AND-UX-SPEC.md`](./01-CONTRACTS-AND-UX-SPEC.md) 第 3 节的全部降级行为，任何违背直接阻断 CI。

### 7. 硬验收门禁
- `apps/server/tests/linkage-matrix.test.ts` 6 种拓扑组合 100% 通过。
- 真实浏览器双模式 + 8 插件全开 + 逐一热停用 E2E 验收：0 控制台报错、0 未捕获异常、0 个 4xx/5xx；`pnpm verify` 全绿。
