# 卷 3：战役 II-上 — 四大基础插件独立深度重构（Phase 04–07）

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本卷逐一独立深度重构 4 个基础插件：`nova.provider-colab`、`nova.dataset-studio`、`nova.engine-headless-lora` 与 `nova.engine-custom-script`。每个阶段均只改动目标插件自身目录（严格遵守 `AGENTS.md` 插件边界），可独立编译、独立测试、独立上线。

---

## Phase 04：`nova.provider-colab` 独立重构 — 升级为「无感算力池」

### 1. 阶段目标与边界
- **目标**：将 `provider-colab` 从偏重手工运维的管理后台重构为「无感算力池」——平时自动选择最优账号、自动维持 WSL2 NAT 代理桥接、静默守护看门狗，界面大幅减噪；同时开放多账号余额接力所需的标准能力供 `workflow-automation` 联动。
- **不做**：不新增非 Colab 云商（保持单一高内聚）；不破坏既有独立 Keyring 命名空间与双层防烧卡看门狗。
- **前置依赖**：Phase 03。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/provider-colab/src/accountRouter.ts`（多账号智能路由：按 CU 余额、并发上限、最近 412/503 冷却窗自动选最优账号）
- `[MODIFY]` `plugins/provider-colab/src/wslProxyBridge.ts`（断线自动重连探测与单次探活退避，确保代理软件重启后 10s 内无感自愈）
- `[MODIFY]` `plugins/provider-colab/src/driver.ts` & `server.ts`（新增 `selectBestAccountForTier(tier)` 与 `POST /accounts/auto-select`、`GET /pool-summary` 精简接口）
- `[MODIFY]` `plugins/provider-colab/src/client.tsx`（重构为极简双层结构：顶部算力池摘要胶囊 + 活跃云卡主列表；账号/隧道/守卫策略收拢进轻量标签，环境引导在全部就绪后完全隐身，仅异常时弹出单行提示条）
- `[MODIFY]` `plugins/provider-colab/src/ui/SetupChecklist.tsx`、`AccountsTab.tsx`、`SessionsTab.tsx`、`GuardDefaultsTab.tsx`、`NewSessionModal.tsx`（全面清洗冗余文案，长说明迁入 `InfoTooltip`）

### 3. 数据模型与接口契约
- 智能选号策略输入/输出（`accountRouter.ts`）：
  ```ts
  export interface AccountRoutingInput {
    accounts: { id: string; balanceCu: number | null; activeSessions: number; cooldownUntilMs?: number }[];
    minBalanceCu: number;
    maxConcurrentPerAccount: number;
    preferredAccountId?: string;
  }
  export interface AccountRoutingResult {
    accountId: string | null;
    switched: boolean;
    reason: string;
  }
  ```
- `GET /api/plugins/nova.provider-colab/pool-summary`：返回 `{ ready, totalBalanceCu, burnRatePerHour, activeSessionsCount, proxyMode, activeAccountEmail }`，专供顶栏胶囊与总控台极速消费。

### 4. 核心流程与状态机
- **无感自动切号接力**：当 `acquire()` 遇到当前账号 `balanceCu <= minBalanceCu` 或 `HTTP 412 TooManyAssignmentsError` 且存在另一可用健康账号（且当前无冲突活跃隧道）时，若请求允许 `autoSwitchAccount`，经 `accountRouter` 自动切换至最优账号重试，全程通过 SSE 推送精简状态事件。
- **代理桥自愈**：`WslProxyBridge` 监听子进程异常退出与连续网络错误，自动重新检测 Windows 注册表代理端口并重建桥接，彻底消除重启 Clash 后必须重启客户端的痛点。

### 5. 交互与极简 UI 规范
- 主标题仅留 `云端算力`（删除全部技术自夸副标题）。
- 顶栏胶囊仅显示：`状态点 + 就绪 / 1 卡 · 82.4 CU`，悬停或点击展开极简切号面板。
- 守卫策略 15 项按「安全上限 / 抢卡策略 / 轮询间隔」3 组折叠呈现，所有括号说明改为右侧单位 + `InfoTooltip`。

### 6. 跨插件联动与降级行为
- 完整向后兼容现有 `ComputeProvider` 接口；新增智能切号能力作为可选参数透传，`trainer-studio` 与 `workload-comfyui` 无需强制依赖即可获益。

### 7. 硬验收门禁
- `plugins/provider-colab/tests/colab.test.ts` 补测：`accountRouter` 余额排序/冷却窗回避/并发上限回避、`WslProxyBridge` 断线重建幂等性。
- 真机 WSL2 实测：重启代理端口后桥接自动恢复；浏览器 E2E 确认界面零冗长副标题、`pnpm verify` 全绿。

---

## Phase 05：`nova.dataset-studio` 独立重构 — 强化面向炼丹的实操体验

### 1. 阶段目标与边界
- **目标**：把 `dataset-studio` 从基础图片浏览器升级为**面向 LoRA 炼丹的高效素材工作台**——内置分辨率分桶分析、缺标注/低质/损坏图一键筛选、批量触发词注入与查找替换、感知哈希去重，以及一键带着当前数据集直达炼丹页。
- **不做**：不引入重型本地 VLM/PyTorch 模型推理（保持桌面端轻盈，零 Python 强依赖）。
- **前置依赖**：Phase 03。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/dataset-studio/src/analyzer.ts`（纯 Node 图片头尺寸读取：PNG/JPEG/WebP 宽高解析、宽高比分桶统计、损坏图检测、低分辨率告警、缺 `.txt` 标注统计）
- `[NEW]` `plugins/dataset-studio/src/captionBatch.ts`（批量标注工具：统一前置/后置触发词、去重逗号标签、查找替换、一键补齐空白 `.txt`、修改前自动内存撤销快照）
- `[NEW]` `plugins/dataset-studio/src/dedupe.ts`（基于文件 SHA-256 精确去重 + 尺寸/字节近似重复分组）
- `[MODIFY]` `plugins/dataset-studio/src/server.ts`（新增 `GET /:name/health`、`POST /:name/captions/batch`、`POST /:name/dedupe`、发射 `dataset.ready_for_train` 事件）
- `[MODIFY]` `plugins/dataset-studio/src/client.tsx` & `[NEW]` `plugins/dataset-studio/src/CaptionBatchModal.tsx`（顶部紧凑体检条：总数 / 已标注率 / 分桶分布胶囊 / 异常项一键筛选；主按钮「以此开炼」直达 `/p/nova.trainer-studio?dataset=<id>`）

