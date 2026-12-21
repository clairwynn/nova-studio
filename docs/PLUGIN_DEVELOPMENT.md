# 星枢 Nova Studio 2.0 插件开发规范与实战指南

本文档是 **星枢 Nova Studio 2.0**（`apiVersion: "1" | "2"`，缺省 `"1"` 向后兼容）官方与第三方插件开发的权威工程规范。无论是内置插件还是独立仓库开发的外部热插拔插件（本地文件夹导入 / `.zip` 压缩包热装），均须遵循本文档约定的清单格式、能力契约、安全红线与零依赖耦合原则。

> **SDK v2 与阶段边界**：Phase 01 已在 `@nova/plugin-sdk` 落地 SDK v2 契约（`ModelProfileSchema`、`StorageCloudProvider`、`WorkflowAutomationPort`、`TrainingEngine` v2 可选扩展、`NovaEvent` v2 与 `RunStatus` 扩展）及微内核最小兼容；完整插件集合分组聚合 API、设置 Schema 迁移钩子（`onMigrateSettings`）属 **Phase 02**，8 插件集合化与 20 阶段完整规划见 [`docs/roadmap/README.md`](./roadmap/README.md)。

---

## 1. 架构模型与工程红线

Nova Studio 2.0 采用 **微内核 + 动态热插拔插件（Microkernel + Hot-Pluggable Plugins）** 架构：

- **微内核（`packages/core` + `apps/server` + `apps/web`）** 负责：插件发现/安装/启停/热重载、SQLite 配置与任务状态持久化、全局单条 SSE 事件总线（`/api/core/events`）、能力注册中心（`CoreCapabilityRegistry`）、动态 HTTP 路由分发与 React 宿主渲染。
- **插件（`plugins/*` 或用户目录 `data/user-plugins/*`）** 仅通过 `@nova/plugin-sdk`（后端类型与契约）和 `@nova/ui` / `globalThis.__NOVA_HOST__`（前端宿主共享模块）与内核交互。

### 强制工程红线
1. **绝对插件隔离**：严禁跨插件直接 `import` 内部源码，也严禁侵入 `packages/core` 内部实现。跨插件能力一律通过 `ctx.registry`、`ctx.events` 与 `ctx.runs` 交互。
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
| `settingsSchemaVersion` | `number` | 否 | 正整数（`int().positive()`），声明 `contributes.settings` 的配置结构版本（SDK v2 新增；Phase 01 仅完成清单校验，配套 `onMigrateSettings` 自动迁移钩子属 Phase 02）。 |
| `entry.server` | `string` | 否 | 服务端入口相对路径（如 `"./dist/server.mjs"`）。禁止绝对路径、`..` 与空字节；安装与扫描时强制校验文件真实存在于插件目录内。 |
| `entry.client` | `string` | 否 | 前端入口相对路径（如 `"./dist/client.mjs"`）。若声明了 `navItems` 或 `topbarWidget: true`，则**必须**提供 `entry.client`。 |
| `contributes.group` | 枚举 | 否 | 集合化分组标识（SDK v2 新增）：`'compute' \| 'storage' \| 'training' \| 'comfyui' \| 'automation' \| 'system'`。Phase 01 仅完成清单校验，集合分组视图与聚合 API 属 Phase 02。 |
| `contributes.navItems` | `PluginNavItem[]` | 否 | 侧边栏与总控台快捷入口：<br>- `id`：插件内唯一，禁止重复。<br>- `label`：导航标题。<br>- `path`：**必须**等于 `/p/<id>` 或以 `/p/<id>/` 开头，禁止重复。<br>- `icon`：见下方 **59 个受支持 Lucide 图标表**。<br>- `order`：整数排序值（默认 `50`，越小越靠前）。<br>- `section`：侧边栏分组，可选 `'workspace'`（工作台）、`'compute'`（云端算力）、`'assets'`（数据与资产）、`'system'`（系统）。<br>- `hiddenInSidebar`：可选布尔值（SDK v2 新增），声明不在侧边栏渲染一级入口（仍保留路由与子能力挂载；侧边栏隐藏过滤属 Phase 02/03）。 |
| `contributes.topbarWidget` | `boolean` | 否 | 是否在 40px 顶部标题栏渲染状态挂件（需前端默认导出 `TopbarWidget`）。 |
| `contributes.settings` | `SettingsField[]` | 否 | 声明式设置表单 Schema，由「系统设置」页自动渲染，存储于本机 SQLite 独立作用域 `scope = <pluginId>`。<br>支持 `type`：`'text' \| 'textarea' \| 'password' \| 'number' \| 'boolean' \| 'select' \| 'path' \| 'folder'`。<br>`key` 不可重复；标记 `secret: true` 或 `type: 'password'` 的字段会在读接口自动脱敏为 `'__REDACTED__'`。 |
| `permissions` | 枚举数组 | 否 | 声明式权限列表：`'process.exec' \| 'wsl' \| 'network.local' \| 'network.remote' \| 'fs.datasets' \| 'fs.output' \| 'fs.external'`。 |

---

## 3. 服务端插件开发规范

### 3.1 入口导出与生命周期
服务端入口必须默认导出 `defineServerPlugin({ activate, deactivate? })`：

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

### 3.4 SDK v2 模型画像、联动事件与缺席降级（Phase 01）

> [!NOTE]
> **Phase 01 范围界定**：当前已落地 `@nova/plugin-sdk` 全部 v2 契约/纯函数及微内核最小兼容（清单 v1/v2 校验、`storage`/`automation` 启动优先级、`storageProviders`/`workflowPorts` 槽位与幂等自动回收、`preflight`/`downloading` 全库活跃计数与串行退出守卫）。完整的 `/api/core/capabilities` 扩展字段、按 `contributes.group` 聚合的插件集合视图、侧边栏 `hiddenInSidebar` 过滤及 `onMigrateSettings` 自动迁移钩子属 **Phase 02** 计划内容，尚未启用。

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
- [ ] **SDK v2 契约校验（如使用 v2 能力）**：`ModelProfile` 显式声明 `capabilities` 与 `defaults` 对象（可传 `{}`）并通过 `ModelProfileSchema` 解析、`conflictRules[].message` ≤ 60 字符、任务活跃态判断使用 `isActiveRunStatus`（覆盖 `preflight` / `downloading`）。
- [ ] **热重载测试**：修改配置并点击「热重载」后无重复定时器、无残留监听、运行中云端任务不被误标 `failed`。
- [ ] **安全核验**：包内无符号链接、无硬编码密钥、所有用户输入路径均经过边界校验。
- [ ] **主题适配**：在 Apple 浅色与深空暗黑两种主题下可读性良好，未使用未扫描的生僻 Tailwind 类。
