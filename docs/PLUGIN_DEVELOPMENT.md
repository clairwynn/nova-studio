# 星枢 Nova Studio 2.0 插件开发规范与实战指南

本文档是 **星枢 Nova Studio 2.0**（`apiVersion: "1" | "2"`，缺省 `"1"` 向后兼容）官方与第三方插件开发的权威工程规范。无论是内置插件还是独立仓库开发的外部热插拔插件（本地文件夹导入 / `.zip` 压缩包热装），均须遵循本文档约定的清单格式、能力契约、安全红线与零依赖耦合原则。

> **SDK v2 与阶段边界**：Phase 01–02 已落地 `@nova/plugin-sdk` v2 契约（`ModelProfileSchema`、`StorageCloudProvider`、`WorkflowAutomationPort`、`TrainingEngine` v2 可选扩展、`NovaEvent` v2、`RunStatus` 扩展、`LossHistoryPoint` / `MAX_LOSS_HISTORY_POINTS`、`PluginGroupSummary` / `SidebarNavItem` 与 `onMigrateSettings` 钩子）及微内核集合分组聚合、配置原子迁移（含同键密级单调 `MAX`、无钩子密级原地升级、CAS 并发防丢失、双重遮罩兜底与迁移异常安全摘要）、通用 5 步生命周期安全错误边界（`lifecycleError.ts`，零特判）、代理展示源头脱敏与传输解耦（`wslProxyBridge.ts`）、发现/诊断增量 API（含全协议 `http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等单遍线性脱敏、非 `Error` 异常零序列化、先全量脱敏后截断与注册表逐回调隔离）及 200 点成对指标持久化与增量 `"partial"` 有界跨块日志消费；**Phase 11–12 已完整落地官方插件 `nova.storage-cloud`（多源云端直下、镜像加速、持久化卷缓存复用、显式写回与清理、多目标训练产物原子归档，详见 §3.5）**；`workflow-automation` 与 Apple 设计系统 v2 仍属后续阶段。8 插件集合化与 20 阶段完整规划见 [`docs/roadmap/README.md`](./roadmap/README.md)。

---

## 1. 架构模型与工程红线

Nova Studio 2.0 采用 **微内核 + 动态热插拔插件（Microkernel + Hot-Pluggable Plugins）** 架构：

- **微内核（`packages/core` + `apps/server` + `apps/web`）** 负责：插件发现/安装/启停/热重载、SQLite 配置与任务状态持久化、全局单条 SSE 事件总线（`/api/core/events`）、能力注册中心（`CoreCapabilityRegistry`）、动态 HTTP 路由分发与 React 宿主渲染。
- **插件（`plugins/*` 或用户目录 `data/user-plugins/*`）** 仅通过 `@nova/plugin-sdk`（后端类型与契约）和 `@nova/ui` / `globalThis.__NOVA_HOST__`（前端宿主共享模块）与内核交互。

### 强制工程红线
1. **绝对插件隔离（含测试边界）**：严禁跨插件直接 `import` 内部源码，也严禁在 `plugins/*` 的源码（`src/`）或测试（`tests/`）中导入 `packages/core`（含 `packages/core/src`）或 `@nova/core`（含副作用 `import`、动态 `import()` 与 `require()`）。跨插件能力一律通过 `ctx.registry`、`ctx.events` 与 `ctx.runs` 交互；插件内单测仅使用 `@nova/plugin-sdk` 夹具（如 `plugins/trainer-studio/tests/p02-monitor-loss-history.test.ts`），涉及真实 SQLite / `@nova/core` 的跨核集成测试必须放在宿主 `apps/server/tests/`（如 `apps/server/tests/p02-monitor-boundary-integration.test.ts`）。
2. **零硬编码耦合与缺席降级**：插件不得假设另一个插件（如 `nova.provider-colab`、`nova.dataset-studio` 或存储/自动化插件）必定存在或启用。必须通过 `ctx.registry.get*()`（缺席返回 `null`）与 `list*()`（缺席返回 `[]`）动态发现能力，在缺失依赖时显式降级或给出清晰的 UI 引导，绝不抛未捕获异常。
3. **单条 SSE 原则**：前端严禁使用 `setInterval` 轮询 `/api/core/*` 或 `/api/plugins/*`。状态变更由服务端调用 `ctx.events.emit(...)` 推送至 `/api/core/events`，前端通过 `host.subscribe(...)` 响应。
4. **强类型零 `any`**：所有 HTTP 载荷、外部输入与持久化 JSON 均须使用 Zod 或显式校验函数做运行时校验。
5. **信任与权限声明模型**：`nova.plugin.json` 中的 `permissions` 字段当前属于**面向用户的声明式权限披露**（展示在插件中心卡片中），服务端插件运行于宿主 Node 进程内（具备本机文件系统/子进程能力），**并非操作系统级沙箱**。外部插件须自行严格防范路径穿越、Shell 注入与密钥泄露。

---

## 2. 目录结构与 `nova.plugin.json` 清单规范

### 2.1 标准目录结构
```text
my-awesome-plugin/
├── nova.plugin.json        # 必需：插件清单（安装/扫描/热重载的唯一真相源）
├── dist/
│   ├── server.mjs          # 可选：服务端 ESM 入口（Node 24 运行时动态 import）
│   └── client.mjs          # 可选：前端 ESM 入口（浏览器动态 import，外置宿主依赖）
├── scripts/                # 可选：随插件分发的辅助脚本（如 Python / Bash）
├── src/                    # 源码目录（打包进 .zip 分发时可省略）
└── tests/                  # Vitest 单元测试
```

### 2.2 `nova.plugin.json` 全字段规范（Zod 强校验）

| 字段 | 类型 | 必填 | 说明与校验约束 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 正则 `/^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/`。<br>**禁止使用保留 ID**：`core`、`system`、`plugins`、`runs`、`events`、`health`、`capabilities`。<br>**外部热装插件禁止使用 `nova.*` 官方保留前缀**，推荐反向域名如 `acme.provider-runpod`、`community.my-tool`。 |
| `name` | `string` | 是 | 显示名称（1~80 字符）。 |
| `version` | `string` | 是 | SemVer 版本号（如 `"1.0.0"`）。 |
| `apiVersion` | `"1" \| "2"` | 否 | 宿主插件协议版本，省略时默认 `"1"`；未知版本（如 `"3"`）将被 Zod 拒绝。<br>**向后兼容规则**：现有 `"1"` 插件零修改、零警告运行；SDK v2 新能力均通过可选字段/可选方法与独立注册槽位增量暴露，无需强制升级已有插件。 |
| `category` | 枚举 | 是 | 决定启动激活优先级与插件中心分类：<br>1. `compute-provider`（优先级 10）<br>2. `storage`（优先级 15，SDK v2 新增）<br>3. `dataset`（优先级 20）<br>4. `training-engine`（优先级 30）<br>5. `workload`（优先级 40）<br>6. `automation`（优先级 45，SDK v2 新增）<br>7. `utility`（优先级 50） |
| `description` | `string` | 否 | 插件简介（≤ 400 字符），展示于插件中心与总控台卡片。 |
| `author` | `string` | 否 | 作者或组织名称（≤ 80 字符）。 |
| `settingsSchemaVersion` | `number` | 否 | 正整数（`int().positive()`），声明 `contributes.settings` 的配置结构版本（Phase 02 已落地激活前 `onMigrateSettings` 原子迁移与 `_schemaVersion` 防降级保护，详见 §3.4）。 |
| `entry.server` | `string` | 否 | 服务端入口相对路径（如 `"./dist/server.mjs"`）。禁止绝对路径、`..` 与空字节；安装与扫描时强制校验文件真实存在于插件目录内。 |
| `entry.client` | `string` | 否 | 前端入口相对路径（如 `"./dist/client.mjs"`）。若声明了 `navItems` 或 `topbarWidget: true`，则**必须**提供 `entry.client`。 |
| `contributes.group` | 枚举 | 否 | 集合化分组标识（Phase 02 已落地分组聚合 API）：`'compute' \| 'storage' \| 'training' \| 'comfyui' \| 'automation' \| 'system'`。老 v1 清单未声明时按 `category` 兼容映射（未声明分组的 `workload` 归入 `'system'`），详见 §3.4。 |
| `contributes.navItems` | `PluginNavItem[]` | 否 | 侧边栏与总控台快捷入口：<br>- `id`：插件内唯一，禁止重复。<br>- `label`：导航标题。<br>- `path`：**必须**等于 `/p/<id>` 或以 `/p/<id>/` 开头，禁止重复。<br>- `icon`：见下方 **59 个受支持 Lucide 图标表**。<br>- `order`：整数排序值（默认 `50`，越小越靠前）。<br>- `section`：侧边栏分组，可选 `'workspace'`（工作台）、`'compute'`（云端算力）、`'assets'`（数据与资产）、`'system'`（系统）。<br>- `hiddenInSidebar`：可选布尔值（Phase 02 已在 `GET /api/core/plugins` 的 `navigation` 与宿主 `AppShell` 过滤隐藏，仍保留插件详情与路由挂载；侧边栏 6 组视觉收拢属 Phase 03）。 |
| `contributes.topbarWidget` | `boolean` | 否 | 是否在 40px 顶部标题栏渲染状态挂件（需前端默认导出 `TopbarWidget`）。 |
| `contributes.settings` | `SettingsField[]` | 否 | 声明式设置表单 Schema，由「系统设置」页自动渲染，存储于本机 SQLite 独立作用域 `scope = <pluginId>`。<br>支持 `type`：`'text' \| 'textarea' \| 'password' \| 'number' \| 'boolean' \| 'select' \| 'path' \| 'folder'`。<br>`key` 不可重复；标记 `secret: true` 或 `type: 'password'` 的字段会在 `GET /api/core/settings` 与 `PUT /api/core/settings/:scope` 回包按“清单声明 + 存储 `is_secret = 1`”双重兜底脱敏为 `'__REDACTED__'`。`settingsStore.ts` / `database.ts` 单源写入执行 `is_secret = MAX(settings.is_secret, excluded.is_secret)`，同键更新（`ctx.settings.set`、`db.setSetting`、HTTP `PUT` 或跨重启改值）绝不降低既有密级，写入 `'__REDACTED__'` 绝不覆写原密值，内部 `ctx.settings.get/getAll` 始终取真值。 |
| `permissions` | 枚举数组 | 否 | 声明式权限列表：`'process.exec' \| 'wsl' \| 'network.local' \| 'network.remote' \| 'fs.datasets' \| 'fs.output' \| 'fs.external'`。 |

---

## 3. 服务端插件开发规范

### 3.1 入口导出与生命周期
服务端入口必须默认导出 `defineServerPlugin({ activate, deactivate?, onMigrateSettings? })`：

```ts
import { defineServerPlugin, type PluginContext } from '@nova/plugin-sdk';

export default defineServerPlugin({
  async activate(ctx: PluginContext) {
    // 1. 读取配置（若未保存则回退默认值）
    const endpoint = ctx.settings.get<string>('apiEndpoint', 'https://api.example.com');

    // 2. 注册 HTTP 路由（完整路径：/api/plugins/<pluginId>/hello）
    ctx.registerRoute({
      method: 'GET',
      path: '/hello',
      handler: async (req) => ({
        status: 200,
        body: { ok: true, endpoint, query: req.query },
      }),
    });

    // 3. 注册系统自检钩子（自动接入「系统设置 → 一键环境自检」）
    ctx.registerDiagnostic(() => [
      {
        id: 'connectivity',
        label: '自定义服务配置',
        ok: Boolean(endpoint),
        severity: endpoint ? 'ok' : 'warning',
        detail: endpoint || '尚未配置 API 地址',
      },
    ]);

    // 4. 如需清理自定义后台句柄（子进程、文件锁等），推入 ctx.subscriptions
    ctx.subscriptions.push({
      dispose: () => {
        ctx.logger.info('插件已优雅回收资源');
      },
    });
  },
});
```

> [!IMPORTANT]
> **超时与自动追踪规则**：
> - `activate(ctx)` 设有 **15 秒**激活超时，`deactivate()` 设有 **5 秒**超时。禁止在 `activate()` 中执行阻塞网络下载或耗时探测，耗时的初始化应延迟到首次请求或异步后台任务。
> - 以下注册 API 均由微内核**自动追踪**并在停用/热重载/激活失败时逆序自动 `dispose()`，**无需**再手动 `ctx.subscriptions.push(...)`：
>   - `ctx.registerRoute(...)`
>   - `ctx.registerInterval(...)`
>   - `ctx.registerDiagnostic(...)`
>   - `ctx.events.on(...)`
>   - `ctx.registry.registerComputeProvider(...)` / `registerTrainingEngine(...)` / `registerDatasetProvider(...)` / `registerStorageProvider(...)` / `registerWorkflowPort(...)`
>   - `ctx.runs.acquireGlobalGrabLock(...)` / `registerReattachHandler(...)`

### 3.2 HTTP 路由契约与注意事项
- 插件路由统一挂载于 `/api/plugins/<pluginId><route.path>`。
- **支持方法**：`'GET' | 'POST' | 'PUT' | 'DELETE'`（不支持 `PATCH`）。
- **路径匹配规则**：按注册顺序**先匹配先胜出**、严格按段数匹配（支持 `:param` 参数，不支持 `*` 通配）。因此静态路由（如 `/list`）必须注册在动态参数路由（如 `/:name`）之前！
- **请求体 Content-Type**：宿主自动解析 `application/json`（对象）、`application/octet-stream`（`Buffer`）与 `application/zip`（`Buffer`，单次上限 512 MiB）；其他 `Content-Type` 将返回 `HTTP 415`。
- **请求取消传播**：`req.signal` 在客户端断开连接时自动触发 `abort`，长耗时操作应透传 `req.signal`。
- **配置读取优先级**：`ctx.settings.get(key, fallback)` 在数据库中无值时，优先使用传入的 `fallback`（当 `fallback !== undefined`），其次回退到 `nova.plugin.json` 中 `contributes.settings` 声明的 `defaultValue`。

### 3.3 扩展能力注册与任务状态规范

1. **算力提供器（`ctx.registry.registerComputeProvider(provider)`）**
   - 必须保证 `provider.id` 全局唯一（通常等于 `ctx.pluginId`），同 ID 冲突会被注册中心拒绝。
   - 实现核心接口：`getOverview`、`acquire`、`release`、`extend`、`exec`、`uploadFile`、`downloadFile`、`openPortForward`、`closePortForward`。
   - **可选能力方法**：`checkHealth?`（自动接入 `/api/core/diagnostics`）、`packAndUploadDir?`、`downloadAndExtractDir?`、`mountStorage?`、`switchAccount?`。工作负载插件会依据这些方法是否定义自动门控 UI 开关与上传能力。
   - **多算力事件规范**：触发算力状态刷新事件时务必携带自身 ID：`ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId })`。
   - **退出防烧卡自动接管**：只要正确实现 `getOverview({ bypassCache: true })` 与 `release(session)`，桌面端退出防烧卡守卫（`QuitGuardModal`）与 `/api/control/*` 控制面即可自动接管你的算力插件，**零需改动主程序**。

2. **训练器引擎（`ctx.registry.registerTrainingEngine(engine)`）**
   - **v1 核心接口**：实现 `getVersionInfo`、`listRecipes`、`importRecipe`、`deleteRecipe`、`buildInstallScript`、`buildJobFiles`、`buildLaunchScript`、`parseLogLine`，可选 `checkUpstreamUpdate`、`setPinnedRef`、`resolveCheckpointRemoteDir`。
   - **v2 可选扩展（`TrainingEngineV2Extensions`）**：`TrainingEngine` 继承 `TrainingEngineV2Extensions`，全部 8 个方法均为可选（`?`），v1 引擎零修改兼容：
     - 模型画像管理：`listModelProfiles?`、`importModelProfile?`、`deleteModelProfile?`
     - 显存估算：`estimateVramGb?(profile, config)`
     - 云端训练控制脚本：`buildSmokeTestScript?`、`buildGracefulStopScript?`（先保存当前步 checkpoint 再退出）、`buildOnDemandSampleScript?`
     - 结构化遥测解析：`parseTelemetryLine?(line): TrainTelemetryEvent | null`（支持 `step`、`totalSteps`、`loss`、`lr`、`vramUsedGb`、`speedText`、`checkpointPath`、`samplePath`、`oomDetected`）。
     - 配套导出类型：`PreflightReport`（含 `PreflightCheckItem`，检查项 `id` 为 `'disk' | 'token' | 'dataset' | 'vram' | 'smoke' | 'assets'`）、`SampleImageEvent`、`TrainTelemetryEvent`。
   - 严禁在 `buildJobFiles` 输出的文件中包含本机绝对路径或明文密钥；密钥（如 `HF_TOKEN`）应由工作负载插件通过 `0600` 临时 `secrets.env` 注入，并在启动脚本 `source` 后立即 `rm -f` 销毁。

3. **数据集提供器（`ctx.registry.registerDatasetProvider(provider)`）**
   - 注册中心支持**多槽位并存**，多个数据集插件互不覆盖、各自独立启停。
   - 任何涉及文件名的路由均须校验单段文件名与 `fs.realpathSync` 目录边界，禁止穿越或暴露非媒体文件。

4. **云端存储与模型源提供器（`ctx.registry.registerStorageProvider(provider)`，SDK v2）**
   - 注册中心支持多槽位并存，同 `provider.id` 冲突会被拒绝；插件停用/热重载时自动回收，返回句柄的 `dispose()` 具备一次性幂等保障（重复调用安全无副作用，且同对象实例「释放后重新注册」时再次调用旧句柄的 `dispose()` 不会误删新注册）。
   - 实现 `StorageCloudProvider` 核心接口：
     - `ensureAssetsOnSession(req: EnsureAssetsRequest): Promise<EnsureAssetsResult>`：在目标云端会话确保底模/资产就绪（支持镜像/远端缓存复用、`signal` 取消传播与 `onProgress?: (p: CloudDownloadProgress) => void` 进度回调，阶段覆盖 `checking_cache` → `downloading` → `verifying` → `linking` → `done` / `failed`）。
     - `listCachedModels()`、`evictCacheEntry(key)`：查询与清理缓存模型条目（`CachedModelEntry`）。
     - `archiveArtifacts(req: ArchiveArtifactRequest): Promise<ArchiveArtifactResult>`：将训练产物归档至本地输出目录、ComfyUI LoRA 目录或云盘子目录。
     - `checkSourceAccess(opts: SourceAccessCheckOptions): Promise<SourceAccessCheckResult>`：校验远端模型源与凭据可达性。

5. **自动化与工作流端口（`ctx.registry.registerWorkflowPort(port)`，SDK v2）**
   - 注册中心支持多槽位并存，同 `port.id` 冲突会被拒绝；插件停用/热重载时自动回收，返回句柄的 `dispose()` 具备一次性幂等保障（重复调用安全无副作用，且同对象实例「释放后重新注册」时再次调用旧句柄的 `dispose()` 不会误删新注册）。
   - 实现 `WorkflowAutomationPort` 核心接口：
     - `enqueue(req: AutomationJobEnqueueRequest): Promise<AutomationJobEnqueueResult>`：支持 `kind: 'train_single' | 'train_resume' | 'train_grid_sweep'` 及定时、断线接力、低余额切号、完成通知等选项。
     - `listQueue(): Promise<AutomationQueueItem[]>`：返回排队任务列表（状态 `'queued' | 'running' | 'paused' | 'completed' | 'failed'`）。

6. **长生命周期任务、`RunStatus` 与热重载保护（`ctx.runs`）**
   - **`RunStatus`（14 态）与辅助函数**：`@nova/plugin-sdk` 导出 `ACTIVE_RUN_STATUSES`、`TERMINAL_RUN_STATUSES`、`isActiveRunStatus(status)` 与 `isTerminalRunStatus(status)`：
     - **活跃态（10 态）**：`'preflight'`、`'downloading'`（SDK v2 新增）、`'grabbing'`、`'mounting'`、`'awaiting_auth'`、`'uploading'`、`'installing'`、`'running'`、`'finishing'`、`'cancelling'`。
     - **终态（3 态）**：`'completed'`、`'stopped'`、`'failed'`；另有初始态 `'idle'`（既非活跃也非终态）。
   - 启动云端任务前，需通过 `ctx.runs.acquireGlobalGrabLock(runId)` 获取全局抢卡锁，防止多工作负载并发抢卡冲突。
   - **热重载不误杀原则**：当插件被热重载或停用时，在 `ctx.subscriptions` 的 `dispose()` 中应设置 `pluginDisposing = true` 再 `abort()` 轮询循环，**切勿**把仍在云端运行的任务标记为 `failed` 或释放云卡。
   - 注册幂等的 `ctx.runs.registerReattachHandler(ctx.pluginId, async (run) => ...)`：服务重启或插件热重载完成后，微内核会自动回调该函数无缝恢复监控与 15m 续期看门狗。
   - 当插件拥有任意活跃态任务（含 `preflight` / `downloading`），或正被其他插件的活跃任务依赖时，微内核会以 `HTTP 409 (PLUGIN_IN_USE)` 拦截停用或卸载，并在 `RunOrchestrator` 中防止已达终态的任务被并发更新倒退回活跃态。
   - **全库活跃计数与串行退出守卫语义**：微内核 `RunOrchestrator.countActiveRuns()` 基于 `ACTIVE_RUN_STATUSES` 执行全库 SQL 计数（命中 `idx_runs_status` 索引，不受历史分页或条数上限截断），由 `GET /api/core/health` 通过 `runsActive` 暴露。桌面端退出守卫（`QuitGuardModal` 与统一控制器 `createQuitGuardController`）按严格串行顺序**先完成 `/api/core/compute/sessions?fresh=1`，再读取本地 `/api/core/health`**，使慢会话等待期间新增的活跃任务（含 `preflight` / `downloading`）能被随后的本地健康查询捕获；同时须知**该快照仅代表读取时刻状态，不宣称跨进程绝对原子**。仅当两项查询均成功且无计费云会话、无算力查询错误且 `runsActive === 0` 时才静默退出；存在任意活跃任务、查询失败或返回未知/异常时一律阻止静默退出并弹出确认。
   - **退出守卫统一控制器失效代次与确认权锁**：全部会话有效性与确认生命周期收敛于单一控制器 `createQuitGuardController`（弹窗不复制第二套控制器），通过单调递增代次（`requestSeq` / `lifeEpoch` / `mountSeq` / `promptEpochSeq`）与确认权互斥锁（`confirming` / `confirmed`，经 `isConfirming()` / `isConfirmed()` 及 `onConfirmStart` / `onConfirmEnd` 回调暴露）协同管控——启动新一轮核查（`checkBeforeQuit`，在 `onCheckStart` 之前）、取消退出（`cancelQuit`）、关闭弹窗、作废待决核查（`cancelPendingCheck`）、挂载/卸载（`mount()` / `unmount()`，支持幂等卸载与重新挂载恢复）以及进入确认态（静默自动确认或显式 `confirmExplicitQuit`）均立即令在途旧请求失效（等待 `sessions` 阶段失效后不再补发 `/api/core/health`）并同步清空旧会话快照与有效代次（`validPromptEpoch`）；旧请求收尾仅清理自身请求 ID 而绝不解除新请求的单飞保护；静默退出与显式退出共享确认权锁防止重复确认，`confirmQuit()` 失败抛错后立即复位 `confirming = false`（保持 `confirmed = false`）并触发 `onConfirmEnd(false)`，若未取消/未卸载则仅提交空会话错误态（`billingSessions: []`）供用户重试核查或显式退出（`confirmExplicitQuit` 同时原样抛出异常）。全流程严守单条 SSE 原则，无新增轮询、不假造云会话，也不对无计费云会话的任务新增停卡动作。
   - **防过期会话操作与未决核查/确认态隔离**：刷新/重试核查开始时，`QuitGuardModal` 在 `onCheckStart` 中同步清空旧 `billingSessions`、`providerErrors`、`activeRunsCount`、`checkError` 与 `promptEpoch` 并进入核查态（`checking`）；未决核查期标题明确显示「正在核查运行与云端状态...」并展示核查中提示，隐藏旧会话列表与停卡/重试/显式退出按钮、避免误报活跃，仅保留「取消退出」与关窗（`onClose` 走 `controller.cancelQuit()`）。进入不可撤回确认态（静默自动确认或显式确认）时，`onConfirmStart` 同步清空展示态与代次、收起弹窗并禁用相关操作（确认与停卡期间同步屏蔽 `onClose`）。取消、核查失败、确认失败、卸载重挂与晚到旧回包均不可恢复旧会话操作权；仅最新有效代次（`getPromptEpoch()` 且 `isActionable(promptEpoch)` 为真）可用于显式操作，按钮层与处理函数层（`handleExplicitQuit` / `handleStopAllAndQuit`）双重拦截过期闭包；停卡逻辑严禁读取可能过期的 React 闭包列表，而是从 `controller.getLatestPromptState(promptEpoch)` 读取最新有效会话，经 `stoppingRef` 防双击与并发触发，并在每步停卡及最终确认前复检 `isActionable(promptEpoch)`、每停完一项通过 `syncRemainingBillingSessions(promptEpoch, remaining)`（保持当前代次）同步剩余列表，完整保留既有会话保护与部分停卡失败后的续停能力。

### 3.4 SDK v2 模型画像、联动事件、配置迁移、集合分组与运行指标（Phase 01–02）

> [!NOTE]
> **Phase 02 已落地范围与阶段边界**：除 Phase 01 的 SDK v2 契约/纯函数与微内核最小兼容外，**Phase 02 已落地**：
> - `GET /api/core/capabilities` 增量字段：`supportsModelProfiles`（按引擎是否实现 `listModelProfiles`）、`storageProviders`、`workflowPorts`、`hasStorageProvider`、`hasWorkflowPort`（缺席时严格返回 `200 OK`、空数组与 `false`）；
> - `GET /api/core/plugins` 增量字段：`groups`（6 组确定性集合聚合与可选依赖摘要）与 `navigation`（自动剔除 `hiddenInSidebar === true`，同时保留 `plugins[]` / `groups[]` 完整详情与路由）；宿主 `AppShell.tsx` 同步执行 `hiddenInSidebar` 过滤与确定性排序；
> - `GET /api/core/diagnostics` 增量诊断、全协议统一线性脱敏、非 `Error` 零序列化与注册表严格隔离：自动纳入算力、数据集、存储与自动化提供器探测（缺席时返回 `compute:none` / `datasets:none` / `storage:none` / `automation:none` 的 `info`、`ok: true` 项；已启用且未被插件自身同前缀诊断覆盖时，经 `Promise.allSettled` 聚合 `datasets:summary`、`storage:summary`、`automation:summary`）。`apps/server/src/coreDiscoveryRoutes.ts`（仅含 `import type`，无运行时相对导入）导出 `formatErrorDetail(reason)`，彻底避免对任意非 `Error` 异常对象（含 `Object.create(null)`、循环引用、数组、`Proxy`、含长密码或嵌套请求头对象及抛错 getter）调用 `JSON.stringify` 或裸调 `String(reason)`——仅非数组对象检查自有 string `message` 并脱敏，否则按原型返回 `'诊断检查返回不可序列化异常'`（无原型）或 `'诊断检查返回结构化异常'`；`symbol` 经 `Symbol.prototype.toString.call` 脱敏，`function` 返回 `'[function]'`，`number`/`boolean`/`bigint` 转串后有界脱敏，`Error` 仅安全读取 `message`（空则按白名单错误类名或 `'诊断检查返回异常'` 回退）。文本清洗 `sanitizeDiagnosticText` 基于前向线性扫描（`scanReplace` 与 `redactUrlCredentials`，消除 ReDoS 与 4096 字符先截断绕过），统一**先全量脱敏、后压缩空白并有界截断至 `240` 字符（超长末尾加 `'...'`）**，覆盖**全协议** `[a-zA-Z][a-zA-Z0-9+.-]{0,15}://`（含 `http`/`https`/`ws`/`wss`/`socks4`/`socks4a`/`socks5`/`socks5h`）URL 凭据（含用户名、明文 `@`、截断无 `@` 非 1–5 位端口凭据与 `%40`/`%3a` 编码凭据）、引号/单引号/转义/未闭合引号与非引号标量键值、`(Proxy-)Authorization` / `Cookie` / `Set-Cookie` / `X-*` 头及驼峰/复合/`%` 编码敏感键、`Bearer`/`Basic`、已知令牌前缀（`hf_`、`ghp_`、`gho_`、`github_pat_`、`sk-`、`AIza`、`ya29.`、`AKIA` 16 位访问键）与允许 `=` 两侧水平空白的敏感查询参数 / `K=V`，并对已脱敏 `[REDACTED]` 保持二次清洗幂等。`packages/core/src/registry/capabilityRegistry.ts` 的 `CoreCapabilityRegistry.collectDiagnostics()` 将每个回调封装进永不抛错的 `runDiagnosticCallback(pluginId, fn)` 并外层叠加 `Promise.allSettled`，逐回调严格隔离同步 throw 与异步 reject（含 `Object.create(null)`、含密/循环对象、非数组或全畸形数组返回），单项单独产出 `id: '${pluginId}:diagnostic-error'`、`ok: false`、`severity: 'warning'` 告警且完整保留其余健康诊断；注册表侧同样零 `JSON.stringify`、采用同一全协议线性 URL 凭据与 `%` 编码键/用户名/查询参数/`AKIA` 脱敏契约，并按白名单字段拷贝有效诊断项（清洗 `id`/`label`/`detail`；路由层读取注册表结果时会再次清洗 `detail`）。`list*` 读取与单提供器异常均隔离降级为 `ok: false`、`severity: 'warning'`，永不返回 HTTP 500，同时保留正常中英文故障描述。
> - **算力代理展示源头脱敏与传输解耦（`plugins/provider-colab/src/wslProxyBridge.ts`）**：新增导出 `formatProxyEndpointForDisplay` 与 `formatProxyUrlForDisplay`（仅用于 `detail` 与 `upstreamProxy` 展示/诊断，不改动 `parseWindowsProxyServer`、`parseProxyEndpoint`、`ensureBridge` 及 `effectiveProxyUrl` 真实代理连接与传输逻辑）——允许协议 `http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h`，有效地址严格输出 `scheme://host:port`（IPv6 加方括号），剥离凭据、`%` 编码 userinfo、路径、查询参数与片段；含 `=` 的直连 URL 在展示回退分支单独解析；非字符串、空值、非法协议/端口、host 含危险字符、无效 IPv6 以及无显式端口的非 HTTP(S) 代理（如未带 `:port` 的 `socks5://...`）一律返回 `'已隐藏无效代理地址'`，禁止回显无效原文或子串。`resolveImpl` 覆盖自定义有效/无效、直连、系统代理复用、桥接与失败全路径；构造函数支持可选 `WslProxyBridgeDeps` 探针注入（`probeGoogleFromWsl`、`isWindowsTcpReachable`、`detectWindowsSystemProxy`、`ensureBridge`），组件单测仅注入假对象而不触达真实代理、账号、系统设置或网络。
> - `onMigrateSettings` 激活前原子迁移与 `_schemaVersion` 防降级/防篡改语义（SQLite `BEGIN IMMEDIATE` 事务内执行版本、键值内容与密级 CAS 校验、单源同键密级单调 `MAX(settings.is_secret, excluded.is_secret)`、无钩子升版原地升密、双重遮罩兜底，以及迁移/热重载清单阶段封闭白名单异常类别安全摘要与并发冲突可操作提示保留）；
> - `RunRecord.metrics` 增量持久化：`lossHistory`（`MAX_LOSS_HISTORY_POINTS = 200` 点滑动窗口，单条解析事件成对采集并每轮单次 `updateRun` 批量提交）、`samples`、`preflightOk`、`downloadProgress`。
>
> **UI 设计系统 v2 与宿主页面文案清洗属 Phase 03+**；具体 `storage-cloud` / `workflow-automation` 插件及 6 插件业务 UI 重构均属后续阶段，除 `plugins/trainer-studio/src/monitor.ts`（成对指标采集、增量 `"partial"` 标志与有界跨块缓冲、UTF-8/UTF-16 安全边界及运行中半行防空转）与 `plugins/provider-colab/src/wslProxyBridge.ts`（代理展示源头脱敏与 `WslProxyBridgeDeps` 可选探针注入，不改真实连接与传输逻辑）外，本阶段未改动其他插件业务源码或 Tauri Rust 壳。

1. **声明式模型画像（`ModelProfileSchema`）与显存估算**
   - `ModelProfileSchema`（`schemaVersion: 2`）用于以声明式结构描述模型资产与默认训练配置：要求至少包含 1 项 `assets`（支持 `sourceType`: `'huggingface' | 'modelscope' | 'civitai' | 'direct_url' | 'local_path'`，可选 64 位十六进制 `sha256`）、正数显存规则 `vram`（`VramRuleSchema`），以及**必填对象** `capabilities`（`ModelProfileCapabilitiesSchema`）与 `defaults`（`ModelProfileDefaultsSchema`）。需要沿用内部默认值时须显式传入 `{ capabilities: {}, defaults: {} }`（内部子字段自动回填默认值，且 `tags` / `quantizeModes` / `supportedResolutions` / `advancedFields` / `conflictRules` 等数组均为独立新实例）；缺任一项或缺两项均会被 `ModelProfileSchema` 校验拒绝。
   - **60 字冲突提示上限**：`ParamConflictRuleSchema.message` 在 Zod 层强制上限 **60 字符**（`PARAM_CONFLICT_MESSAGE_MAX_LENGTH = 60`），可选提供 `autoFixPatch` 供前端一键修复，避免冗长报错文案。
   - **纯函数保守显存估算**：`@nova/plugin-sdk` 导出 `estimateVramFromRule(input)` 与 `estimateModelProfileVram(profile, config?)`（默认 CUDA 基线 `VRAM_CUDA_BASELINE_GB = 1.2` GB），按 `modelGb - teOffloadSavingGb + batchActivationGb + loraOverheadGb + cudaBaselineGb` 计算 `VramEstimateBreakdown`。`estimateModelProfileVram` 采用严格保守估算语义：仅当 `config.quantize !== false`、`profile.capabilities.supportsQuantize === true`，且有效量化模式（`config.quantizeMode ?? profile.defaults.quantizeMode` 去除首尾空白后）非空、大小写无关不等于 `'none'` 并命中 `profile.capabilities.quantizeModes` 时，才计入 `quantizedModelGb`，否则一律保守计入 `baseModelGb`；仅当 `profile.capabilities.supportsTeCache === true` 且开启文本缓存（`config.cacheTextEmbeddings ?? profile.defaults.cacheTextEmbeddings` 为真）时，才扣减 `teOffloadSavingGb`（否则扣减 `0`），绝不给能力禁用、`'none'` 或未知模式虚减显存。

2. **全站联动事件总线（`NovaEvent` v2）**
   - `NovaEvent = NovaEventV1 | NovaEventV2Additions`，在保留既有 7 个 v1 事件（`plugin.changed`、`run.updated`、`run.log`、`compute.changed`、`dataset.changed`、`settings.changed`、`notification`）的基础上，增量新增 8 个跨插件联动事件：
     - 存储与缓存：`storage.download.progress`（携带 `runId?` 与 `progress: CloudDownloadProgress`）、`storage.cache.changed`
     - 数据集联动：`dataset.ready_for_train`（`datasetId`、`datasetName`）
     - 训练里程碑：`train.checkpoint.saved`（`runId`、`step`、`remotePath`、`syncedLocalPath?`）、`train.sample.ready`（`runId`、`step`、`previewUrl`）、`train.artifact.delivered`（`runId`、`jobName`、`loraFiles`、`comfyImported`）
     - 创作与自动化：`comfyui.ready`（`runId`、`localUrl`、`sessionName`）、`workflow.queue.updated`（`activeCount`、`queuedCount`）
   - 服务端 `ctx.events.emit` / `ctx.events.on` 与前端 `host.subscribe` 均享受判别联合类型收窄；仅订阅 v1 事件的旧插件无需改动。

3. **`ctx.registry` 缺席返回 `null` / `[]` 降级规范**
   - 五类能力槽位查询统一遵循缺席零异常约定：`getComputeProvider` / `getTrainingEngine` / `getDatasetProvider` / `getStorageProvider` / `getWorkflowPort` 未命中时返回 `null`；对应 `list*()` 返回 `[]`。
   - 调用方必须在 TypeScript 严格模式下显式处理缺席分支：例如无 `StorageCloudProvider` 时退回引擎内置下载与本地输出目录；无 `WorkflowAutomationPort` 时隐藏排队/批量入口仅保留单次即时运行，绝不假设目标插件已安装或启用。

4. **配置 Schema 原子迁移钩子（`onMigrateSettings` 与 `_schemaVersion` 语义）**
   - 在 `nova.plugin.json` 中声明正整数 `settingsSchemaVersion`（例如 `2`），并在服务端入口按需导出可选钩子 `onMigrateSettings(fromVersion, toVersion, currentValues, ctx?)`：

     ```ts
     import { defineServerPlugin, type PluginManifest } from '@nova/plugin-sdk';

     export default defineServerPlugin({
       async onMigrateSettings(
         fromVersion: number,
         toVersion: number,
         currentValues: Record<string, unknown>,
         ctx?: { pluginId: string; manifest: PluginManifest },
       ) {
         const next: Record<string, unknown> = { ...currentValues };
         if (fromVersion < 2 && toVersion >= 2) {
           // 例：将旧键名迁移为新键名并删除废弃键（ctx?.pluginId / ctx?.manifest 可按需读取）
           if (typeof next.oldEndpoint === 'string' && next.apiEndpoint === undefined) {
             next.apiEndpoint = next.oldEndpoint;
           }
           delete next.oldEndpoint;
         }
         return next;
       },

       async activate(ctx) {
         // 仅在迁移原子提交成功后才会执行 activate
         ctx.logger.info(`已启用，当前配置版本 ${ctx.manifest.settingsSchemaVersion ?? 1}`);
       },
     });
     ```

   - **执行时机、无钩子升密与事务语义**：
     - `PluginManager.activateEntry` 在加载 `entry.server` 后、`createScopedContext` 与 `pluginMod.activate(ctx)` **之前**运行 `runSettingsMigrationBeforeActivate`（若插件无 `entry.server` 或未导出 `onMigrateSettings` 但声明了 `settingsSchemaVersion`，仍执行无钩子版本落标并保留存量用户配置）。
     - **无钩子升版原地升密**：无 `onMigrateSettings` 钩子升版时，同样提取清单声明的 `secret: true` / `type: 'password'` 键集合（`collectSecretFieldKeys(manifest)`）并在同一 `BEGIN IMMEDIATE` 事务内执行 `UPDATE settings SET is_secret = 1, updated_at = ? WHERE scope = ? AND key = ? AND is_secret = 0`，将新增密级键原地升密且**完整保留原 `value_json`**。
     - **同键写入密级单调规则、双重遮罩与防占位符写回**：`packages/core/src/db/settingsStore.ts` 导出单源写入函数 `writeScopeSetting(db, scope, key, value, isSecret = false)`（抽取无嵌套事务内层辅助函数 `upsertSettingRowInTx`），供 `NovaDatabase.setSetting`（插件 `ctx.settings.set`）与 `applyScopeSettingsPatch`（HTTP `PUT /api/core/settings/:scope`，单笔 `BEGIN IMMEDIATE` 事务，`null`/`undefined` 删除键）共用。写入 SQL 执行原子单调规则 `is_secret = MAX(settings.is_secret, excluded.is_secret)`：无论是插件 `ctx.settings.set`、HTTP `PUT`、`db.setSetting` 还是跨重启同键更新（含改值与清单从 `password` 改为 `text`），**普通更新绝不将已有 `is_secret = 1` 降为 `0`**。当 `value === REDACTED_SECRET_PLACEHOLDER`（`'__REDACTED__'`）且有效密级为 `1` 时，**绝不把 `'__REDACTED__'` 写入 `value_json`**（`commitMigratedSettings` 亦同步执行该防覆写兜底；若既有 `is_secret === 0` 且此次声明为密键，则原地 `UPDATE settings SET is_secret = 1` 保留原值升密）。`GET /api/core/settings`（覆盖 `core` 与全部含设置项插件，不限状态）与 `PUT` 回包均按“清单声明 + 存储 `is_secret = 1`”双重遮罩；内部插件 `ctx.settings.get` / `ctx.settings.getAll` 与 `db.getScopeSettings(scope, false)` 始终取未脱敏真值。`serializeSettingValue` 与 `settingsStore.ts` 抛出的全部 `Error` 均不回显原始设置值或 `JSON.stringify` 原文，仅报告键名与安全类别。
     - 未声明 `settingsSchemaVersion` 的 v1 老插件零干扰直接跳过。
     - 若 `storedVersion >= targetVersion`（含数据库版本号高于插件清单的降级场景），**禁止覆盖新版本、不调用迁移函数**，确保重复启用、热重载与重启加载完全幂等。
     - **不跨 `await` 持锁与 CAS 并发防丢失**：若 `storedVersion < targetVersion` 且存在 `onMigrateSettings`，内核先调用 `storage.getScopeSettingsBaseline(manifest.id)` 读取一致基线 `{ version, entries }`（含排序后的 `(key, valueJson, isSecret)`，不含 `_schemaVersion`），再从该基线构建未脱敏快照 `currentValues` 传入钩子并施加 **15 秒超时**（`DEFAULT_SETTINGS_MIGRATION_TIMEOUT_MS = 15_000`）；**异步迁移执行期间绝不跨 `await` 持有 SQLite 写锁**。提交阶段在单笔 `BEGIN IMMEDIATE ... COMMIT / ROLLBACK` 事务内（严格限定 `WHERE scope = ?` 隔离跨插件作用域）对 `expectedBaseline` 执行版本号与全部非内部行 `(key, valueJson, isSecret)` 的 CAS 校验：若期间发生修改、新增、删除、密级变更（`settings_changed`）或并发升版（`version_changed`），整笔 `ROLLBACK` 并抛出 `SettingsMigrationConflictError`（`code = 'SETTINGS_MIGRATION_CONFLICT'`，`pluginId`，`reason`，保留清晰可操作的版本/内容并发冲突原因且不含任何配置明文），**绝不覆写并发保存、不误升版、不发 `settings.changed`、不激活**；插件置为 `status = 'error'` 并记录 `lastError`，后续重新启用可安全基于最新数据重跑迁移。
     - **统一空对象语义与序列化校验**：`onMigrateSettings` 返回值必须是**非 `null`、非数组的普通对象**（原型为 `Object.prototype` 或 `null`）；**存在存量非内部配置时，过滤 `_schemaVersion` 与 `undefined` 后不得为空对象 `{}`**（防意外清空旧配置，直接抛错并回滚），**仅当存量非内部配置原本为空时才允许返回 `{}` 完成升版**。写入前保留既有 `is_secret = 1` 键集合并与清单 `secret: true` / `type: 'password'` 声明合并（若写入 `'__REDACTED__'` 且目标为密键，保留既有 `value_json` 与 `isSecret: 1`）；若值含不可序列化内容（`function` / `symbol` / `bigint` / `NaN` / `Infinity` / 循环引用 / 空键）则整笔抛错回滚且不回显原始值；仅在实际应用（`applied === true`）后才发出 `{ type: 'settings.changed', scope: manifest.id }`。
     - **迁移/生命周期通用 5 步安全错误边界与失败可恢复**：`settingsMigration.ts` 导出 `classifySafeErrorCategory(err)`（封闭 10 项内建错误类名白名单：`Error`、`TypeError`、`RangeError`、`SyntaxError`、`ReferenceError`、`URIError`、`EvalError`、`AggregateError`、`AbortError`、`TimeoutError`，其余非 `Error`/自定义 `err.name`/恶意 getter 一律归为 `'UnknownError'`，绝不读取 `message`/`stack`/`cause`）及 `SettingsMigrationError`（`code`/`pluginId`/`stage: 'validate' | 'hook' | 'commit'`/`category`，覆盖 `INVALID_SCHEMA_VERSION`、`INVALID_MIGRATION_HOOK`、`MIGRATION_TIMEOUT`、`MIGRATION_HOOK_FAILED`、`INVALID_MIGRATION_RETURN`、`EMPTY_MIGRATION_RESULT`、`MIGRATION_COMMIT_FAILED`）。`packages/core/src/plugins/lifecycleError.ts` 导出 `PluginLifecycleKernelError`、`formatSafeLifecycleError`、`sanitizeLifecycleMessage` 与 `resolvePluginLifecycleError`，由 `pluginManager.ts` 在 `activateEntry`（`stage: 'load' | 'migrate' | 'activate'`）与 `reloadPlugin`（`stage: 'reload'`，`hasSensitiveConfig: true`）统一调用（覆盖重启、重新启用、热重载与安装激活），**零特判 `'boom-init'` 或任何探针值**，并按 5 步判定写入 `lastError` / SQLite `plugins.last_error` / `/api/core/plugins` / `plugin.changed` 事件：
       1. **可信内核错误放行**：`PluginLifecycleKernelError`（入口越界 `INVALID_SERVER_ENTRY`、缺默认导出 `INVALID_SERVER_EXPORT`、激活超时 `ACTIVATE_TIMEOUT`、热重载 ID 不匹配 `RELOAD_ID_MISMATCH`、静态能力冲突 `CAPABILITY_CONFLICT` 且不拼入未信任 ID）直接返回 `err.message`；
       2. **迁移阶段白名单（`stage === 'migrate'`）**：仅放行 `SettingsMigrationConflictError`（保留清晰可操作版本/内容并发冲突原因）与 `SettingsMigrationError`，其余一律返回 `formatSafeLifecycleError(pluginId, 'migrate', err)`（`插件 <id> 配置迁移失败（迁移阶段，异常类别：<category>）`）；
       3. **敏感配置与热重载清单阶段兜底（`stage === 'reload' || hasSensitiveConfig`）**：`hasSensitiveConfig` 取失败前 `hadSensitiveBefore` 与失败后 `hasSensitivePluginConfig(manifest, accessedSensitiveSettings)` 之并，覆盖清单密键（`secret: true` / `type: 'password'`）、DB 历史 `is_secret = 1`（`getScopeSecretKeys`）、激活期调用 `ctx.settings.getCore` / 写入密值（`onSensitiveAccess`，含 `Boolean(opts?.secret)` 抛错）以及敏感检查异常时的 fail-closed；命中时一律返回 `formatSafeLifecycleError`（仅含阶段与白名单异常类别，零原文/零堆栈）；
       4. **无敏感配置的 `load`/`activate` 严格提取标准 `Error`**：仅当 `types.isNativeError(err) && err instanceof Error && Object.getPrototypeOf(err) === Error.prototype && err.name === 'Error'` 且 `err.message` 为字符串时才提取消息；`SyntaxError`（如 `JSON.parse` 失败）、`TypeError`、自定义子类、被改名错误及非 `Error` 抛出（`string`、`object`、`Object.create(null)`、`symbol` 等）一律回退 `formatSafeLifecycleError`；
       5. **有界消息清洗**：`sanitizeLifecycleMessage` 剥离 `^\s*at\s+` 堆栈行，脱敏全协议 URL 凭据（含明文 `@`、`%40`、截断无 `@` 非 1–5 位端口凭据、`%3a` 与 `%3a%2f%2f` 编码凭据）、明文与编码敏感查询参数、`(Proxy-)Authorization`/`Set-Cookie`/`Cookie`、`Bearer`/`Basic`、引号/转义引号与行内敏感键值及令牌前缀（含 `hf_`、`ghp_`、`gho_`、`github_pat_`、`sk-`、`AIza`、`ya29.`、`AKIA`、`eyJ` JWT），压缩控制字符/空白并截断至 `240` 字符（清洗结果为空则回退 `formatSafeLifecycleError`）。
       - 迁移抛错、超时、返回值非法、触发防清空/CAS 冲突或提交失败时，事务整笔回滚、原配置与版本号原封不动（并发冲突时保留并发写入），**绝不调用 `activate(ctx)`**，插件置为 `status = 'error'`，修复后重新启用即可恢复升版。
   - **内部版本键保护**：`_schemaVersion`（`SETTINGS_SCHEMA_VERSION_KEY`）在 `getScopeSettings`、`ctx.settings.getAll()` 与 `GET /api/core/settings` 中默认隐藏；`ctx.settings.set('_schemaVersion', ...)`、`db.setSetting` / `db.deleteSetting` 会抛错拦截，`db.getSetting` 返回 `fallback`，`PUT /api/core/settings/:scope` 返回 `HTTP 400`。

5. **集合分组（`contributes.group`）与侧栏隐藏（`hiddenInSidebar`）**
   - 官方 6 个内置插件均保持 `apiVersion: "1"` 并增量声明 `contributes.group`：`provider-colab` → `'compute'`，`dataset-studio` / `trainer-studio` / `engine-headless-lora` / `engine-custom-script` → `'training'`，`workload-comfyui` → `'comfyui'`（从而无需硬编码插件 ID 即可准确区分同属 `category: 'workload'` 的两条主线）。
   - 示例：外部 `workload` 插件声明归入 `'comfyui'` 分组，同时隐藏侧边栏一级入口（路由与详情仍可正常访问）：

     ```json
     {
       "id": "acme.canvas-tool",
       "name": "Acme 工作流助手",
       "version": "1.0.0",
       "apiVersion": "2",
       "category": "workload",
       "entry": { "server": "./dist/server.mjs", "client": "./dist/client.mjs" },
       "contributes": {
         "group": "comfyui",
         "navItems": [
           {
             "id": "main",
             "label": "Acme 工作流",
             "path": "/p/acme.canvas-tool",
             "icon": "Sparkles",
             "order": 60,
             "section": "workspace",
             "hiddenInSidebar": true
           }
         ]
       }
     }
     ```

   - **6 组规范顺序与可选依赖**（`PLUGIN_GROUP_DEFINITIONS`）：`compute`（算力池，`10`）、`storage`（模型与存储，`20`）、`training`（炼丹主线，`30`，可选依赖 `compute` / `storage` / `automation`）、`comfyui`（ComfyUI 主线，`40`，可选依赖 `compute` / `storage`）、`automation`（自动化，`50`，可选依赖 `compute` / `training`）、`system`（系统与扩展，`60`）。`dependencies` 按组内实际活跃插件动态计算 `satisfied` 与 `activeProviders`。
   - **老 v1 兼容与零硬编码原则**：未声明 `contributes.group` 的清单按 `category` 映射（`'compute-provider' -> 'compute'`、`'storage' -> 'storage'`、`'dataset' / 'training-engine' -> 'training'`、`'automation' -> 'automation'`、`'utility' -> 'system'`、**未声明分组的 `'workload'` 一律归入 `'system'`**），严禁在宿主代码中硬编码插件 ID、按名称文案猜测或取数组首项充当主入口。
   - **确定性排序与可见性语义**：`groups` 按分组 `order`、组内按 `manifest.id.localeCompare` 排序且保留 `disabled` / `error` 与 `hiddenInSidebar` 完整插件详情；`navigation`（仅含 `status === 'active'` 插件）与宿主 `AppShell.tsx` 严格剔除 `hiddenInSidebar === true` 条目（不修改原清单对象，路由 `matchRoute` 仍正常生效），并按 `(a.order - b.order) || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id)` 排序，乱序扫描结果完全一致。

6. **运行指标持久化（`RunRecord.metrics`、成对采集与 `lossHistory` 200 点上限）**
   - `RunRecord['metrics']` 增量新增 4 个可选字段：`lossHistory?: LossHistoryPoint[]`（`{ step, loss, ts? }`）、`samples?: SampleImageEvent[]`、`preflightOk?: boolean`、`downloadProgress?: CloudDownloadProgress | null`。
   - **窗口上限与合并规则**：`packages/core/src/runs/runMetrics.ts` 导出 `appendLossHistoryPoints(existing, incoming, maxPoints = MAX_LOSS_HISTORY_POINTS)`（过滤非有限 `step`/`loss` 与畸形条目、防御性浅克隆并仅保留有限 `ts`、仅对 `incoming` 连续完全相同的 `(step, loss)` 去重而保留不同 `step` 同 `loss` 的点、截断保留最近 `maxPoints` 点且非法/`<= 0` 回退 `200`）。`createRun`、历史行读回（`mapRunRow`）与 `updateRun` 均经 `normalizeRunMetrics` / `mergeRunMetrics` 清洗并严格截断最近 **200 点**（`slice(-200)`）：当 `patch.lossHistory !== undefined`（含显式传入 `[]` 或非数组畸形值）时仅执行 `normalizeLossHistory(patch.lossHistory)`，**绝不再走隐式追加分支**（防止双记或将 `latestMetric` 错配为新点）；仅当 `patch.lossHistory === undefined` 且 `patch` 自身同时给出有限 `step` 与有限 `loss` 时，才调用 `appendLossHistoryPoints` 隐式追加（绝不把旧 `loss` 与新 `step` 或旧 `step` 与新 `loss` 混拼）。未传 `samples` / `preflightOk` / `downloadProgress` 时原样保留旧值，传 `downloadProgress: null` 可显式清空。
   - **训练监控成对采集与跨块日志完整性（`plugins/trainer-studio/src/monitor.ts`）**：
     - 轮询前先从 `ctx.runs.getRun(run.id)?.metrics?.lossHistory`（若 `getRun` 可用，否则回退 `run.metrics?.lossHistory`）加载并清洗已有历史（保障跨批与关库重开/续监连续性）；逐行保留原始 `appendLog`，**仅在同一条解析出的 `metric` 事件同时具备有限 `step` 与有限 `loss` 时**才成对累积至本批 `batchLossPoints`（严禁跨行拼接），经相邻去重与 200 点截断后，随**每轮单次 `ctx.runs.updateRun`** 显式提交浅拷贝 `lossHistory`（仅写入 `latestMetric` 中已定义标量字段）。
     - **远端增量 `"partial"` 标志、有界跨块缓冲与 UTF-8 / UTF-16 安全边界**：保持 `python3 - <<'PY' ... PY` 读取包装（单次最多 `65536` 字节），以 `has_more = (off + len(raw)) < sz` 统一处理 `has_more or alive` 分支——存在 `\n`/`\r` 时严格按最后分隔符截齐消费完整行（`\r\n` 跨块不丢行、不双消费）；单块满 `65536` 字节仍无换行时回退 1–3 字节避开 2/3/4 字节 UTF-8 多字节边界（孤立 `0x80..0xBF` 续字节按 `need = 1` 推进，零 `\uFFFD` 乱码），并在 `(off + len(raw)) < sz or alive` 时置位 `"partial": true`；运行中末尾为 `<65536` 字节无换行半行时暂留 `raw = b''`；退出且抵达真正 EOF（`has_more == False`）时即使无尾 `\n` 也完整收齐。TS 侧仅在 `parsed.partial === true` 时累积至 `pendingLine`（逻辑行未完成前绝不调用 `parseLogLine`，防止超长小数或 `step` 被拆块误记/漏点），并将跨块缓冲限制在 `MAX_PENDING_LINE_CHARS = 262_144`（留尾 `PENDING_TAIL_KEEP_CHARS = 8_192`，UTF-16 字符计数）；超限切分前检查 `pendingLine.charCodeAt(splitAt - 1)`，若为高代理项（`0xD800..0xDBFF`）则 `splitAt -= 1` 保护 UTF-16 代理对完整性，再以 `appendLog(..., 'info', overflowPrefix)` 输出溢出前缀。到达完整行或真实 EOF / 退出条件（`willFinishLoop`）时立即拼接并解析 `pendingLine`。
     - **防空转、取消与停卡守卫**：TS 侧记录 `prevLogOffset` 并计算 `advancedOffset = parsed.offset > prevLogOffset`；`hasMoreLogToDrain = typeof parsed.size === 'number' && parsed.offset < parsed.size && advancedOffset`，确保运行中等待半行时正常 `sleepAbortable(pollIntervalMs)` 而绝不忙等空转，且 `!hasMetric` 仅在 `advancedOffset` 为真时调用 `ctx.runs.updateRun(run.id, { logOffset })`。完整保持 `MAX_LOSS_HISTORY_POINTS = 200` 单批 `updateRun`、用户取消（`ignoreCancel: true`）与零丢数据自动停卡守卫（`shouldAutoStopAfterFinish`）。
   - **向后兼容与零回归**：历史旧库不含新字段的行不会注入多余 `undefined` 键；`appendLog` 不额外触发 `run.updated`；终态向活跃态倒退被拦截时会同步保留原有 `metrics`。

### 3.5 官方插件 `nova.storage-cloud`（Phase 11–12 多源云端直下、持久化缓存复用与产物多目标归档）

- **清单契约**：`id: "nova.storage-cloud"`、`apiVersion: "2"`、`category: "storage"`、`contributes.group: "storage"`、`navItems: [{ id: "storage-cloud", label: "模型与存储", path: "/p/nova.storage-cloud", icon: "HardDrive", order: 25, section: "assets" }]`（P02 `PluginNavItemSchema.section` 不含 `'storage'`，统一归入 `'assets'`）、`permissions: ["network.remote", "fs.output"]`。设置项包括：
  - Phase 11 下载设置：`hfEndpoint`（默认 `https://huggingface.co`，可选 `https://hf-mirror.com`）、`civitaiToken` / `modelscopeToken`（`password` + `secret: true`）与 `downloadConcurrency`（默认 `8`，夹紧 `1..16`）；HF Token 通过 `ctx.settings.getCore('hfToken')` 按需读取。
  - Phase 12 缓存与归档设置（默认全安全关闭，绝不自动挂载 Google Drive，绝不读写 `Comfy Desktop\installations.json`）：`remoteCacheEnabled`（`boolean`，默认 `false`）、`remoteCacheDir`（`text`，默认 `'/content/drive/MyDrive/NovaCache'`）、`remoteCacheWriteBack`（`boolean`，默认 `false`，显式开启才写回）、`localCacheVolumeDir`（`path`，选填，本机/模拟持久化卷路径供离线管理展示）、`cloudArchiveRootDir`（`path`，选填，模拟/已挂载云盘归档根目录）、`comfyLoraDir`（`path`，选填，用户显式指定的 ComfyUI LoRA 目录，按任务隔离至 `nova/<jobName>/`）。
- **源站校验、重定向与凭据隔离**：`src/urlGuard.ts` 与 `src/sources.ts` 对 `huggingface` / `modelscope` / `civitai` / `direct_url` 执行严格校验（拒绝 shell 元字符、路径穿越 `..`、非 `http/https` 协议、内嵌凭据 URL 与内网/回环/元数据 SSRF 地址，仅在查询串 `?…` 区间放行合法多参数 `&`；保留对 Civitai URL `?token=` 的拒绝）；`checkSourceAccess` 默认执行单跳 `redirect: 'manual'` `HEAD` 探测（3xx 经 `validateRedirectLocation` 校验并拦截协议相对 `//` 后直接脱敏返回，绝不跨域转发凭据），传入 `followRedirects: true` 时按严格 `visited` 防环跟踪最多 5 跳（绝不放行自循环）并在跨域时永久剥离 `Authorization`，同时脱敏 `Signature`/`X-Amz-*`/`X-Goog-*`/`Policy`/`Key-Pair-Id`/`AWSAccessKeyId`/`GoogleAccessId` 等参数。凭据仅发往对应源站，云端脚本一律经 `/tmp/.nova_dl_secrets_<id>`（`chmod 0600`）注入并设置 `trap 'rm -f ...' EXIT INT TERM`；无论 `cancel`、`exec` 抛错或非零拒启动（且上传失败时同样触发），`remoteDownloader.ts` 一律以 `ignoreCancel: true` 调用远端清理（`buildCleanupScript` 不吞错）并核验 `ok && exitCode === 0`，清理失败或抛错时如实回报「清理失败 / 未确认清除」，绝不谎报已清理。
- **探测/下载分离、整批冲突拦截、全路径拒空、整仓权重校验与全批先验后发（0021–0023 定向返修）**：`ResolvedSourcePlan` 分离 `probeUrl` 与 `downloadUrl`（`downloadMode: 'file' | 'repo'`）；HF/MS 整仓下载绝不把 `/api/models/...` 或 `/api/v1/models/...` 元数据地址当作下载目标，缺少 `huggingface_hub` / `modelscope` 库时直接失败退出非 0 并保留旧目录。`src/pythonDownloader.ts` 仅在无 Token 时启用 `aria2c`（带 Token 一律走 `urllib` + `add_unredirected_header("Authorization", ...)` 彻底杜绝跨域送凭据），并与 TS 调用层形成双重校验闭环：
  - **整批规范化目标冲突拦截与同源去重（TS + Python 双层兜底）**：`downloadScript.ts`（`normalizeTaskTargetPath` / `resolveBatchDownloadTargets`）与 `routes.ts`（`POST /download-to-session` 预检返回 `HTTP 400`）在上传凭据与调用远端算力前对整批目标路径执行 POSIX 规范化——不同来源/模式/URL/仓库/分支/校验值落到同一规范化目标（无论 `[A,B]` 或 `[B,A]` 顺序、含同 URL 混用 SHA 与 `targetSubdir`+`filename` 等价路径）或存在父子目录嵌套时，整批拒发并保留已有对象；来源/模式/校验值完全一致的同目标任务去重为单次下载并保留全部角色的 `resolvedPaths`；`pythonDownloader.ts` 同步以 `validate_batch_targets` 基于 `os.path.abspath(os.path.normpath(...))` 二次兜底拦截重复目标、父子嵌套与 `partPath` 冲突；
  - **文件与目录类型冲突一律保留旧对象并报错**：单文件下载遇已有目录（含指向目录的软链）或非普通文件、整仓下载遇已有普通文件或软链、或父路径含已有普通文件时，均在全批预检与发布/切换前直接拒绝，严禁对冲突对象执行 `rename`/`shutil.rmtree`/覆写，清理 `.part`/`.stage`/`.aria2`、发送 `failed` 事件并保留原对象完好；
  - **全路径独立拒空与整仓权重强校验**：单文件显式拒绝 `Content-Length: 0`（大小写无关）与非法负值，校验 `written == expected_len` 拦截截断残缺文件，并独立校验 `written > 0` 与 `os.path.getsize(part) > 0`（覆盖 `urllib`、`aria2c`、HF/MS 单文件 SDK 拷贝及发布前入口）；整仓 `validate_repo_stage` 扫描全仓非隐藏文件，遇任意 0 字节或软链权重/分片文件（如 `.safetensors`/`.ckpt`/`.pt`/`.pth`/`.bin`/`.gguf`/`.onnx` 等，含子目录与分片）立即拒发保旧，`README.md`/`LICENSE`/`*.md`/`*.txt`/`*.json` 等文档/配置文本绝不计入有效权重，必须至少包含 1 个非空有效权重文件且总权重字节 `> 0`；
  - **全批先暂存校验再统一发布、多任务回滚保旧与单文件 SHA-256 缓存命中**：发布阶段彻底禁止预先 `rm -rf` 旧目标，并安装 `SIGTERM` 处理器触发 `BaseException` 回滚与临时文件清理（`downloadScript.ts` 同步纳入 `.aria2` 清理，备份 `.bak` 绝不进入无条件 `rm -rf` 陷阱）；`pythonDownloader.ts` 先对整批所有任务完成暂存与非空/SHA-256/整仓校验（任一项失败即清理全批临时文件、零发布污染旧对象），其中对声明非空 `sha256` 且已有匹配非空常规文件的单文件任务执行本地校验跳过重下并标记 `cacheHit: true`（绝不绕过整批冲突或同批他项校验失败），全部通过后再统一发布（单文件 `.part` 与整仓 `.stage` 均带备份并在任一发布失败时逆序从 `.bak.` 完整回滚，全部提交后再清理 `.bak.` 并发送 `done`）；`remoteDownloader.ts` 准确累计 `cacheHit` 角色数回填 `cacheHits`（无命中为 `0`，缓存命中不虚增 `downloadedBytes`）。
- **会话精确路由**：`src/runtimeContext.ts` 的 `resolveTargetSession` 在传入显式 `sessionId` 时严格仅按 ID 匹配，不存在、非 `running` 或与同时提供的 `sessionName` 不一致均直接报错，绝不回落到同名会话；仅传 `sessionName` 且命中多条运行中会话时 fail-closed 要求显式 `sessionId`。
- **Phase 12 持久化缓存索引与零网络复用（`cacheTypes.ts` / `cacheIndex.ts` / `pythonCacheScript.ts`）**：
  - **确定性缓存键**：`computeModelCacheKey({ sourceType, repoOrUrl, revision?, filename? })` 对 4 类云源执行统一规范化（HF 官方站与 HF-Mirror 共享同键，ModelScope 去 `models/` 前缀，Civitai 数字 ID 与下载 URL 归一化且禁 `?token=`，直链规范化 scheme/host 去默认端口与 `#hash`），以 `sha256_utf8("${sourceType}|${repoOrUrl}|${revision}|${filename}")` 生成 64 位小写 hex 键，TS 与 Python 双端 100% 字节一致。
  - **卷布局与强完整性校验**：`<cacheRoot>/index.json` + `<cacheRoot>/models/<cacheKey>/.complete.json`；`verifyCacheEntry` 与远端 Python 端严格校验 64 位小写 hex 键、卷与目录及文件均非软链且在目录边界内、`.complete.json` JSON/Schema 合法且 `cacheKey` 匹配、`files` 非空且至少含 1 个有效非空权重文件、目录内无未登记软链或 0B 权重、逐文件字节数与流式 SHA-256 全部精确匹配；任一缺 `.complete.json`、损坏标记、分片缺失、0B 权重或字节篡改均判无效不命中并安全回退 P11 直下，损坏条目与损坏 `index.json` 在 `listCachedModels` / `inspectCacheVolume` 中隔离不拖垮列表。
  - **显式开关与原子写回**：仅当 `remoteCacheEnabled === true` 且请求 `useRemoteCache !== false` 且卷目录真实存在（非软链）时启用复用；命中时零网络流量（`urlopen`/`snapshot_download` 调用数为 0）发出 `checking_cache` → `linking` → `done`（`cacheHit: true`、`downloadedBytes: 0`）、仍受 P11 整批冲突与同批校验守卫保护，并单调更新 `lastHitAt`；未命中且显式开启 `remoteCacheWriteBack === true` 时，仅在校验通过后原子暂存至 `models/.tmp.<key>.*` → 校验并最后落盘 `.complete.json` → 原子升格（已有完整有效缓存保旧不覆写）并更新 `index.json`。未启用或未挂载时零建目录、零副作用沿用 P11。
  - **清理与离线管理**：本机管理面优先读取 `localCacheVolumeDir`，否则仅当 `remoteCacheEnabled === true` 时读取 `remoteCacheDir`（默认关闭且未填离线路径时零 FS 访问）；`evictCacheEntry` 校验 64 位小写 hex 防路径穿越与软链，清理后发射 `storage.cache.changed` 单 SSE 事件刷新前端。
- **Phase 12 多目标训练产物原子归档（`artifactArchiver.ts` / `archiveManifest.ts`）**：
  - **入参与源产物硬门禁**：拒绝空/纯空白或含控制字符的 `runId`；`lstatSync` + `realpathSync` 校验源目录为常规非软链目录、递归禁软链/穿越、必须至少包含 1 个有效非空模型权重文件（`.safetensors`/`.ckpt`/`.pt`/`.pth`/`.bin`/`.gguf` 等）且不存在任意 0B 权重文件，否则触碰任何目标目录前直接拒发。
  - **三目标按任务隔离、写前清单归属与全量磁盘核实**：`sanitizeJobName` 规范化 `jobName`（防 `..`/非法字符/保留名并附确定性短哈希）；支持 `localOutputDir`（`<localOutputDir>/<safeJobName>`）、`comfyLoraDir`（`<comfyLoraDir>/nova/<safeJobName>`，配置项 `comfyLoraDir` 仅在请求未传且显式设 `useDefaultComfyLoraDir: true` 时生效，绝不读写 `Comfy Desktop\installations.json`）与 `cloudDriveSubdir`（结合 `cloudArchiveRootDir` 落至 `<cloudArchiveRootDir>/<safeSubdir>/<safeJobName>`，未配置或未挂载直接返 `unconfigured` 绝不自动挂载）。写前先对全部声明目标执行只读预检：任一目标隔离目录已存在时，`archiveManifest.ts` 使用严格 UTF-8 `TextDecoder('utf-8', { fatal: true })` 解析 `.archive-manifest.json`（防缺失、软链、非文件、损坏 JSON、Schema 缺字段/非法类型与统计错配），核实归属（`version === 1`、`runId`、`jobName` 原值防清洗后重名碰撞、`safeJobName`、`target`）、清单文件集合与本次源产物完全一致，并递归遍历目标磁盘核对全量文件字节数与 SHA-256、禁止软链/非常规对象/缺失文件/清单外多余文件或子目录；仅 100% 一致时进入幂等跳过（`skippedTargets`），任一不符立即写前返 `conflict_preserved`（REST `409`）保旧且中止向其余空目标写入防跨目标分裂。新建目标先写同父目录 `.nova-archive-stage-*` 逐文件复制校验字节与 SHA-256 及 `.archive-manifest.json` 再原子移入；多目标中途非冲突失败（如云盘未挂载 `unconfigured`）保持已成目标独立落盘、清净暂存，故障恢复后同请求重试时已成目标经完整清单与磁盘核实进入 `skippedTargets` 并原子补齐未成目标。
- **REST 路由、诊断与单 SSE 推送**：挂载于 `/api/plugins/nova.storage-cloud` 的 8 条路由为 `GET /sources`、`POST /sources`、`DELETE /sources/:id`、`POST /check-access`、`POST /download-to-session`（兼容可选 `useRemoteCache` 并返回真实 `cacheHits`）、`GET /cache`（返回 `{ ok: true, enabled, mounted, cacheDir, writeBack, totalBytes, entryCount, invalidCount, lastHitAt, entries }`）、`DELETE /cache/:key`（非法/穿越 key 返 `400`、未挂载/不存在返 `404`、成功返 `200` 并发射 `storage.cache.changed`）与 `POST /archive`（Zod 强校验 `ArchiveArtifactRequest`，成功 `200`、纯冲突保旧 `409`、其余失败 `400`）。诊断项新增 `nova.storage-cloud:cache` 汇报开关、挂载、条目数与占用体积。`src/modelLibrary.ts` 在 `dataDir/sources.json` 原子持久化收藏清单；云端下载解析 `__NOVA_DL__` 推送 `storage.download.progress`，缓存变更推送 `storage.cache.changed`（全程单 SSE，零 `setInterval`）。
- **P02 前端兼容边界**：`src/client.tsx` 与 `src/CacheTab.tsx`（展示缓存总占用、启用/挂载/写回状态徽章、最近命中时间、逐项二次确认「清理缓存」及下载 `缓存命中` 绿色徽章）仅从 `@nova/plugin-sdk` 与 `./types.js` 做 `import type`（避免把 `zod` 或 `node:*` 打入浏览器包 `dist/client.mjs`），且仅使用 P02 `scripts/build-plugins.mjs` 公开导出的 22 个 `@nova/ui` 组件与 59 个 `lucide-react` 图标。

---

## 4. 前端插件开发规范

### 4.1 入口导出与多子路由
前端模块默认导出 `{ Page?, TopbarWidget? }`（或使用 `defineClientPlugin({ Page, TopbarWidget })`）：

```tsx
import React, { useEffect, useState } from 'react';
import { Sparkles, RefreshCw } from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from '@nova/ui';

const Page: React.FC<{ host: PluginClientHost; pluginId: string; subPath?: string }> = ({
  host,
  pluginId,
  subPath,
}) => {
  const [data, setData] = useState<string>('');

  const load = async () => {
    const res = await host.fetchJson<{ ok: boolean }>(`/api/plugins/${pluginId}/hello`);
    setData(res.ok ? '已连接' : '异常');
  };

  useEffect(() => {
    void load();
    return host.subscribe((ev) => {
      if (ev.type === 'plugin.changed' || (ev.type === 'settings.changed' && ev.scope === pluginId)) {
        void load();
      }
    });
  }, [host, pluginId]);

  return (
    <div style={{ maxWidth: 1024, margin: '0 auto', padding: '28px' }}>
      <Card elevated>
        <CardHeader>
          <CardTitle>示例插件（当前子路由：{subPath || '/'}）</CardTitle>
          <Button variant="primary" size="sm" onClick={() => void load()}>
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </Button>
        </CardHeader>
        <CardContent>
          <Badge tone="accent">
            <Sparkles className="w-3 h-3" />
            状态：{data || '加载中...'}
          </Badge>
        </CardContent>
      </Card>
    </div>
  );
};

export default { Page };
```

### 4.2 宿主共享模块（`globalThis.__NOVA_HOST__`）
前端插件由宿主动态 `import('/api/core/plugins/<id>/client.mjs?v=<loadedAt>')`，严禁把 `react`、`react-dom` 或 `@nova/ui` 打包进插件产物（否则会触发双份 React Hook 崩溃）。必须将以下模块映射至 `globalThis.__NOVA_HOST__`：

- **`react`**：`default` 及 `useState`, `useEffect`, `useMemo`, `useCallback`, `useRef`, `useContext`, `createContext`, `Fragment`, `memo`, `forwardRef`, `useReducer`, `useLayoutEffect`, `useId`, `Suspense`, `createElement`, `Component`, `cloneElement`, `useTransition`, `useSyncExternalStore`。
- **`react/jsx-runtime`**：`jsx`, `jsxs`, `Fragment`, `jsxDEV`。
- **`react-dom`**：`createPortal`, `flushSync`。
- **`@nova/ui`**：`Button`, `Card`, `CardHeader`, `CardTitle`, `CardContent`, `Badge`, `StatusDot`, `Input`, `PathPickerInput`, `Textarea`, `Select`, `Switch`, `SegmentedControl`, `Tabs`, `InspectorDrawer`, `Modal`, `EmptyState`, `TerminalLog`, `MetricCard`, `SchemaForm`, `ProgressBar`, `cn`。
- **`lucide-react`（共 59 个受支持图标，侧边栏 `navItems[].icon` 与前端组件完全一致）**：
  `Cpu`, `Cloud`, `Play`, `Square`, `RefreshCw`, `Plus`, `Trash2`, `FolderOpen`, `FolderPlus`, `Upload`, `UploadCloud`, `Download`, `Check`, `X`, `AlertTriangle`, `Settings`, `Terminal`, `ExternalLink`, `Sparkles`, `Database`, `Layers`, `Sliders`, `Puzzle`, `Search`, `ChevronLeft`, `ChevronRight`, `ChevronDown`, `Clock`, `HardDrive`, `Shield`, `ShieldCheck`, `Zap`, `Copy`, `RotateCcw`, `RotateCw`, `Eye`, `FileCode`, `Image`, `Images`, `Pause`, `ArrowRight`, `ArrowLeft`, `Info`, `Key`, `Link2`, `CheckCircle2`, `XCircle`, `Loader2`, `Activity`, `Globe`, `Wrench`, `Monitor`, `Flame`, `LayoutGrid`, `Save`, `Sun`, `Moon`, `Server`, `Package`。

> [!WARNING]
> 若外部插件导入了上述 59 个图标之外的 `lucide-react` 图标，运行时将解析为 `undefined` 并在渲染时触发 ErrorBoundary 隔离。如需自定义图标，请直接内联 SVG 组件。

### 4.3 样式规范（外部插件必读）

> [!CAUTION]
> **外部独立插件严禁依赖未在宿主扫描过的任意 Tailwind CSS 工具类！**
> 宿主 `apps/web/tailwind.config.ts` 在构建期仅扫描仓库内源码，外部热装插件中新写的任意 Tailwind 类（如 `bg-emerald-500`、`grid-cols-5`、`w-[420px]`）不会出现在宿主 CSS 产物中。

请严格采用以下官方样式方案（天然完美适配 Apple 浅色与深空暗黑双主题）：
1. **优先使用 `@nova/ui` 原子组件**（`Card`、`Button`、`Modal`、`InspectorDrawer`、`SchemaForm`、`TerminalLog` 等）。
2. **颜色与层级一律使用宿主 CSS 变量**：
   - 背景与表层：`var(--nova-bg)`、`var(--nova-surface)`、`var(--nova-surface-elevated)`、`var(--nova-surface-hover)`、`var(--nova-surface-active)`
   - 边框与阴影：`var(--nova-border)`、`var(--nova-border-strong)`、`var(--nova-shadow-sm)`、`var(--nova-shadow-md)`
   - 文字与语义色：`var(--nova-text)`、`var(--nova-text-secondary)`、`var(--nova-text-muted)`、`var(--nova-accent)`、`var(--nova-accent-soft)`、`var(--nova-green)`、`var(--nova-amber)`、`var(--nova-red)`
3. **布局使用标准 `style={{ ... }}` 或组件内联 `<style>`（带插件 ID 前缀命名空间）**。

### 4.4 跨插件前端协同规范
- **响应热插拔变化**：依赖其他插件能力的前端页面（如算力、引擎、数据集）必须订阅 `ev.type === 'plugin.changed'`，刷新下拉列表并及时重置已失效的选中 ID。
- **防止多插件事件串扰与前向兼容**：
  - 监听 `compute.changed` 时必须核对 `ev.providerId === pluginId`；
  - 监听 `settings.changed` 时必须核对 `ev.scope === pluginId`（或 `'core'`）；
  - `host.subscribe` 接收完整 `NovaEvent`（7 个 v1 + 8 个 v2 事件），建议用 `switch (ev.type)` 按需处理并安全忽略不关注的事件类型；
  - 查询自身最近任务时务必传 `pluginId` 参数：`/api/core/runs?kind=...&pluginId=${encodeURIComponent(pluginId)}&limit=1`。
- **顶栏挂件尺寸约束**：`TopbarWidget` 渲染于 40px 高标题栏内，请保持高度 `28px`（`h-7`）、紧凑宽度；若发生渲染异常，宿主会自动将其降级为紧凑型红色药丸，绝不会破坏主窗口布局。

---

## 5. 独立外部插件打包与热安装教程

在独立仓库开发外部插件时，可使用以下零侵入 `esbuild.config.mjs` 构建出直接可导入星枢的 `dist/server.mjs` 与 `dist/client.mjs`：

```js
// esbuild.config.mjs
import * as esbuild from 'esbuild';

const HOST_MAP = {
  react: 'const m = globalThis.__NOVA_HOST__.React; export default m; export const { useState, useEffect, useMemo, useCallback, useRef, useContext, createContext, Fragment, memo, forwardRef, useReducer, useLayoutEffect, useId, Suspense, createElement, Component, cloneElement, useTransition, useSyncExternalStore } = m;',
  'react/jsx-runtime': 'const m = globalThis.__NOVA_HOST__.jsxRuntime; export const jsx = m.jsx; export const jsxs = m.jsxs; export const Fragment = m.Fragment; export const jsxDEV = m.jsxDEV || m.jsx; export default m;',
  'react-dom': 'const m = globalThis.__NOVA_HOST__.ReactDOM; export default m; export const { createPortal, flushSync } = m;',
  '@nova/ui': 'const m = globalThis.__NOVA_HOST__.ui; export default m; export const { Button, Card, CardHeader, CardTitle, CardContent, Badge, StatusDot, Input, PathPickerInput, Textarea, Select, Switch, SegmentedControl, Tabs, InspectorDrawer, Modal, EmptyState, TerminalLog, MetricCard, SchemaForm, ProgressBar, cn } = m;',
  'lucide-react': 'const m = globalThis.__NOVA_HOST__.icons; export default m; export const { Cpu, Cloud, Play, Square, RefreshCw, Plus, Trash2, FolderOpen, FolderPlus, Upload, UploadCloud, Download, Check, X, AlertTriangle, Settings, Terminal, ExternalLink, Sparkles, Database, Layers, Sliders, Puzzle, Search, ChevronLeft, ChevronRight, ChevronDown, Clock, HardDrive, Shield, ShieldCheck, Zap, Copy, RotateCcw, RotateCw, Eye, FileCode, Image, Images, Pause, ArrowRight, ArrowLeft, Info, Key, Link2, CheckCircle2, XCircle, Loader2, Activity, Globe, Wrench, Monitor, Flame, LayoutGrid, Save, Sun, Moon, Server, Package } = m;',
};

const novaHostExternals = {
  name: 'nova-host-externals',
  setup(build) {
    const keys = Object.keys(HOST_MAP);
    const filter = new RegExp(`^(${keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`);
    build.onResolve({ filter }, (args) => ({ path: args.path, namespace: 'nova-host' }));
    build.onLoad({ filter: /.*/, namespace: 'nova-host' }, (args) => ({ contents: HOST_MAP[args.path], loader: 'js' }));
  },
};

