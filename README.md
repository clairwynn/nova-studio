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
- **多源云端模型直下、持久化缓存复用与产物多目标归档（Phase 11–12 · `nova.storage-cloud`）**：内置独立存储插件，支持 HuggingFace / HF-Mirror、ModelScope、Civitai 与通用直链源站校验、防 SSRF/命令注入、凭据隔离（`/tmp/.nova_dl_secrets_*` `0600` + `trap` 即毁 + 取消/抛错/拒启动全路径 `ignoreCancel: true` 清理与结果校验不谎报）、整批规范化目标冲突拦截与同源去重（TS 与 Python 双层兜底，同名不同来源/校验值与父子嵌套整批拒发保旧、同源同目标去重为单次下载）、探测/下载 URL 分离（整仓缺库 fail-closed 拒用元数据替代）、全路径独立拒空（拦截 `Content-Length: 0`、无长度 0 字节、单文件 0 字节、含任意 0B 权重/分片的模型仓及纯文档/配置仓）、`Content-Length` 截断拦截、文件/目录类型冲突严禁删旧覆写、全批先暂存校验再统一发布与多任务备份回滚保旧、显式 `sessionId` 精确路由防回落、签名 302 重定向跨域剥离 `Authorization` 与签名参数脱敏、`__NOVA_DL__` 实时 SSE 进度与收藏模型库原子持久化。Phase 12 已完整启用云端持久化卷缓存索引与多目标训练产物原子归档：按规范化 `sourceType|repoOrUrl|revision|filename` 计算确定性 64 位 SHA-256 `cacheKey`，校验 `<cacheRoot>/models/<cacheKey>/.complete.json`、非软链路径边界、文件字节大小与流式 SHA-256（损坏标记/缺分片/0B 权重/坏 `index.json` 严格隔离拒命中并自动回退 P11 直下），命中时零网络流量秒级复用并点亮 `缓存命中` 绿色徽章、更新 `lastHitAt`；默认全安全关闭（`remoteCacheEnabled=false`、`remoteCacheWriteBack=false`），绝不自动挂载 Google Drive，仅显式开启写回时才原子暂存校验后落盘缓存并保旧不覆写；支持 `GET /cache`、`DELETE /cache/:key`（64 位小写 hex 强校验防穿越并推 `storage.cache.changed` 单 SSE 事件）及前端「云端缓存」标签页展示总占用、最近命中与逐项确认清理；`POST /archive` 与 `archiveArtifacts` 支持本机目录、模拟/已挂载云盘目录及用户显式配置的 ComfyUI LoRA 目录（`nova/<jobName>/`，绝不触碰 `Comfy Desktop\installations.json`）三目标按任务隔离原子归档，空 `runId`/空目录/纯文档/0B 权重拒发；目标已存在时写前严格 UTF-8 校验 `.archive-manifest.json` 归属（`version`/`runId`/`jobName`/`safeJobName`/`target`）、清单文件集合与全量磁盘文件（防软链/缺失/篡改/清单外多余项），任意归属冲突、清单缺失损坏或内容不一致一律写前保旧（`conflict_preserved` / `409`）且不污染其余空目标；多目标中途失败（如云盘未挂载 `unconfigured`）清暂存并支持故障恢复后经完整清单与磁盘校验幂等补齐。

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
- [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md) — 星枢 Nova Studio 2.0 权威插件开发规范、SDK v1/v2（Phase 01–02）契约、`nova.storage-cloud`（Phase 11–12）多源云端直下、持久化缓存复用与多目标归档插件说明、插件测试边界、集合分组与 `hiddenInSidebar`、配置原子迁移与同键密级单调/双重遮罩/CAS 并发保护、通用 5 步生命周期安全错误边界、代理展示脱敏与全协议线性诊断隔离、增量 `"partial"` 有界跨块日志与成对指标采集、能力发现与零/多插件降级指南
- [`AGENTS.md`](./AGENTS.md) — AI 编程助手协作红线与工程纪律
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 团队协作、测试门禁与密钥零泄露规范
