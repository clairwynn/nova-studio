# 星枢 · Nova Studio 2.0

**原生轻盈、动态热插拔插件化的云端 AI 算力、LoRA 炼丹与 ComfyUI 隧道桌面客户端。**

采用 **Tauri 2（极薄 Rust 原生桌面壳）+ Node 24 纯 TypeScript 插件微内核 + React 19 Apple 浅色极简设计语言（macOS HIG）** 全新从零构建，零第三方遗留包袱，天然适配 AI 辅助开发与多人团队长期演进。

---

## 核心特性

- **原生苹果极简桌面体验**：Apple 浅色极简优先（磨砂浅灰侧栏 + 纯白高留白画布 + 一键深暗黑切换）、无边框一体化标题栏、系统托盘最小化后台守护、原生文件/目录对话框、右侧 Inspector 渐进披露抽屉与 `Ctrl+K` Spotlight 全局命令面板；Phase 03 已在 `@nova/ui` 新增 4 个纯 SVG/交互组件（`MetricSparkline`、`VramBudgetBar`、`StepWizard`、`InfoTooltip`，零第三方图表库）、升级 `EmptyState`/`Modal`/`SchemaForm`（含 `savedValues` 密钥边界、任意 `secret: true` 字段 `type="password"` 掩码渲染与稳定输入包装容器，避免 `清除`/`撤销清除`/单位切换重挂载 `<input>` 或失焦）并落地统一浮层栈（`useOverlayLayer`、`hasLockedOverlay`，供宿主 `Modal`/`InspectorDrawer`/`SpotlightModal`/`QuitGuardModal` 共用，外部插件 `scripts/build-plugins.mjs:60` 保持 26 项公开导出不变，向后兼容旧插件），同步落地宿主 6 组侧栏（尊重 `hiddenInSidebar` 与 `< 900px` 窄窗折叠）、总控台双主线严格 `category === 'workload'` 6 态动态发现（零硬编码插件 ID、`/api/core/health` `runsActive` 全局活跃计数经 SSE 失效刷新与只读漫游）、各宿主页显式加载/错误重试态、插件中心分组筛选/依赖查看（非空缓存刷新失败亦显式展示 `加载失败`/`重试`、隐藏过期列表与依赖并保留 `?group=`，描述 `<= 18` 字与 409 保护）、设置页 `InfoTooltip`（单调脏版本、未配置密键退格清空仅取消草稿而不进入待清除、`['settings']` 缓存回写、防重复提交、不提交 `'__REDACTED__'` 与跳过密键数字校验）、`SpotlightModal` 与 `QuitGuardModal`（`onActiveChange` 联动拦截 `Ctrl+K`/搜索）及全宿主 Apple 文案精简。
- **完整运行时动态热插拔插件体系**：支持目录扫描、本地文件夹与 `.zip` 压缩包热安装、运行时启用/停用/热重载/卸载、`Disposable` 全自动资源回收与前后端崩溃隔离；微内核已落地向后兼容的 SDK v1/v2（Phase 01–02）契约、`contributes.group` 集合分组聚合与 `hiddenInSidebar` 导航过滤、激活前 `onMigrateSettings` 原子迁移（含同键写入 `is_secret = MAX(...)` 单调保密、无钩子密级原地升级、CAS 并发防丢失、`SETTINGS_MIGRATION_CONFLICT` 回滚、存量防清空、`GET`/`PUT` 双重遮罩、`'__REDACTED__'` 防覆写与 `_schemaVersion` 防降级）、通用 5 步生命周期安全错误边界（`lifecycleError.ts`，覆盖清单密键、DB 历史 `is_secret=1`、激活期 `getCore`/写密值、`SyntaxError`/非 `Error` 归类、全协议 URL 脱敏与 `240` 字符截断，零特判）、算力代理展示源头脱敏与传输解耦（`wslProxyBridge.ts` 支持 `WslProxyBridgeDeps` 可选探针注入），以及 `/api/core/capabilities`、`/api/core/diagnostics` 可选存储/自动化发现、缺席降级、全协议（`http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等）单遍线性脱敏、非 `Error` 异常零序列化与注册表逐回调隔离（6 个业务插件内部 UI 重构及 `storage-cloud`/`workflow-automation` 插件属 Phase 04+）。
- **可替换、可独立更新的训练器三层架构**：编排层 ↔ `TrainingEngine` 插件 ↔ JSON 配方清单完全解耦。内置 **通用无头 LoRA 引擎**（Anima / MOSS-Image / FLUX 预设 + Git 版本锁/上游检查 + 外部 JSON 配方热导入）与 **万能自定义脚本引擎**（零代码接入任意新框架）。
- **生产级云端可靠性与无感算力池（Phase 04 `nova.provider-colab`）**：Node 24 原生 `node:sqlite` 持久化运行态（客户端重启自动重附着云端 `train.pid` 与 15m 续期看门狗，支持单条事件成对采集并每轮单次批量提交 `lossHistory` 最近 200 点 / `samples` / `preflightOk` / `downloadProgress` 指标持久化，跨块日志支持增量 `"partial"` 标志、`262_144` 字符（留尾 `8_192`）有界缓冲、UTF-8 多字节与 UTF-16 代理对安全切分，在逻辑行完成或真实 EOF 解析并保持半行防空转/取消/停卡守卫）、12 MiB 分片传收 + SHA-256 校验、WSL 3 项原子热补丁、零丢数据自动停卡守卫、单一 SSE 事件总线（0 轮询风暴）；Phase 04 将 `nova.provider-colab` 升级为「无感算力池」：新增纯函数多账号智能路由 `accountRouter.ts`（`balanceCu === null`/`usageStale` 严格 fail-closed、`<= minBalanceCu`/并发上限/412（10m）与 503（2m）冷却窗回避、粘性 `preferredAccountId` 与精确 `switched` 语义）、`WslProxyBridge` 单飞锁（合并 `forceProbe: true` 并发防双启）与断线/代理换端口 10s 窗口有界退避自愈（`1s -> 2s -> 4s`，自动重读 Windows 注册表代理端口并保持 P02 脱敏零泄露）、`provisioner`/`ledger` 杜绝未传 `reuseSession` 同名覆盖漏计费（409 拦截同账号重名、异账号隔离）、严格按每会话账号状态文件核实端点归属（严禁单凭 `before/after` 差集认领或释放并发无关端点及多端点；当分配命令返回非明确拒绝错误如超时、`ETIMEDOUT`/`ECONNRESET`/网络断开/进程中断/网关错误或未知 stderr 时，即使首次远端列表查询成功但暂空且状态文件暂无新端点仍判受理未知 `unknown_outcome`，与远端查询失败或未核实归属一律立即挂起、停止重试并持久化待核清记录，保留账号、`idempotencyKey`、`sessionName`、`hardware` 与 `endpoint: knownEp ?? null`，刷新可核对延迟出现的实例而不误删不误停，未核清前同键重交与重启均拒开新卡/释放/重启/停卡；同时按实际下发 `runWslScript` 时点严格区分取消：提交前取消（含入口、前置校验、额度刷新、`ensurePatched`、`allocationGate`、`before` 列表查询及 `slotLock.acquireRead` 后下发前最后瞬间）不发出申请且不留待核锁，干净抛 `开卡已取消`；一旦已下发且未确认被拒（含取消、超时、首次列表暂空或 `runWslScript` 抛出异常）均统一对账并持久化待核记录（可及则补读状态文件端点，并发刷新与迟到端点原地合并且不复活已清记录），零释放、零停卡、零重试；明确拒绝如 HTTP `400`/`401`/`403`/`412`/`429`/`503`/配额不足/无可用 GPU/账号被拒且无新增端点时（即使伴随取消）不留待核锁、后续同键仍可重交）、G4 已连接后遇探针失败/超时/取消严禁主动释放、重启或停卡且仍持久记住已分配 G4 端点（同键/同名重交与重启未核清前均拒开新卡，独立存放 `pendingAllocations` 不污染就绪列表，兼容最小 mock 账本）、提供方 `ComputeProvider.release()` 对自动释放 G4 及延迟待核清 G4 实施硬保护（`G4_AUTO_RELEASE_PROTECTED` / `G4ReleaseProtectedError` 拒绝并发送告警事件、零调用 `stopSession`，同时保持非 G4 自动费用保护与显式人工停卡路由 `POST /stop` 正常可用）、HTTP 503 在 `autoRetry: true` 时可按策略排队重试而在 `autoRetry: false` 时严格单次申请不重试、跨账号同 `idempotencyKey` 重放严格按归属账号核对身份与活跃账号（绝不拼接异账号邮箱，未核准正确账号拒绝复用与新开卡，同账号正常复用不变）、开卡前身份/余额预检与无活跃隧道冲突时的单轮防环路自动切号接力、可中断孤儿核查（支持 `AbortSignal`），以及 `GET /pool-summary`、`POST /accounts/auto-select`（有活跃隧道默认 409 防断连）与 Apple 极简双层界面（主标题 `云端算力`、顶栏摘要胶囊、环境就绪后引导隐身与守卫 15 项 3 组折叠），100% 保持独立 `nova-studio` Keyring、双层看门狗、`wslTransport` Base64/stdin、`COLAB_CLI_ASSIGN_RETRIES=0`、`nova_proxy_guard` 与 `/api/control/*` 10 条既有路由兼容。
- **云端 ComfyUI 独立创作主线（Phase 10 `nova.workload-comfyui`）**：与炼丹线完全独立运行（停用全部其他插件时元信息、预设 CRUD、端口探测路由均 200 OK）；内置 3 套声明式环境预设（`standard-image` 标准图像版、`flux-anima` FLUX & Anima 生态版、`custom` 自定义节点清单，自定义预设严格 UTF-8 原子保存至 `comfy-presets.json`，严校公网 `https://` `repoUrl` 防 SSRF/注入与 `validateGitRef` 防参数注入）；本地只读扫描 `.json` 工作流与 `.safetensors` LoRA（软链/越界隔离，绝不隐式读取 `%APPDATA%` 或修改本机 `Comfy Desktop\installations.json`）；本地端口预检自动拒收 `8080` 并在占用时建议空闲端口（如 `8189`）；可选联动 `storage-cloud` 直下底模至 `/content/ComfyUI/models`（缺席优雅降级告警跳过）与订阅 `train.artifact.delivered` 缓存新炼成 LoRA；全路径**零主动停卡**（部署失败/重试/切换复用会话/远端热重启 `POST /restart-service`/重启重附着均零 `provider.release()`，仅用户显式 `POST /stop { stopSession: true }` 尝试释放云卡）；服务端引入前置任务/端口/会话归属校验、单调操作代次 `opEpoch`、每笔重启独立 `AbortController` 与 `stoppingSyncLock` 双向互斥：全部控制入口（`POST /stop`、`POST /restart-service`、`POST /confirm-drive`、`POST /sync-lora`、`POST /sync-assets` 及运行器直调）在触碰 `opEpoch`、看门狗、`activeCtrl`、`activeRestart`、隧道或云卡之前统一经 `comfyTargetGuard.ts` 严格校验请求体与控制目标——严格区分省略 `runId`（键未传或 `undefined`，保留原有合法缺省调用约定）与显式非法值（`""`、纯空白 `"   "`、`null`、数字/布尔/对象/数组等错误类型、首尾空白或含 `\0`/控制字符），非普通 JSON 对象请求体、显式非法 `runId` 或 `POST /stop` 非布尔 `stopSession` 一律零副作用立即返回 `400 { ok: false, stale: true, invalidTarget: true, error }`（绝不回退到运行中任务 B、绝不误触他人 Drive 授权或同步）；显式传入不存在或跨插件 `runId` 立即零改动返回 `404 { ok: false, stale: true, runId, error }`；若存在其他运行/部署/重启中活跃任务（含复用同卡或不同端口场景）或存在更新任务接管同一 `localPort` / 云端会话，旧任务请求一律零改动返回 `409 { ok: false, stale: true, runId, error }`（绝不递增 `opEpoch`、绝不中止当前任务部署/热重启、绝不误关当前任务隧道或释放其云卡）；已停止且无隧道归属及无待关隧道标记的当前任务重复 `stop(false)` 零 `closePortForward` 无害返回 `200`，仅当目标任务归属合法（当前活跃或无竞争最新失败/已停可恢复任务）时才推进操作，此时 `POST /stop` 立即递增 `opEpoch`、仅中止本任务在途重启/部署并清看门狗（绝不阻塞等待卡住的远端命令），在途重启/部署在 `exec`/关隧道/开隧道/探活/写状态与发 `comfyui.ready` 前逐点校验 `isStale()`，过期立即中止返回 `409 { ok: false, stale: true }`（若开隧道后变过期则仅在无其他任务占该端口时回滚关隧道防泄漏，且僵尸 `finally` 仅按 epoch 释放自身锁不误清后发恢复），`POST /start` 在端口冲突或抢卡锁竞争返回 `409` 前不递增 `opEpoch` 防误杀既有看门狗，停止进行中并发同任务 `/start`、`/restart-service`、`/stop` 一律返 `409` 可重试；`POST /stop` 逐一核对关隧道与释放真实结果绝不假报成功（`200` 成功态保持 `{ ok: true, stopSession, released }`；`stopSession: false` 关隧道抛错或算力缺失返 `502` `{ ok: false, stopSession: false, released: false, tunnelClosed: false, sessionPreserved: true, sessionName, error }` 并置 `failed` 保留会话零释放；`stopSession: true` 遇 `G4_AUTO_RELEASE_PROTECTED` 等保护拒绝返 `409`、其他释放异常返 `502`，置 `failed` 保留会话并如实回报 `tunnelClosed`；若释放成功但关隧道失败置 `session: null` 防重复扣费、持久化 `metrics.tunnelClosePending: true`（保留 `localPort`）并返 `502` `{ ok: false, stopSession: true, released: true, tunnelClosed: false, sessionPreserved: false, sessionName, error }`，后续对该任务再次调用 `POST /stop`（无论 `stopSession: false` 或 `true`）绝不重复调用 `provider.release()` 而真实重调 `provider.closePortForward(localPort)`——仍失败保持 `failed` 与 `tunnelClosePending: true` 返 `502 { ok: false, stopSession, released: false, tunnelClosed: false, sessionPreserved: false, error }`，成功后清除 `tunnelClosePending` 转 `stopped` 并返 3 键 `200 { ok: true, stopSession, released: false }`）；`POST /restart-service` 在命令/隧道/探活任意失败分支均立即撤销就绪态（`status: 'failed'`、`forwardUrl: undefined`、清看门狗、零释放），并支持对保留会话再次热重启恢复 `status: 'running'`、写回 `forwardUrl`、重装 15m 看门狗并发射 `comfyui.ready`；前端不发送空/`null` `runId`，遇 `400 invalidTarget`/`404`/`409` 不灭运行中任务绿灯，运行面板与停卡弹窗对 `busy || restarting` 严格互斥禁用并在 `tunnelClosePending` 态仅呈现「重试关闭隧道」与诚实提示（零误报云卡保留或重复释放）；支持并发 409 防重、同笔失败重试（含页面刷新后自持久化 `run.config` 恢复）严格保留原 `idempotencyKey` 与全新启动换键隔离、已知实例（`reuseSession` / `getOverview()` 匹配）零新增申请直接复用、`GET /meta` 透出算力待核与可重试摘要、`/system_stats` 探活 200 后发射 `comfyui.ready` 事件及免重启热同步 LoRA（`POST /sync-lora` 至 `/content/ComfyUI/models/loras/nova/` 按子目录防重名），配套 Apple 极简单屏居中启动页与运行专注态界面。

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
- [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md) — 星枢 Nova Studio 2.0 权威插件开发规范、SDK v1/v2（Phase 01–02）契约、Phase 03 `@nova/ui` 4 个新组件、`EmptyState`/`Modal`/`SchemaForm`（`savedValues`、`secret: true` 掩码与稳定输入包装）升级、统一浮层栈（`useOverlayLayer`/`hasLockedOverlay`）、`globalThis.__NOVA_HOST__.ui` 与 `scripts/build-plugins.mjs` 26 项插件公开导出、宿主 6 组侧栏/严格 `workload` 6 态双主线发现/`runsActive` 健康计数与显式加载错误重试/插件筛选（含非空缓存刷新失败保护）/设置单调脏版本（含未配置密键退格取消草稿）与缓存回写/`SpotlightModal` 与 `QuitGuardModal` 联动及 Apple 文案纪律、插件测试边界、配置原子迁移与安全错误边界、代理展示脱敏与线性诊断隔离、增量 `"partial"` 有界跨块日志与成对指标采集、能力发现与零/多插件降级指南
- [`AGENTS.md`](./AGENTS.md) — AI 编程助手协作红线与工程纪律
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 团队协作、测试门禁与密钥零泄露规范