await esbuild.build({
  entryPoints: ['src/server.ts'],
  outfile: 'dist/server.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  external: ['node:*'],
});

await esbuild.build({
  entryPoints: ['src/client.tsx'],
  outfile: 'dist/client.mjs',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  plugins: [novaHostExternals],
});
```

### 热安装与调试工作流
1. **本地目录热装**：在星枢「插件中心 → 从文件夹安装」选择插件根目录（需含 `nova.plugin.json` 与 `dist/*.mjs`），内核会完成软链接检查、清单与入口校验并原子拷贝至 `data/user-plugins/<id>/` 立即热激活。
2. **`.zip` 分发包热装**：将 `nova.plugin.json` 与 `dist/` 打入 `.zip`（支持根目录或单层外包目录，禁止软链接与 `..`，单包解压上限 100 MiB / 2000 文件），在「插件中心 → 导入 .zip 插件」一键安装或覆盖升级。
3. **快速热重载**：更新文件后点击插件卡片上的「热重载」，内核会卸载旧订阅与旧路由，以全新时间戳重加载 `server.mjs` 与 `client.mjs`，**无需重启桌面客户端**。

---

## 6. 发布前兼容性自检清单（Checklist）

发布任意插件前，请逐项核验：
- [ ] `nova.plugin.json` ID 未占用保留词（`core` 等），外部插件未使用 `nova.*` 前缀。
- [ ] 声明的 `entry.server` / `entry.client` 均存在且未把 `react` / `react-dom` / `@nova/ui` 打包进 `client.mjs`。
- [ ] **孤立运行测试**：在仅启用本插件、停用其余所有插件的环境下，无报错、无 404 请求，缺失协同能力时展示清晰引导横幅。
- [ ] **双插件并存与缺席降级测试**：若实现了 `ComputeProvider` / `DatasetProvider` / `TrainingEngine` / `StorageCloudProvider` / `WorkflowAutomationPort`，与另一同类插件同时启用时无 ID 冲突、无 SSE 串扰、停用其中之一不影响另一方；调用 `ctx.registry.get*()` 返回 `null` 或 `list*()` 返回 `[]` 时能平滑降级。
- [ ] **SDK v2 契约与 P02 治理核验（如使用 v2 能力）**：`ModelProfile` 显式声明 `capabilities` 与 `defaults` 对象（可传 `{}`）并通过 `ModelProfileSchema` 解析、`conflictRules[].message` ≤ 60 字符、任务活跃态判断使用 `isActiveRunStatus`（覆盖 `preflight` / `downloading`）；若声明 `settingsSchemaVersion`（含无钩子升密与有 `onMigrateSettings` 迁版），验证非 `null`/非数组普通对象、存量非空拒空对象回滚（存量为空允许 `{}` 升版）、并发修改触发 `SettingsMigrationConflictError`（保留可操作冲突提示且不含明文）回滚不发事件、同键写入密级单调 `MAX`（`ctx.settings.set`/HTTP `PUT`/跨重启改值绝不降密）、双重遮罩且 `'__REDACTED__'` 绝不覆写原密值、通用 5 步安全错误边界覆盖清单密键/历史 `is_secret=1`/激活期 `getCore` 与密值写入/`SyntaxError`/非 `Error`/全协议 URL 脱敏（零特判 `'boom-init'`，不向 `last_error`/API/SSE 外泄原文与堆栈）、重复启用幂等、不降级覆盖新版本且不操作 `_schemaVersion`；若为 `workload` 插件则显式声明 `contributes.group`，`hiddenInSidebar` 仅隐藏侧边栏入口而不破坏详情与路由；代理展示源头经 `formatProxyEndpointForDisplay`/`formatProxyUrlForDisplay` 与真实传输解耦（无明文凭据进入诊断，单测注入 `WslProxyBridgeDeps` 假对象），诊断不序列化任意非 `Error` 异常对象且采用全协议（`http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等）单遍线性脱敏后截断 `<= 240`，注册表 `collectDiagnostics()` 逐回调隔离同步/异步异常（含 `Object.create(null)`）；`lossHistory` 成对采集并控制在 200 点窗口内，跨块日志支持 `"partial"` 增量标志、`262_144` 字符（留尾 `8_192`）有界缓冲与 UTF-8/UTF-16 代理对安全边界、逻辑行完成或真实 EOF 解析、运行中半行防空转与取消/停卡守卫。
- [ ] **插件测试边界核验**：`plugins/*` 的源码（`src/`）与测试（`tests/`）均不得导入 `packages/core`、`packages/core/src` 或 `@nova/core`（跨核集成测试须放在宿主 `apps/server/tests/`）。
- [ ] **热重载测试**：修改配置并点击「热重载」后无重复定时器、无残留监听、运行中云端任务不被误标 `failed`。
- [ ] **安全核验**：包内无符号链接、无硬编码密钥、所有用户输入路径均经过边界校验。
- [ ] **主题适配**：在 Apple 浅色与深空暗黑两种主题下可读性良好，未使用未扫描的生僻 Tailwind 类。

> **验证范围口径**：`pnpm verify` 当前覆盖 `11/12` 个包的 `typecheck`（`@nova/desktop` 无该脚本）；WSL2、真实桌面端与云端实机链路待实测。
