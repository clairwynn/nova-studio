# 星枢 · Nova Studio 2.0

**原生轻盈、动态热插拔插件化的云端 AI 算力、LoRA 炼丹与 ComfyUI 隧道桌面客户端。**

采用 **Tauri 2（极薄 Rust 原生桌面壳）+ Node 24 纯 TypeScript 插件微内核 + React 19 Apple 浅色极简设计语言（macOS HIG）** 全新从零构建，零第三方遗留包袱，天然适配 AI 辅助开发与多人团队长期演进。

---

## 核心特性

- **原生苹果极简桌面体验**：Apple 浅色极简优先（磨砂浅灰侧栏 + 纯白高留白画布 + 一键深暗黑切换）、无边框一体化标题栏、系统托盘最小化后台守护、原生文件/目录对话框、右侧 Inspector 渐进披露抽屉与 `Ctrl+K` Spotlight 全局命令面板；Phase 03 已在 `@nova/ui` 新增 4 个纯 SVG/交互组件（`MetricSparkline`、`VramBudgetBar`、`StepWizard`、`InfoTooltip`，零第三方图表库）、升级 `EmptyState`/`Modal`/`SchemaForm`（含 `savedValues` 密钥边界、任意 `secret: true` 字段 `type="password"` 掩码渲染与稳定输入包装容器，避免 `清除`/`撤销清除`/单位切换重挂载 `<input>` 或失焦）并落地统一浮层栈（`useOverlayLayer`、`hasLockedOverlay`，供宿主 `Modal`/`InspectorDrawer`/`SpotlightModal`/`QuitGuardModal` 共用，外部插件 `scripts/build-plugins.mjs:60` 保持 26 项公开导出不变，向后兼容旧插件），同步落地宿主 6 组侧栏（尊重 `hiddenInSidebar` 与 `< 900px` 窄窗折叠）、总控台双主线严格 `category === 'workload'` 6 态动态发现（零硬编码插件 ID、`/api/core/health` `runsActive` 全局活跃计数经 SSE 失效刷新与只读漫游）、各宿主页显式加载/错误重试态、插件中心分组筛选/依赖查看（非空缓存刷新失败亦显式展示 `加载失败`/`重试`、隐藏过期列表与依赖并保留 `?group=`，描述 `<= 18` 字与 409 保护）、设置页 `InfoTooltip`（单调脏版本、未配置密键退格清空仅取消草稿而不进入待清除、`['settings']` 缓存回写、防重复提交、不提交 `'__REDACTED__'` 与跳过密键数字校验）、`SpotlightModal` 与 `QuitGuardModal`（`onActiveChange` 联动拦截 `Ctrl+K`/搜索）及全宿主 Apple 文案精简。
- **完整运行时动态热插拔插件体系**：支持目录扫描、本地文件夹与 `.zip` 压缩包热安装、运行时启用/停用/热重载/卸载、`Disposable` 全自动资源回收与前后端崩溃隔离；微内核已落地向后兼容的 SDK v1/v2（Phase 01–02）契约、`contributes.group` 集合分组聚合与 `hiddenInSidebar` 导航过滤、激活前 `onMigrateSettings` 原子迁移（含同键写入 `is_secret = MAX(...)` 单调保密、无钩子密级原地升级、CAS 并发防丢失、`SETTINGS_MIGRATION_CONFLICT` 回滚、存量防清空、`GET`/`PUT` 双重遮罩、`'__REDACTED__'` 防覆写与 `_schemaVersion` 防降级）、通用 5 步生命周期安全错误边界（`lifecycleError.ts`，覆盖清单密键、DB 历史 `is_secret=1`、激活期 `getCore`/写密值、`SyntaxError`/非 `Error` 归类、全协议 URL 脱敏与 `240` 字符截断，零特判）、算力代理展示源头脱敏与传输解耦（`wslProxyBridge.ts` 支持 `WslProxyBridgeDeps` 可选探针注入），以及 `/api/core/capabilities`、`/api/core/diagnostics` 可选存储/自动化发现、缺席降级、全协议（`http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等）单遍线性脱敏、非 `Error` 异常零序列化与注册表逐回调隔离。
- **可替换、可独立更新的训练器三层架构**：编排层 ↔ `TrainingEngine` 插件 ↔ 声明式 `ModelProfile` v2 清单完全解耦，内置 **通用无头 LoRA 引擎（Phase 06 · `nova.engine-headless-lora`）**（5 套内置模型画像、热加载、严格 UTF-8 解码、统一 `quantizeMode`、`vramEstimator`、`configCompiler`、`telemetryParser`、`buildSmokeTestScript`/`buildGracefulStopScript`）与 **万能自定义脚本引擎（Phase 07 · `nova.engine-custom-script`）**（`__NOVA_TELEMETRY__` JSONL 遥测协议、3 套内置模板、12 项安全环境变量与脱敏）。
- **极简 3 步炼丹向导与全屏专注监控台（Phase 08–09 · `nova.trainer-studio`）**：3 步向导（`数据与模型 → 参数 → 算力与启动`）、全屏 6 节点监控台、`MetricSparkline` 200 点折线图、`SampleGallery` 安全采样预览、`POST /runs/:id/sample-now` 与 `POST /runs/:id/graceful-stop`、单源产物完整性校验（`artifactPolicy.ts` / `safetensorsCheck.ts` / `driveSync.ts`）、按任务 ID 物理隔离产物目录与历史续训，并整合 P13 `sessionReleaseGuard` / 启动幂等去重 / `expectedAccountId` 核准账号校验 / `TrainingWorkloadPort` 注册。
- **面向 LoRA 炼丹的高效数据集工作台（Phase 05 · `nova.dataset-studio`）**：纯 Node 解析 PNG/JPEG/WebP 宽高与健康体检、严格 UTF-8 标注读写保护与字节级无损撤销、SHA-256 精确去重与近似重复分组、一键直达炼丹联动。
- **生产级云端可靠性与无感算力池（Phase 04 · `nova.provider-colab`）**：Node 24 `node:sqlite` 持久化运行态、多账号智能路由 `accountRouter.ts`、`WslProxyBridge` 单飞锁与退避自愈、分配对账与 `pendingAllocations` 挂起保护、G4 自动释放硬保护、12 MiB 分片传收 + SHA-256 校验与单条 SSE 事件总线。
- **云端 ComfyUI 独立创作主线（Phase 10 · `nova.workload-comfyui`）**：独立运行、3 套内置预设、只读扫描本地工作流/LoRA（绝不修改 `Comfy Desktop\installations.json`）、端口预检、全路径零主动停卡、`comfyTargetGuard.ts` 前置归属校验与 `opEpoch` 防并发竞态、免重启热同步 LoRA。
- **多源云端模型直下、持久化缓存复用与产物多目标归档（Phase 11–12 · `nova.storage-cloud`）**：多源校验防 SSRF/注入、凭据即毁隔离、整批暂存校验与原子发布、64 位 SHA-256 `cacheKey` 缓存复用（默认关闭写回，安全零自动挂盘）、`POST /archive` 三目标按任务隔离原子归档与归属冲突保旧。
- **工作流自动化与对比实验（Phase 13 · `nova.workflow-automation`）**：SDK/注册中心公开可选 `TrainingWorkloadPort`（`startTraining` / `cancelTraining` / `findRunByIdempotencyKey`）、`GET /datasets` 动态发现、单任务与最多 12 组网格实验调度、3 次掉卡接力与 5 分钟熔断、派发前原子持久化 `pendingDispatchKey`、`runLookup.ts` 重启核验防盲重发与 `settledRunIds` 迟到 CU 单次结算、公网 `https://` 脱敏通知与零 `setInterval` 单 SSE「自动化」页面。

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
- [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md) — 星枢 Nova Studio 2.0 权威插件开发规范、SDK v1/v2（Phase 01–02）契约、Phase 03–13 全部 8 个官方插件（`provider-colab`、`dataset-studio`、`engine-headless-lora`、`engine-custom-script`、`trainer-studio`、`workload-comfyui`、`storage-cloud`、`workflow-automation`）契约与发布前自检指南
- [`AGENTS.md`](./AGENTS.md) — AI 编程助手协作红线与工程纪律
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 团队协作、测试门禁与密钥零泄露规范
