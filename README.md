# 星枢 · Nova Studio 2.0

**原生轻盈、动态热插拔插件化的云端 AI 算力、LoRA 炼丹与 ComfyUI 隧道桌面客户端。**

采用 **Tauri 2（极薄 Rust 原生桌面壳）+ Node 24 纯 TypeScript 插件微内核 + React 19 Apple 浅色极简设计语言（macOS HIG）** 全新从零构建，零第三方遗留包袱，天然适配 AI 辅助开发与多人团队长期演进。

---

## 核心特性

- **原生苹果极简桌面体验**：Apple 浅色极简优先（磨砂浅灰侧栏 + 纯白高留白画布 + 一键深暗黑切换）、无边框一体化标题栏、系统托盘最小化后台守护、原生文件/目录对话框、右侧 Inspector 渐进披露抽屉与 `Ctrl+K` Spotlight 全局命令面板；Phase 03 已在 `@nova/ui` 新增 4 个纯 SVG/交互组件（`MetricSparkline`、`VramBudgetBar`、`StepWizard`、`InfoTooltip`，零第三方图表库）、升级 `EmptyState`/`Modal`/`SchemaForm`（含 `savedValues` 密钥边界、任意 `secret: true` 字段 `type="password"` 掩码渲染与稳定输入包装容器，避免 `清除`/`撤销清除`/单位切换重挂载 `<input>` 或失焦）并落地统一浮层栈（`useOverlayLayer`、`hasLockedOverlay`，供宿主 `Modal`/`InspectorDrawer`/`SpotlightModal`/`QuitGuardModal` 共用，外部插件 `scripts/build-plugins.mjs:60` 保持 26 项公开导出不变，向后兼容旧插件），同步落地宿主 6 组侧栏（尊重 `hiddenInSidebar` 与 `< 900px` 窄窗折叠）、总控台双主线严格 `category === 'workload'` 6 态动态发现（零硬编码插件 ID、`/api/core/health` `runsActive` 全局活跃计数经 SSE 失效刷新与只读漫游）、各宿主页显式加载/错误重试态、插件中心分组筛选/依赖查看（非空缓存刷新失败亦显式展示 `加载失败`/`重试`、隐藏过期列表与依赖并保留 `?group=`，描述 `<= 18` 字与 409 保护）、设置页 `InfoTooltip`（单调脏版本、未配置密键退格清空仅取消草稿而不进入待清除、`['settings']` 缓存回写、防重复提交、不提交 `'__REDACTED__'` 与跳过密键数字校验）、`SpotlightModal` 与 `QuitGuardModal`（`onActiveChange` 联动拦截 `Ctrl+K`/搜索）及全宿主 Apple 文案精简。
- **完整运行时动态热插拔插件体系**：支持目录扫描、本地文件夹与 `.zip` 压缩包热安装、运行时启用/停用/热重载/卸载、`Disposable` 全自动资源回收与前后端崩溃隔离；微内核已落地向后兼容的 SDK v1/v2（Phase 01–02）契约、`contributes.group` 集合分组聚合与 `hiddenInSidebar` 导航过滤、激活前 `onMigrateSettings` 原子迁移（含同键写入 `is_secret = MAX(...)` 单调保密、无钩子密级原地升级、CAS 并发防丢失、`SETTINGS_MIGRATION_CONFLICT` 回滚、存量防清空、`GET`/`PUT` 双重遮罩、`'__REDACTED__'` 防覆写与 `_schemaVersion` 防降级）、通用 5 步生命周期安全错误边界（`lifecycleError.ts`，覆盖清单密键、DB 历史 `is_secret=1`、激活期 `getCore`/写密值、`SyntaxError`/非 `Error` 归类、全协议 URL 脱敏与 `240` 字符截断，零特判）、算力代理展示源头脱敏与传输解耦（`wslProxyBridge.ts` 支持 `WslProxyBridgeDeps` 可选探针注入），以及 `/api/core/capabilities`、`/api/core/diagnostics` 可选存储/自动化发现、缺席降级、全协议（`http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等）单遍线性脱敏、非 `Error` 异常零序列化与注册表逐回调隔离（6 个业务插件内部 UI 重构及 `storage-cloud`/`workflow-automation` 插件属 Phase 04+）。
- **可替换、可独立更新的训练器三层架构**：编排层 ↔ `TrainingEngine` 插件 ↔ 声明式 `ModelProfile` v2 清单完全解耦。内置 **通用无头 LoRA 引擎（Phase 06 已升级）**——提供 5 套内置声明式参考画像 JSON（`anima` / `moss_image` / `flux1_dev` / `sdxl_illustrious` / `dit_generic`，均通过 `ModelProfileSchema`）与 `${ctx.dataDir}/profiles/<id>.json` 热加载（禁覆盖内置 ID、导入前先完成 Schema、默认量化模式与配方转换校验再原子写盘或更新缓存，非法同名导入拒绝并保留原磁盘文件与缓存；热载与冷启遇损坏 JSON、非法 Schema 或非法默认量化模式时单条隔离跳过并记录可诊断告警，经 `ProfileStore.getDiagnostics()`、`GET /profiles`、`GET /profiles/diagnostics` 与 `ctx.registerDiagnostic` 暴露，确保内置 5 份与有效外部配方始终可用；兼容旧版 `custom-recipes.json` 与外部 `profiles/*.json` 时均先读原始 `Buffer` 并以 `TextDecoder('utf-8', { fatal: true, ignoreBOM: false })` 严格解码（精准拒收非法 UTF-8 字节序列并记录 `invalid_utf8` 诊断，同时正常兼容合法字面 U+FFFD `0xEF 0xBF 0xBD`/`\uFFFD`、中文、Emoji 与 UTF-8 BOM），并严格区分 `ENOENT`（首次正常建表）与读错（`EIO`/`EACCES`）、软链、非文件、非法 UTF-8、损坏 JSON、非数组根、重复或部分坏项，异常时 `listRecipes` 只读降级保留内置与最近有效项并上报诊断，`importRecipe`/`deleteRecipe` 明确抛错拒写且逐字节保原件，恢复合法原件后自动清零告警并恢复读写）、统一量化配置解析（`quantizeConfig.ts` 收口单一权威字段 `quantizeMode` 并兼容旧别名 `qtype`，确保配方默认、显存估算与编译 YAML 三者严格一致，不支持或冲突量化选择明确报错拒绝、不静默回退）、`vramEstimator` 显存估算（与 `trainer-studio/src/vramMath.ts` 对齐关闭梯度检查点时激活显存 `2x` 增量）与 `gpuVramGb - 1.0` 冲突一键 `autoFixPatch`（低于配方 `minSupportedVramGb` 时保留 `vram-below-min-supported` 硬冲突且 `converged: false`、绝不提示修复成功）、`configCompiler`（严格区分 `gradientCheckpointing` 能力/默认/用户显式值与 `seed` `0..2147483647` 含 `seed: 0` 真实写入 `train.seed`/`sample.seed` 及启动脚本 `PYTHONHASHSEED`，未传省略不伪造；对不支持的 `gradientCheckpointing`/`cacheTextEmbeddings`/`disableSampling`/`resumeCheckpointPath`/`quantizeTe`/`supportedResolutions` 与非法字段值一律明确抛错拒收绝不静默忽略，legacy 配方同步补齐消费；优先消费 `storage-cloud` 预下载 `/content/models/...` 路径，缺席回退 HF Repo ID）、结构化 `telemetryParser`（`step`/`totalSteps`/`loss`/`lr`/`vramUsedGb`/`speedText`/`checkpointPath`/`samplePath`/`oomDetected`，256 KiB 尾窗 O(n) 解析并过滤日期/分片噪音）、`buildSmokeTestScript`/`buildGracefulStopScript`（`/content/.nova_graceful_stop` + `SIGUSR1` 最多等 90s 再 `kill -TERM`，配合 `ignoreCancel: true`）、`lastKnownGoodRef` 安装失败一键回滚及 `new URL()` 严格拦截 SSRF 与内嵌凭据——并搭配 **万能自定义脚本引擎（Phase 07 升级）**——提供标准 `__NOVA_TELEMETRY__` 单行 JSONL 遥测协议（支持 UTF-8 跨块/半行缓冲、`total`/`sample` 短字段别名、OOM 检测与畸形/超大行/原型污染/路径穿越容错）、3 套内置标准模板（Diffusers LoRA 与 Kohya/sd-scripts 真实子进程启动包装器，强制校验已配置训练入口与依赖、缺依赖/失败时非零阻断、转发 `SIGTERM`/`$NOVA_GRACEFUL_STOP_FILE` 并按训练模板仅在真实非空模型权重落盘时上报 `checkpointPath`——严格排除 `optimizer.bin`/`random_states_0.pt`/`scheduler.bin`/`scaler.pt`/`training_args.bin`/`rng_state*.pth`、DeepSpeed/FSDP 状态与 `*-state/`/`optimizer_states/` 等嵌套状态目录及历史旧模型；以及显式标记 `isSimulation: true`、输出隔离在独立调试目录且绝不写入正式产物目录的通用 Python 遥测调试模拟示例，均支持 `$NOVA_MODELS_DIR` 降级回退）、12 项 `shQuote` 安全导出环境变量、ReDoS 静态免疫自定义正则校验、`job_spec.json` 与 `/env-preview` 密钥恒定脱敏、`TrainingEngine` v2 扩展（`buildSmokeTestScript`/`buildGracefulStopScript`/`parseTelemetryLine`）与模板 CRUD 路由（TS 插件本地绝不导入 `child_process` 或执行未知用户脚本）。
- **极简 3 步云端 LoRA 炼丹工作台（Phase 08 · `nova.trainer-studio`）**：将炼丹配置重构为 Apple 极简 **3 步向导（`1. 数据与模型` → `2. 参数` → `3. 算力与启动`）**（主标题仅留 `炼丹`，基于 `@nova/ui` `StepWizard` / `VramBudgetBar` / `InspectorDrawer` / `InfoTooltip`，已删除旧版 `TrainerInspector.tsx`、保留 `TrainerRunPanel.tsx` 与 `monitor.ts` 兼容 Phase 09）；Step 2 首屏严格直显 **6 项核心参数**（`jobName`、`triggerWord`、`steps`、`loraRank`、`learningRate`、`resolution` 胶囊选择），其余高阶配置收拢至 4 分组高级抽屉（`训练核心`、`显存与量化`、`采样与保存`、`断点与底模覆写`），任一参数变更 250ms 防抖调 `POST /estimate` 实时估算显存/耗时/CU（Step 3 以 3 枚 `tabular-nums` 胶囊呈现）并同步前后端唯一真源 `resolvedConfig`（含 `seed: 0` 零种子精确透传与未填省略、`gradientCheckpointing` 显式开关及关闭时 `2x` 激活显存同口径对齐、以及 `supportsGradientCheckpointing`/`supportsTeCache`/`supportsMidSampling`/`supportsResume`/`supportsQuantize` 能力门禁在 UI 禁用标示并在 `/estimate`/`/start` 报 `error` 拦截、切换画像自动重置不支持能力并保留未冲突脏字段、`reuseSession` 按实况会话硬件校验与 G4 保护）；严格区分**低显存硬错误**（`gpuVramGb < minSupportedVramGb` 或最低安全配置仍超限时返回 `vram-hardware-insufficient` `severity: 'error'` 且压制全部 `autoFixPatch`，绝不给出假修复）与**合法自动修复**（所有 `autoFixPatch` 经二次重算验证错误清零且永不覆盖 `jobName`/`triggerWord`/`datasetId` 与原型键，修复后估算与 `POST /start` 100% 一致，未修复 `error` 冲突/无数据集/禁用引擎/缺失断点均在抢锁与 `provider.acquire` 前 `400` 拦截）；内置零外部依赖严格 UTF-8 JSON/YAML 解析器（拒锚点 `&`/别名 `*`/Tab/合并键/标签/原型污染与 SSRF 资产 URL）支持 `POST /profiles/import` 与 `DELETE /profiles/:id`（禁删内置画像）及 `ctx.dataDir/user-presets.json` 原子持久化用户预设；全面联动 P04–P07（自动发现多引擎 `ModelProfile` / 配方、消费 P05 `getDatasetHealth` 体检徽章并响应 `?dataset=<id>` 与 `dataset.ready_for_train` 丝滑落位、统一 `quantizeMode` 量化口径、保持 P04 G4 失败与完训零自动释放及 `shouldAutoStopAfterFinish()` / `isDownloadNonEmpty()` / `kill -TERM` `ignoreCancel: true` 零丢数据保护），按 `hasStorageCloud` / `hasWorkflowAutomation` 优雅显隐可选模块并为 P13 独立分支预留无耦合合并接口。
- **面向 LoRA 炼丹的高效数据集工作台（Phase 05 · `nova.dataset-studio`）**：纯 Node 零重型依赖解析 PNG（IHDR + CRC32 + 分块完整性）/ JPEG（SOF0/SOF1/SOF2）/ WebP（VP8/VP8L/VP8X）真实宽高，精准识别坏图/截断/0 字节/伪装文本图与 `< 512px` 低分辨率图，输出 `1:1` / `3:4` / `4:3` / `16:9` / `9:16` / `other` 宽高比分桶与目录 mtime 签名缓存体检报告；图库与健康体检严格区分合法已标注（`ok`）、合法空/纯空白 UTF-8（`empty`）、缺失（`missing`，仅真 `ENOENT`）与标注读错（`read_error`，含非 UTF-8 如 GBK `d6d0cec4` / 截断 UTF-8 / `EIO` / `EACCES` / 软链等），读错单列 `captionReadErrorFiles` 且不计入已标注或缺失、阻断 `readyForTraining`、前端卡片与右侧编辑抽屉展示可读错误原因并锁定只读禁止保存；单张保存 `PUT /:name/caption` 落盘前强制复检当前磁盘原件（防绕过前端或打开页面后原件被改坏），遇 `INVALID_UTF8` 返回 HTTP 422、遇软链/越界返回 HTTP 400、遇 `EIO`/`EACCES`/非常规文件等读错返回 HTTP 500 且均零写盘逐字节保原件，仅 `ENOENT` 或合法 UTF-8 允许原子写入；防环深度扫描上限放宽至 `32` 层；支持批量标注强校验（前置/后置触发词、中英文逗号规范化与大小写无关去重、整词查找替换不误伤子串、一键补齐缺标、`dryRun` 前 5 条预演、临时文件+rename 原子写、软链/越界拦截；读取 `.txt` 先取原始字节并用 `TextDecoder('utf-8', { fatal: true })` 严格校验无损 UTF-8 解码，仅 `ENOENT` 按无标注处理，遇非 UTF-8 编码如 GBK 或 `EIO`/`EACCES`/`EPERM`/`EISDIR` 等非 `ENOENT` 读错均于整批写入前直接中止零写盘、不入撤销栈并分别返回 HTTP 422 `INVALID_UTF8` / HTTP 500 明确提示；内存撤销快照保存精确写前原始字节 `previousBytesBase64`（含 UTF-8 BOM/CRLF 等）与写后预期字节/原始字节 SHA-256，撤销前逐个核对磁盘当前原始字节与写后版本一致，遇手工修改（含仅增删 BOM/换行）、意外新建、删除或读错时整批不写并返回 HTTP 409 冲突错误且保留快照不出栈，恢复时直接原子写入原始字节保证 100% 逐字节无损还原，落盘写/删遇真实 I/O 失败保留未恢复快照项供重试、仅全部真实完成后出栈）、SHA-256 精确去重与同尺寸轻量像素/块指纹近似重复分组；极简 UI 提供 4 胶囊体检条、图库筛选与三态徽章、`←`/`→` 键切图编辑与「用于炼丹」直达炼丹页联动（发射 `dataset.ready_for_train` 与 `?dataset=<id>`，未启用 `trainer-studio` 时自动隐藏）。
- **生产级云端可靠性与无感算力池（Phase 04 `nova.provider-colab`）**：Node 24 原生 `node:sqlite` 持久化运行态（客户端重启自动重附着云端 `train.pid` 与 15m 续期看门狗，支持单条事件成对采集并每轮单次批量提交 `lossHistory` 最近 200 点 / `samples` / `preflightOk` / `downloadProgress` 指标持久化，跨块日志支持增量 `"partial"` 标志、`262_144` 字符（留尾 `8_192`）有界缓冲、UTF-8 多字节与 UTF-16 代理对安全切分，在逻辑行完成或真实 EOF 解析并保持半行防空转/取消/停卡守卫）、12 MiB 分片传收 + SHA-256 校验、WSL 3 项原子热补丁、零丢数据自动停卡守卫、单一 SSE 事件总线（0 轮询风暴）；Phase 04 将 `nova.provider-colab` 升级为「无感算力池」：新增纯函数多账号智能路由 `accountRouter.ts`（`balanceCu === null`/`usageStale` 严格 fail-closed、`<= minBalanceCu`/并发上限/412（10m）与 503（2m）冷却窗回避、粘性 `preferredAccountId` 与精确 `switched` 语义）、`WslProxyBridge` 单飞锁（合并 `forceProbe: true` 并发防双启）与断线/代理换端口 10s 窗口有界退避自愈（`1s -> 2s -> 4s`，自动重读 Windows 注册表代理端口并保持 P02 脱敏零泄露）、`provisioner`/`ledger` 杜绝未传 `reuseSession` 同名覆盖漏计费（409 拦截同账号重名、异账号隔离）、严格按每会话账号状态文件核实端点归属（严禁单凭 `before/after` 差集认领或释放并发无关端点及多端点；当分配命令返回非明确拒绝错误如超时、`ETIMEDOUT`/`ECONNRESET`/网络断开/进程中断/网关错误或未知 stderr 时，即使首次远端列表查询成功但暂空且状态文件暂无新端点仍判受理未知 `unknown_outcome`，与远端查询失败或未核实归属一律立即挂起、停止重试并持久化待核清记录，保留账号、`idempotencyKey`、`sessionName`、`hardware` 与 `endpoint: knownEp ?? null`，刷新可核对延迟出现的实例而不误删不误停，未核清前同键重交与重启均拒开新卡/释放/重启/停卡；同时按实际下发 `runWslScript` 时点严格区分取消：提交前取消（含入口、前置校验、额度刷新、`ensurePatched`、`allocationGate`、`before` 列表查询及 `slotLock.acquireRead` 后下发前最后瞬间）不发出申请且不留待核锁，干净抛 `开卡已取消`；一旦已下发且未确认被拒（含取消、超时、首次列表暂空或 `runWslScript` 抛出异常）均统一对账并持久化待核记录（可及则补读状态文件端点，并发刷新与迟到端点原地合并且不复活已清记录），零释放、零停卡、零重试；明确拒绝如 HTTP `400`/`401`/`403`/`412`/`429`/`503`/配额不足/无可用 GPU/账号被拒且无新增端点时（即使伴随取消）不留待核锁、后续同键仍可重交）、G4 已连接后遇探针失败/超时/取消严禁主动释放、重启或停卡且仍持久记住已分配 G4 端点（同键/同名重交与重启未核清前均拒开新卡，独立存放 `pendingAllocations` 不污染就绪列表，兼容最小 mock 账本）、提供方 `ComputeProvider.release()` 对自动释放 G4 及延迟待核清 G4 实施硬保护（`G4_AUTO_RELEASE_PROTECTED` / `G4ReleaseProtectedError` 拒绝并发送告警事件、零调用 `stopSession`，同时保持非 G4 自动费用保护与显式人工停卡路由 `POST /stop` 正常可用）、HTTP 503 在 `autoRetry: true` 时可按策略排队重试而在 `autoRetry: false` 时严格单次申请不重试、跨账号同 `idempotencyKey` 重放严格按归属账号核对身份与活跃账号（绝不拼接异账号邮箱，未核准正确账号拒绝复用与新开卡，同账号正常复用不变）、开卡前身份/余额预检与无活跃隧道冲突时的单轮防环路自动切号接力、可中断孤儿核查（支持 `AbortSignal`），以及 `GET /pool-summary`、`POST /accounts/auto-select`（有活跃隧道默认 409 防断连）与 Apple 极简双层界面（主标题 `云端算力`、顶栏摘要胶囊、环境就绪后引导隐身与守卫 15 项 3 组折叠），100% 保持独立 `nova-studio` Keyring、双层看门狗、`wslTransport` Base64/stdin、`COLAB_CLI_ASSIGN_RETRIES=0`、`nova_proxy_guard` 与 `/api/control/*` 10 条既有路由兼容。
- **轻量 ComfyUI 云显卡隧道**：极速部署、端口转发打开外部浏览器或一键拉起本机 Comfy Desktop（绝不修改 `installations.json`）、同步工作流与按任务子目录防重名 LoRA。

---

## 环境要求（Windows）

- **Node.js `>= 24.0.0`**（原生内置 `node:sqlite`，零 C++ / `node-gyp` 编译依赖）
- **`pnpm >= 10.0.0`**
- **WSL2 (`Ubuntu-24.04`)** + `google-colab-cli >= 0.8.1`（内置一键环境引导与原生多账号管理，**已完全独立，无需任何外部客户端**）
- *（仅运行或打包桌面壳时需要）* **Rust (`cargo` / `rustc`)**；纯前端与插件开发无需 Rust

---

## 3 分钟快速启动（PowerShell 5.1）

```powershell
# 1. 克隆并安装依赖
git clone https://github.com/clairwynn/nova-studio.git
cd nova-studio
pnpm install

# 2. 构建核心包、全部官方插件与前后端
pnpm build

# 3a. 纯 Web 开发调试模式（无需 Rust，打开 http://localhost:5173）
pnpm dev

# 3b. 原生 Tauri 2 桌面客户端开发模式（先开终端运行 pnpm dev:server，再运行）
pnpm dev:desktop

# 4. 一键打包 Windows 原生客户端与 NSIS 安装包
pnpm build:desktop

# 5. 运行全量类型检查、单元测试与构建门禁（当前 11/12 包配置 typecheck，@nova/desktop 无该脚本；WSL2、桌面端与云端实机链路待实测）
pnpm verify
```

---

## 工程文档索引

- [`docs/roadmap/README.md`](./docs/roadmap/README.md) — **20 阶段远景开发路线图与全插件工程规格书（8 卷体系，覆盖 SDK v2、6 插件独立重构与集合化、2 新插件、双主线全链路闭环与 3.0 交付）**
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — 系统微内核、Tauri 2 桌面壳、SQLite 6 表与 SSE 事件流架构详解
- [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md) — 星枢 Nova Studio 2.0 权威插件开发规范、SDK v1/v2（Phase 01–02）契约、Phase 03 `@nova/ui` 与宿主界面规范、Phase 04 无感算力池（`nova.provider-colab`）、Phase 05 数据集体检与批量标注（`nova.dataset-studio`）、Phase 06 声明式 `ModelProfile` 无头引擎（`nova.engine-headless-lora`）、Phase 07 自定义脚本 JSONL 遥测引擎（`nova.engine-custom-script`）、Phase 08 炼丹 3 步向导与分层参数估算/导入契约（`nova.trainer-studio`），以及 P13（`nova.workflow-automation`）独立分支后续与 `trainer-studio` 的合并点清单与发布前自检指南
- [`AGENTS.md`](./AGENTS.md) — AI 编程助手协作红线与工程纪律
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 团队协作、测试门禁与密钥零泄露规范