### 3. 数据模型与接口契约
- `DatasetHealthReport`（`GET /:name/health`）：
  ```ts
  export interface DatasetHealthReport {
    totalImages: number;
    captionedCount: number;
    missingCaptionFiles: string[];
    corruptedFiles: string[];
    smallImageFiles: string[]; // 短边 < 512px
    aspectBuckets: { label: string; count: number }[]; // 如 1:1 / 3:4 / 4:3 / 16:9 / 9:16
    duplicateGroups: string[][];
    readyForTraining: boolean;
  }
  ```
- `POST /:name/captions/batch` 载荷（Zod 强校验）：
  ```ts
  {
    action: 'prepend_trigger' | 'append_trigger' | 'replace' | 'create_missing';
    triggerWord?: string;
    find?: string;
    replaceWith?: string;
    dryRun?: boolean;
  }
  ```

### 4. 核心流程与状态机
- 列表选中数据集时异步拉取 `/:name/health`（服务端按 mtime 缓存，毫秒响应），顶部展示 4 个紧凑状态胶囊：`图数` / `标注覆盖率` / `主分辨率分桶` / `异常告警`。
- 批量触发词注入支持 `dryRun: true` 先预览前 5 条变更前后对比，用户确认后再原子写入 `.txt` 文件（自动处理中英文逗号、重复触发词去重）。

### 5. 交互与极简 UI 规范
- 主标题 `数据集`，删去冗长技术副标题；空态仅留 `暂无数据集` + `导入本地文件夹或压缩包`（11字）+ `导入数据集` 按钮。
- 图库支持 4 档快速筛选胶囊：`全部` / `缺标注` / `低分辨率` / `异常图`；支持键盘 `←` / `→` 切换单图并在右侧抽屉即时编辑标注。
- 每个数据集卡片与详情顶栏提供 `用于炼丹` 主操作按钮，点击写入选中上下文并跳转 `trainer-studio`。

### 6. 跨插件联动与降级行为
- 向 `DatasetProvider` 增量暴露 `getDatasetHealth(idOrName)`（可选方法），供 `trainer-studio` Step 1 与 Phase 14 预检直接消费。
- 若 `trainer-studio` 未启用，`用于炼丹` 按钮自动隐藏，不报错。

