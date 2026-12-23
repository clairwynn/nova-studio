# 星枢 · Nova Studio 2.0

**原生轻盈、动态热插拔插件化的云端 AI 算力、LoRA 炼丹与 ComfyUI 隧道桌面客户端。**

采用 **Tauri 2（极薄 Rust 原生桌面壳）+ Node 24 纯 TypeScript 插件微内核 + React 19 Apple 浅色极简设计语言（macOS HIG）** 全新从零构建，零第三方遗留包袱，天然适配 AI 辅助开发与多人团队长期演进。

---

## 核心特性

- **原生苹果极简桌面体验**：Apple 浅色极简优先（磨砂浅灰侧栏 + 纯白高留白画布 + 一键深暗黑切换）、无边框一体化标题栏、系统托盘最小化后台守护、原生文件/目录对话框、右侧 Inspector 渐进披露抽屉与 `Ctrl+K` Spotlight 全局命令面板。
- **完整运行时动态热插拔插件体系**：支持目录扫描、本地文件夹与 `.zip` 压缩包热安装、运行时启用/停用/热重载/卸载、`Disposable` 全自动资源回收与前后端崩溃隔离；微内核已落地向后兼容的 SDK v1/v2（Phase 01–02）契约、`contributes.group` 集合分组聚合与 `hiddenInSidebar` 导航过滤、激活前 `onMigrateSettings` 原子迁移（含同键写入 `is_secret = MAX(...)` 单调保密、无钩子密级原地升级、CAS 并发防丢失、`SETTINGS_MIGRATION_CONFLICT` 回滚、存量防清空、`GET`/`PUT` 双重遮罩、`'__REDACTED__'` 防覆写与 `_schemaVersion` 防降级）、通用 5 步生命周期安全错误边界（`lifecycleError.ts`，覆盖清单密键、DB 历史 `is_secret=1`、激活期 `getCore`/写密值、`SyntaxError`/非 `Error` 归类、全协议 URL 脱敏与 `240` 字符截断，零特判）、算力代理展示源头脱敏与传输解耦（`wslProxyBridge.ts` 支持 `WslProxyBridgeDeps` 可选探针注入），以及 `/api/core/capabilities`、`/api/core/diagnostics` 可选存储/自动化发现、缺席降级、全协议（`http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等）单遍线性脱敏、非 `Error` 异常零序列化与注册表逐回调隔离（UI 设计系统 v2 与宿主文案清洗属 Phase 03+）。
- **可替换、可独立更新的训练器三层架构**：编排层 ↔ `TrainingEngine` 插件 ↔ JSON 配方清单完全解耦。内置 **通用无头 LoRA 引擎**（Anima / MOSS-Image / FLUX 预设 + Git 版本锁/上游检查 + 外部 JSON 配方热导入）与 **万能自定义脚本引擎**（零代码接入任意新框架）。
- **生产级云端可靠性**：Node 24 原生 `node:sqlite` 持久化运行态（客户端重启自动重附着云端 `train.pid` 与 15m 续期看门狗，支持单条事件成对采集并每轮单次批量提交 `lossHistory` 最近 200 点 / `samples` / `preflightOk` / `downloadProgress` 指标持久化，跨块日志支持增量 `"partial"` 标志、`262_144` 字符（留尾 `8_192`）有界缓冲、UTF-8 多字节与 UTF-16 代理对安全切分，在逻辑行完成或真实 EOF 解析并保持半行防空转/取消/停卡守卫）、12 MiB 分片传收 + SHA-256 校验、WSL 3 项原子热补丁、零丢数据自动停卡守卫、单一 SSE 事件总线（0 轮询风暴）。
- **轻量 ComfyUI 云显卡隧道**：极速部署、端口转发打开外部浏览器或一键拉起本机 Comfy Desktop（绝不修改 `installations.json`）、同步工作流与按任务子目录防重名 LoRA。
- **工作流自动化与对比实验（P13 0021–0023 定向返修 `nova.workflow-automation` + `nova.trainer-studio` + 公开 `TrainingWorkloadPort`）**：SDK/注册中心公开可选 `TrainingWorkloadPort`（`startTraining(payload, { idempotencyKey?, expectedAccountId? })` / `cancelTraining` / `findRunByIdempotencyKey`，`PluginManager` 自动绑定 `subscriptions` 清理），`nova.trainer-studio` 抽离并注册真实训练启停服务（写入 `_idempotencyKey` 防重发，在 `acquire()` 拿到会话后、挂载/上传/启动训练前严格核对 `session.accountId === expectedAccountId`，缺失或不一致立即拒绝启动并标记 `failed` 且绝不调用 `release()` 误停他人云卡，缺失数据集/引擎拒绝返回 `undefined` 报错；新增 `sessionReleaseGuard.ts` 保护全部 G4 机型会话（兼容 `G4`/`g4`/`G4-80GB`/`RTX PRO 6000` 等大小写与变体），在数据集上传/脚本上传/安装/启动异常、取消及正常完结/重启重附着等任意路径下即使 `autoStop: true` 亦严格零调用 `provider.release()` 并记录保卡原因，同时原样保留非 G4（L4/T4/A100）费用保护、`shouldAutoStopAfterFinish()` 与 `ignoreCancel: true`）；`nova.workflow-automation` 废除假默认执行器，新增 `GET /datasets` 经 `ctx.registry.listDatasetProviders()` 暴露真实可选数据集（零硬编码插件 ID / 零跨插件导入），前端「自动化」页为单任务（`POST /queue`）与网格（`POST /grid-enqueue`）提供显式数据集选择并在未选或不可用时阻断提交，后端默认执行器在就绪与派发前双重校验 `datasetId` 有效且存在、透传核准账号 `expectedAccountId`，在缺训练/引擎/数据集/算力、断连、不可写、身份/余额/预算不明时严格 fail-closed 挂起；取消运行任务置 `cancelling` 等终态到达再派下一项，以 `settledRunIds` 确保迟到 CU（如 `8 CU`）仅计一次；派发前原子持久化 `dispatching` 与 `pendingDispatchKey`，受理确认后持久化 `activeDispatchKey`（旧落盘兼容回退 `${item.id}:r${item.relayCount}`），重启恢复、`tick` 与 `cancelItem` 遇在途项存在 `activeRunId` 但本地 `ctx.runs.getRun` 缺失时经 `runLookup.ts` 主动核验 `executor.getRun` / `executor.findRunByIdempotencyKey` / `ctx.runs.listRuns`（校验 `run.id === item.activeRunId`），只要执行器仍 `running`/非终态或查询返回 `null`/抛错/未知状态均严格保留 `activeRunId`、原状态与取消意图且绝不记终态或派发下一项，仅在确认终态（`completed`/`stopped`/`failed`/`cancelled`）后单次结算再调度；对重启后受理状态未知的暂停项执行取消时先核对 `findRunByIdempotencyKey`，仍未确认时保留 `pendingDispatchKey` 与 `paused` 状态阻断后续派发（同步禁止 `resume` 盲目解冻），直至外部确认终态或显式确认未受理；保留 12 组硬上限网格实验、3 次掉卡接力、5 分钟熔断、公网 `https://` 脱敏通知与零 `setInterval` 单 SSE「自动化」页面。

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
- [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md) — 星枢 Nova Studio 2.0 权威插件开发规范、SDK v1/v2（Phase 01–02）契约、插件测试边界、集合分组与 `hiddenInSidebar`、配置原子迁移与同键密级单调/双重遮罩/CAS 并发保护、通用 5 步生命周期安全错误边界、代理展示脱敏与全协议线性诊断隔离、增量 `"partial"` 有界跨块日志与成对指标采集、能力发现与零/多插件降级指南（含 P13 `nova.workflow-automation` 增量说明）
- [`AGENTS.md`](./AGENTS.md) — AI 编程助手协作红线与工程纪律
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 团队协作、测试门禁与密钥零泄露规范
