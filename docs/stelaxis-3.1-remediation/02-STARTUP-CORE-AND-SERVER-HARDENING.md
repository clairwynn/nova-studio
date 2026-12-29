# 02 · 冷启动、端口、诊断日志、微内核与 SSE 加固

本文档覆盖 `apps/desktop/src-tauri/src/`、`packages/core/`、`apps/server/` 与 `apps/web/src/lib/eventStream.tsx`。

## 1. 冷启动、原生轻量开屏与动态端口

### 1.1 现状问题

- `apps/desktop/src-tauri/src/main.rs:111-125,130-156` + `sidecar.rs:17`：必须等 `OwnedKernel::start()` 完全返回（最长 `STARTUP_WAIT = 260s`）后才创建并显示窗口；冷启动期间用户面对空白桌面，WebView 打开后又在 `apps/web/src/lib/launch.ts:21` 强制等待额外 `1100ms`（双重等待）。
- `apps/web/src/lib/launch.ts:11`：单次 `AbortSignal.timeout(12000)` 无重试循环。
- `apps/desktop/src-tauri/src/sidecar.rs:128-130,251-256`：`matches_own_health` 在 `300ms` 读超时时返回 `Ok(false)`，被 `line 252` 当作 `InvalidData("本机后端握手身份不符")` 直接中止启动。
- `apps/desktop/src-tauri/src/sidecar.rs:230-262`：启动失败时在监管线程 drop `OwnedKernel` 最长阻塞 `65s`，随后才弹错误对话框。
- `sidecar.rs:15,195`、`apps/web/src/lib/desktopBridge.ts:15`、`tauri.conf.json:27`：端口 `8675` 写死，被占即直接无法启动。
- `sidecar.rs:163`：探测 `127.0.0.1:7890`（`80ms`）并假定任意监听进程均为 HTTP 代理。
- `placement.rs:107-108`：关闭窗口时在主线程同步 `sync_data()`，且固定 PID `.tmp` 配合 `create_new(true)` 在 PID 复用时会被旧残留阻塞。
- `tray.rs:21`：托盘图标仅在启动和窗口 `ThemeChanged` 时更新，窗口隐藏到托盘期间系统深浅切换不同步。
- `apps/web/src/lib/desktopBridge.ts:96-103`：`onDesktopQuitRequested` 卸载时无条件调用 `cancelDesktopQuit()`，在 StrictMode / HMR 重挂载时可能误取消真实退出请求。

### 1.2 启动并行时序

```mermaid
sequenceDiagram
    participant T as Tauri 壳
    participant S as 原生开屏窗
    participant K as Node Sidecar
    participant W as 主窗口 WebView
    T->>S: 启动首帧立即居中显示（无边框、适配深浅色）
    T->>K: 并行拉起 Sidecar（优先 8675，占口自动绑 127.0.0.1:0）
    K-->>T: stdout 输出 STELAXIS_KERNEL_READY（含实际 port 与 launchId）
    T->>T: 探活重试（300ms 单次，失败/超时继续重试直至总期限）
    T->>W: 注入真实 apiBase（消除硬编码 8675）并加载前端
    W-->>T: 首屏挂载完成（无需再强等 1100ms）
    T->>S: 交叉淡出销毁（prefers-reduced-motion 跳过位移/描边）
    T->>W: 显示主窗口
```

### 1.3 详细改动要求

1. **动态空闲端口**：Sidecar 优先尝试 `8675`（保持既有书签与本地联调习惯），遇到 `EADDRINUSE` 自动改绑 `127.0.0.1:0`，将实际端口与 `launchId` 经 `STELAXIS_KERNEL_READY` 回传 Tauri，由 Tauri 通过 `initial_script` / invoke 透传给 `desktopBridge.getApiBase()`；同步放宽 CSP 中 `connect-src` / `img-src` / `script-src` 为当前实际 loopback 端口。
2. **探活区分超时与身份错配**：`matches_own_health` 返回三态 `Ok(Match) / Ok(Timeout) / Ok(Mismatch)`；仅 `Mismatch`（确有 HTTP 200 且 `product !== 'Stelaxis'` 或 `launchId` 不符）判定端口冲突或身份不符；`Timeout` / `WouldBlock` 一律退避重试至总期限。
3. **快速报错与异步回收**：失败路径先异步触发 `report_failure` 弹窗，再后台回收 Sidecar 子进程（不阻塞 UI 65s）。
4. **移除 `7890` 盲探测**：改为显式读取系统代理环境变量或用户设置项，不假定未知 `7890` 服务为代理。
5. **`placement.rs` 与 `tray.rs`**：窗口几何落盘移入后台线程，使用随机 UUID 临时文件并原子 `replace`；托盘图标响应系统外观变更通知；`onDesktopQuitRequested` 仅在确实由当前挂载发起且未被新实例接管时取消。
6. **`launch.ts` 重试**：若前端仍独立等待 `/api/core/health`，使用指数退避重试（`150ms → 300ms → 600ms → 1000ms`），提供明确阶段文字与手动重试按钮。