### 7. 硬验收门禁
- `plugins/dataset-studio/tests/dataset.test.ts` 补测：PNG/JPEG/WebP 宽高头解析、损坏文件识别、批量触发词防重复注入与 dryRun、精确去重与路径越界拦截。
- 浏览器 E2E：导入示例数据集 → 查看分桶与缺标注筛选 → 执行批量触发词注入 → 点击「用于炼丹」直达炼丹页且自动选中该数据集；`pnpm verify` 全绿。

---

## Phase 06：`nova.engine-headless-lora` 独立重构 — 通用可扩展 `ModelProfile` 引擎

### 1. 阶段目标与边界
- **目标**：彻底解除当前 `BUILTIN_RECIPES` 对特定模型的硬编码束缚，将 `engine-headless-lora` 重构为基于 SDK v2 `ModelProfile` 的**声明式、通用可扩展 LoRA 训练运行时**，支持任意开源新模型通过 JSON/YAML Profile 热插接入，并补齐精确显存估算公式、结构化遥测解析、按需采样与优雅早停协议。
- **不做**：不在此阶段做多模型实卡逐项调优基准（留待 Phase 16）；不重写 `trainer-studio` 前端。
- **前置依赖**：Phase 03（使用 SDK v2 `ModelProfile` 与 `TrainingEngine` v2）。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/engine-headless-lora/src/profiles/`（内置声明式参考 Profile JSON：`anima.json`、`moss_image.json`、`flux1_dev.json`、`sdxl_illustrious.json`、`dit_generic.json`）
- `[NEW]` `plugins/engine-headless-lora/src/vramEstimator.ts`（纯函数：结合 `ModelProfile.vram` 与当前配置精确估算显存占用与参数冲突列表，返回可一键自动修复的 `autoFixPatch`）
- `[NEW]` `plugins/engine-headless-lora/src/configCompiler.ts`（通用模板编译器：将 `ModelProfile` + `TrainJobSpec` + `resolvedAssetPaths` 编译为无头训练配置文件，优先消费 `storage-cloud` 预下载的本地路径而非强拉 HF）
- `[NEW]` `plugins/engine-headless-lora/src/telemetryParser.ts`（增强解析器：结构化提取 `step`、`totalSteps`、`loss`、`lr`、`vramUsedGb`、`speedText`、`checkpointPath`、`samplePath`、`oomDetected`）
- `[MODIFY]` `plugins/engine-headless-lora/src/server.ts`（实现全部 `TrainingEngine` v2 方法：`listModelProfiles`、`importModelProfile`、`deleteModelProfile`、`estimateVramGb`、`buildSmokeTestScript`、`buildGracefulStopScript`、`parseTelemetryLine`；隔离 venv 安装与一键回滚上一个可用 Git Ref）

### 3. 数据模型与接口契约
- 用户自定义 Profile 持久化路径：`${ctx.dataDir}/profiles/<id>.json`（经 `ModelProfileSchema` 严格校验，严禁覆盖内置 ID，支持导出/导入/删除）。
- `vramEstimator.ts` 估算公式：
  ```ts
  estimatedGb =
    (quantize ? vram.quantizedModelGb : vram.baseModelGb)
    - (cacheTextEmbeddings ? vram.teOffloadSavingGb : 0)
    + vram.perBatch1024Gb * batchSize * Math.pow(resolution / 1024, 2)
    + vram.rank32OverheadGb * (loraRank / 32)
    + 1.2; // CUDA context & PyTorch allocator baseline
  ```
- 冲突校验示例：当 `estimatedGb > gpuVramGb - 1.0` 时，自动生成 `severity: 'warning' | 'error'` 并附带 `autoFixPatch`（如自动开启 `quantizeMode: 'qfloat8'` 或 `cacheTextEmbeddings: true` 或降 `resolution`）。

### 4. 核心流程与状态机
- **优雅早停信号协议（`buildGracefulStopScript`）**：向云端写入 `/content/.nova_graceful_stop` 标志并发送 `SIGUSR1`（或框架约定的安全中断钩子），等待最多 90s 让训练进程落盘当前步 `.safetensors` 后再执行 `kill -TERM`（严格保留 `ignoreCancel: true`）。
- **上游版本安全回滚**：记录 `lastKnownGoodRef`，当新锁定 Ref 在云端 `buildInstallScript` 失败时，提供一键回退到上一个可用 Ref。

### 5. 交互与极简 UI 规范
- 本插件为纯后端引擎插件（无独立一级菜单），所有 Profile 管理与版本锁操作在 Phase 08 中集合化呈现在 `trainer-studio` 的模型抽屉与设置面板内。

### 6. 跨插件联动与降级行为
- 当 `configCompiler` 收到 `storage-cloud` 解析好的 `resolvedAssetPaths` 时，直接把底模路径指向云端 `/content/models/...`；未收到时自动回退为原始 HF Repo ID（保持零依赖独立可运行）。

### 7. 硬验收门禁
- `plugins/engine-headless-lora/tests/headless.test.ts` 补测：全部 5 套内置 Profile 通过 `ModelProfileSchema`、外部自定义新模型 Profile 热导入编译、显存估算与冲突自动修复补丁、`telemetryParser` OOM/Loss/Checkpoint/Sample 解析。
- 运行 `pnpm verify` 全绿。

---

## Phase 07：`nova.engine-custom-script` 独立重构 — 高级调试与自由框架运行时

### 1. 阶段目标与边界
- **目标**：把 `engine-custom-script` 升级为面向进阶玩家与新框架探索者的「零束缚调试引擎」——提供标准化 `NOVA_METRIC` JSONL 遥测协议（让任意外部训练框架：Kohya / SimpleTuner / Musubi-Tuner / Diffusers / 个人脚本都能完美接入星枢的 Loss 曲线、采样预览、早停与断点续训）。
- **不做**：不绑定任何单一第三方训练仓库。
- **前置依赖**：Phase 03。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/engine-custom-script/src/templates.ts`（内置 3 套高质量标准脚本模板：Diffusers LoRA 通用模板、Kohya/sd-scripts 模板、通用 Python 调试/基准模板，均内置 `NOVA_METRIC` 输出示例）
- `[NEW]` `plugins/engine-custom-script/src/protocol.ts`（标准单行 JSONL 协议解析：`__NOVA_TELEMETRY__ {"step":100,"total":1000,"loss":0.042,"sample":"/content/out/s100.png"}`，同时兼容用户自定义正则）
- `[MODIFY]` `plugins/engine-custom-script/src/server.ts`（实现 `TrainingEngine` v2 扩展：`buildSmokeTestScript`、`buildGracefulStopScript`、`parseTelemetryLine`；提供模板 CRUD 路由与注入环境变量预览接口，密钥字段恒定脱敏）

### 3. 数据模型与接口契约
- 标准云端遥测协议（任意脚本只需向 stdout 打印一行）：
  ```json
  __NOVA_TELEMETRY__ {"step":250,"totalSteps":2000,"loss":0.0384,"lr":0.0001,"vramUsedGb":18.4,"checkpointPath":"/content/out/step_250.safetensors","samplePath":"/content/out/sample_250.png"}
  ```
- 注入的标准化环境变量清单（全部通过 `shQuote` 安全导出）：`NOVA_RUN_ID`、`NOVA_JOB_NAME`、`NOVA_DATASET_DIR`、`NOVA_OUTPUT_DIR`、`NOVA_MODELS_DIR`、`NOVA_TRIGGER_WORD`、`NOVA_STEPS`、`NOVA_LR`、`NOVA_RANK`、`NOVA_RESOLUTION`、`NOVA_RESUME_PATH`、`NOVA_GRACEFUL_STOP_FILE`。

### 4. 核心流程与状态机
- 任意脚本监听 `$NOVA_GRACEFUL_STOP_FILE` 文件出现即可安全保存当前权重并 `exit 0`；未监听时在宽限期结束后由 `trainer-studio` 按标准 `SIGTERM → SIGKILL` 回收。

### 5. 交互与极简 UI 规范
- 集合化挂载于 `trainer-studio` 的引擎切换器内（不单独占用侧边栏一级菜单）；高级脚本编辑器仅在选择自定义引擎时展开。

### 6. 跨插件联动与降级行为
- 若 `storage-cloud` 已预下载模型至 `$NOVA_MODELS_DIR`，脚本可直接通过 `$NOVA_MODELS_DIR` 引用，免去重复下载逻辑；未安装 `storage-cloud` 时环境变量为空串，由用户脚本自行下载。

### 7. 硬验收门禁
- `plugins/engine-custom-script/tests/custom.test.ts` 补测：`__NOVA_TELEMETRY__` JSONL 解析与畸形行容错、3 套内置模板语法与环境变量注入、密钥脱敏与 ReDoS 防护。
- 运行 `pnpm verify` 全绿。