## 2. 日志与脱敏诊断包

- `apps/desktop/src-tauri/src/kernel_log.rs:33-34,84-93`：维持单文件 `10 MB` / 最多 `5` 份滚动，改为复用持久文件句柄（不再每行开/关文件）；停止将所有消息压成 `"后端启动失败"` / `"插件输出"`，改为写入**脱敏后的结构化行**（时间戳、级别、模块、截断错误摘要，剥离 Token/Cookie/URL 凭据/邮箱/个人用户名）。
- `apps/server/src/app.ts:86`：将 `Fastify({ logger: false })` 接入轻量分级日志器（`info / warn / error`，按 `10 MB / 5` 份滚动落盘）。
- `packages/core/src/diagnosticBundle.ts:34-73`：诊断包 `.zip` 保留脱敏后的最近 `500` 行服务端日志、`kernel.log` 尾行、各插件 `lastError` 与环境检测结果（导出前强制通过统一密钥/路径脱敏器）。

## 3. 微内核、SQLite 与服务端并发加固

### 3.1 消除事件循环阻塞与大内存缓冲

| 位置 | 现状问题 | 整改方案 |
| :--- | :--- | :--- |
| `packages/core/src/plugins/pluginCatalog.ts`、`pluginInstaller.ts:150-190`、`pluginRuntimePath.ts:17`、`pluginUpgradeFiles.ts` | 异步插件扫描/热装/启停/卸载路径直接调 `readdirSync`、`lstatSync`、`cpSync`、`rmSync`、`renameSync`、`inflateRawSync`（最高 `100 MiB`） | 迁入 `fs.promises` 流式操作；ZIP 解压与完整性校验放入 `worker_threads` 或流式解压 |
| `packages/core/src/plugins/pluginRuntimePath.ts:17`、`pluginLifecycle.ts:79` | 每次激活同步 `cpSync` 整目录；`?v=${Date.now()}-${seq}` 动态 `import()` 在 V8 内无限保留旧模块图；Windows 文件锁导致 `.runtime-*` 清理失败泄露 | 使用内容哈希目录复用（未变不复制）；启动时清扫孤儿 `.runtime-*`；热重载 20 轮后记录堆内存基准并限制缓存策略 |
| `apps/server/src/pluginRoutes.ts:12`、`pluginInstallRoutes.ts:36` | `bodyLimit: 512 * 1024 * 1024` 整包读入内存（`parseAs: 'buffer'`） | 改用 `@fastify/multipart` 或流式直写临时 `.part` 文件（实时校验大小上限与 SHA-256），普通 JSON 路由收紧 `bodyLimit` 至 `4 MiB` |
| `apps/server/src/systemRoutes.ts:88`、`diagnosticBundle.ts:34` | 请求处理器内同步 `AdmZip` 打包 | 改为流式 zip 或 `worker_threads` 异步生成 |
| `apps/server/src/app.ts:71`、`legacySnapshot.ts:64,92,109-111` | `app.listen()` 前同步复制旧 `nova.db` 与 `-wal` 至 `%TEMP%`；`finally` 中 `rmSync`/`rmdirSync` 在 Windows `EBUSY` 下覆盖原异常 | 延后至启动后后台异步一次性导入；`finally` 清理包裹 `try/catch` 并记入告警日志 |

### 3.2 SQLite 索引、批处理与 Legacy 导入修复

- **补齐索引**（`packages/core/src/db/schema.ts:54-56`）：
  - `CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC);`
  - `CREATE INDEX IF NOT EXISTS idx_runs_kind_plugin_started ON runs(kind, plugin_id, started_at DESC);`
- **搜索优化**（`apps/server/src/spotlightRunRoute.ts:17-22`）：避免无索引 `instr(lower(...))` 全表扫；限制最近 `2000` 条并按 `id`/`title` 前缀或轻量 FTS5 索引查询。
- **日志批量写入与消除重复查询**（`packages/core/src/runs/runOrchestrator.ts:111,152,165-205`）：
  - `appendLog` 改内存缓冲（每 `100ms` 或满 `50` 行）单事务批量 `INSERT`；
  - `updateRun` 合并重复的 `SELECT * FROM runs WHERE id = ?` 为 1 次。
- **Legacy `nova.db` 导入修复**（`legacyRows.ts:75-87`、`legacyRunHistory.ts:54`）：
  - 将逐 run 查 `run_events` 的 N+1 改为单条 `JOIN` 或按批 `IN (...)` 查询；
  - 单条孤儿事件跳过并计数，不回滚整库导入；
  - 在 `stelaxis.db` 记录 `legacy_import_status`（`done / failed_version / skipped`），避免每次启动无休止重试拷库。

### 3.3 控制路由、插件生命周期与杂项 Bug

| 文件与行号 | 缺陷 | 修复要求 |
| :--- | :--- | :--- |
| `packages/core/src/runs/activeRunQueries.ts:99` | `reconcileActiveRunsInDb` 调用 `listActiveRunsForPluginInDb` 未传 `references` | 透传 `references`，避免插件重启用时漏掉跨 `provider_id`/`engine_id` 的活跃任务 |
| `apps/server/src/controlApi.ts:62-75,216-217` | `dispatchProviderRoute` 忽略 `matched.signal`、跳过 `writesLegacyRun`、传空 `headers: {}`、忽略 `routeRes.handled \|\| reply.sent` | 透传 `AbortSignal` 与必要非敏感头，统一写保护与防双重响应守卫 |
| `apps/server/src/pluginRoutes.ts:15,23,42,53` | 退役插件路由返回 HTTP `200` + `{ ok: false, code: 'PLUGIN_LIFECYCLE_CHANGED' }`；吞掉异常细节 | 统一返回 HTTP `409`；服务端记录脱敏异常栈，返回结构化 `{ ok: false, code, message }` |
| `packages/core/src/plugins/pluginCatalog.ts:138-140` | 单个已移除但活跃的插件抛出 `PluginInUseError`，中止其余插件发现 | 隔离单个异常并标为 `error`，继续加载其他插件 |
| `apps/server/src/runRoutes.ts:62` | `GET /api/core/runs/:runId/logs` 对不存在 `runId` 返回 `[]`（而 legacy 路由返回 `404`） | 统一返回 `404` |
| `apps/server/src/coreDashboard.ts:4` | `DASHBOARD_READ_TIMEOUT_MS = 800` 过短，易丢值为 `null` | 提至 `3000ms` 且与上次成功快照合并（标注 `stale`） |
| `packages/core/src/plugins/scopedContext.ts:196-212` | `registerInterval` 无 `intervalMs` 合法性校验、无防重入锁、无超时 | 强制 `intervalMs >= 250`（或显式豁免），加 `inFlight` 防重入跳过 |
| `apps/web/src/pages/ReleaseCheck.tsx:12-13` | `file.arrayBuffer()` 把最高 `320 MiB` 安装包全读入内存计算哈希 | 改为 `file.stream().getReader()` 流式 SHA-256 |
| `apps/web/src/pages/LocalPanel.tsx:21-22,68` | `<details open>` 绑定响应式 `env` 覆盖用户手工折叠；绕过 `apiFetch` 丢服务端错误信息 | `<details>` 仅用默认初始值；统一走 `apiFetch` |
| `apps/web/src/components/RouteMemory.tsx:24,31-39` | `plugins` 变动触发重复写 `localStorage`；`useBlocker` 忽略 `query`/`hash` 变化 | 仅依赖路由路径/键写存储；拦截条件纳入 `search`/`hash` |
| `apps/web/src/App.tsx:68` | `structuredClone` 未捕获不可克隆载荷 | 加 `try/catch` 回退并给出客观错误提示 |

## 4. SSE 通道节流、退避与缓存一致性

1. **服务端**（`apps/server/src/eventStream.ts:33,46`）：
   - 对每个事件只做 **1 次 `JSON.stringify(event)`**，向全部客户端复用字节缓冲（不再 per-client 重复序列化）；
   - 高频 `run.log` 与 `storage.download.progress` 在服务端按 `50–100ms` 窗口合帧推送；慢客户端接近 `1 MiB` 背压上限时先合并进度帧而非直接踢断。
2. **客户端**（`apps/web/src/lib/eventStream.tsx:94,102-118,144`）：
   - `EventStreamCtx` 值用 `useMemo` 包裹；
   - **修复 `plugin.changed` 丢字段 Bug**（`line 94`）：禁止 `setQueryData(['plugins'], { plugins: parsed.plugins })` 覆盖掉 `groups`、`navigation`、`compatibility`；改为保留既有字段合并更新再触发防抖刷新；
   - `run.log` 使用 `requestAnimationFrame` 批处理 + `Set<number>` `O(1)` 按 `seq` 去重（不再每条日志线性 `.some()` 克隆 600 元素数组）；
   - `run.updated` / `workflow.queue.updated` / `compute.changed` / `storage.cache.changed` 按 `200ms` 防抖合并 `invalidateQueries`；
   - 重连采用指数退避 + 随机抖动（`1s → 2s → 4s → 8s → 15s` 上限，取代固定 `2500ms`）。
