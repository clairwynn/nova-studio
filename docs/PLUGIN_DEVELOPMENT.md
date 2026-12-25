# 星枢 Nova Studio 2.0 插件开发规范与实战指南

本文档是 **星枢 Nova Studio 2.0**（`apiVersion: "1" | "2"`，缺省 `"1"` 向后兼容）官方与第三方插件开发的权威工程规范。无论是内置插件还是独立仓库开发的外部热插拔插件（本地文件夹导入 / `.zip` 压缩包热装），均须遵循本文档约定的清单格式、能力契约、安全红线与零依赖耦合原则。

> **SDK v2 与阶段边界**：Phase 01–02 已落地 `@nova/plugin-sdk` v2 契约（`ModelProfileSchema`、`StorageCloudProvider`、`WorkflowAutomationPort`、`TrainingEngine` v2 可选扩展、`NovaEvent` v2、`RunStatus` 扩展、`LossHistoryPoint` / `MAX_LOSS_HISTORY_POINTS`、`PluginGroupSummary` / `SidebarNavItem` 与 `onMigrateSettings` 钩子）及微内核集合分组聚合、配置原子迁移（含同键密级单调 `MAX`、无钩子密级原地升级、CAS 并发防丢失、双重遮罩兜底与迁移异常安全摘要）、通用 5 步生命周期安全错误边界（`lifecycleError.ts`，零特判）、代理展示源头脱敏与传输解耦（`wslProxyBridge.ts`）、发现/诊断增量 API（含全协议 `http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等单遍线性脱敏、非 `Error` 异常零序列化、先全量脱敏后截断与注册表逐回调隔离）及 200 点成对指标持久化与增量 `"partial"` 有界跨块日志消费。**Phase 03 已落地 `@nova/ui` 4 个新纯 SVG/交互组件（`MetricSparkline`、`VramBudgetBar`、`StepWizard`、`InfoTooltip`）、既有 `EmptyState`/`Modal`/`SchemaForm` 升级（含 `savedValues` 密钥边界、`secret: true` 全类型掩码渲染与 `secret`/数字/文本稳定输入包装）、宿主统一浮层栈（`useOverlayLayer`、`hasLockedOverlay`，外部插件 `scripts/build-plugins.mjs:60` 保持 26 项公开导出透传不变），以及 Web 宿主 6 组侧栏、严格 `workload` 6 态双主线动态发现、`/api/core/health` `runsActive` 全局活跃计数（SSE 失效刷新）、各宿主页显式加载/错误重试、插件中心分组筛选与依赖查看（含非空缓存刷新失败显式重试）、设置页 `InfoTooltip`/单调脏版本（含未配置密键退格仅取消草稿）/缓存回写、`SpotlightModal` 与 `QuitGuardModal`（`onActiveChange`）联动及 Apple 文案大清洗**（路线图卷 2 总述写“5 个”，文件清单与仓内契约明确为 4 个新组件 + 已有 `EmptyState`/`Modal` 升级，未凭空自造第 5 项）。**本分支已完成 Phase 04（`nova.provider-colab`）、Phase 05（`nova.dataset-studio`）、Phase 06（`nova.engine-headless-lora`）、Phase 07（`nova.engine-custom-script`）四线合入及 Phase 08–09（`nova.trainer-studio` 3 步向导、分层参数配置、全屏专注监控台、运行态干预、安全预览与历史续训重构）**，并已合入 **Phase 11–12 官方插件 `nova.storage-cloud`（多源云端直下、镜像加速、持久化卷缓存复用、显式写回与清理、多目标训练产物原子归档，详见 §3.5）** 以及 **Phase 14 云端模型下载、训练前免费预检（`POST /preflight`）与可选 1 步冒烟全链路打通（`trainer-studio` ↔ `storage-cloud` ↔ 双训练引擎，含 0033–0034 1 步冒烟隔离目录/标识、`__NOVA_SMOKE_RESULT__` 可验证完成记录、真实 CUDA 峰值显存采集、默认引擎 PyTorch/`BaseSDTrainProcess` 三相实证步数取证与缺挂钩 `SMOKE_UNSUPPORTED` + `disable_smoke`、`smoke_config.yaml` 恒定 `steps = 1` 与活体内核确认起点 `S` 动态 `S + 1` 续训语义、`totalSteps` 与 `executedSteps === 1` 分离、第 2 步执行前拦截 `SMOKE_EXTRA_STEPS` 与自定义脚本三态契约，详见 §3.3 第 2、7 项与 §3.6）**；`workload-comfyui`（Phase 10）、桌面 Rust 壳改动，以及独立并行分支 `workflow-automation`（Phase 13，后续合并点见 §3.3 第 5 项）不在本基线覆盖范围内。8 插件集合化与 20 阶段完整规划见 [`docs/roadmap/README.md`](./roadmap/README.md)。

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
| `contributes.navItems` | `PluginNavItem[]` | 否 | 侧边栏与总控台快捷入口：<br>- `id`：插件内唯一，禁止重复。<br>- `label`：导航标题。<br>- `path`：**必须**等于 `/p/<id>` 或以 `/p/<id>/` 开头，禁止重复。<br>- `icon`：见下方 **59 个受支持 Lucide 图标表**。<br>- `order`：整数排序值（默认 `50`，越小越靠前）。<br>- `section`：侧边栏分组，可选 `'workspace'`（工作台）、`'compute'`（云端算力）、`'assets'`（数据与资产）、`'system'`（系统）。<br>- `hiddenInSidebar`：可选布尔值（Phase 02–03 已在 `GET /api/core/plugins` 的 `navigation` 与宿主 `AppShell` 6 组侧栏中严格过滤隐藏，仍保留插件详情与路由挂载）。 |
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
   - **Phase 06 参考实现（`nova.engine-headless-lora`）**：保持 `apiVersion: "1"` 向后兼容并完整实现全部 8 项 `TrainingEngineV2Extensions`（宿主 `/api/core/capabilities` 按 `typeof e.listModelProfiles === 'function'` 动态上报 `supportsModelProfiles: true`）：
     - **声明式内置画像、原子校验导入与坏项隔离诊断（`profileCatalog.ts` + `profileDiskLoader.ts` + `legacyRecipesLoader.ts` + `profileStore.ts`）**：内置 5 套 `src/profiles/{anima,moss_image,flux1_dev,sdxl_illustrious,dit_generic}.json`（全部通过 `ModelProfileSchema`，`advancedFields` 与 `profileToTrainingRecipe` `defaultConfig` 统一使用单一权威量化字段 `quantizeMode` 且兼容旧 `recipeId` 别名 `anima-l4-24g`/`moss-image-l4-24g`/`flux1-dev-l4-24g`）；用户自定义画像原子持久化于 `${ctx.dataDir}/profiles/<id>.json`，严禁覆盖或删除内置 ID。`importProfile` 在写盘或更新内存缓存前强制完成 `ModelProfileSchema`、`getDefaultProfileQuantize` 与 `profileToTrainingRecipe` 全链路校验，非法同名导入（如无效或不受支持的默认 `quantizeMode`）直接抛错拒绝（`POST /profiles/import` 返回 HTTP `400`），绝不覆写原磁盘文件、绝不破坏内存缓存，保证当次与重启后外部配方均完好可用；热载与冷启扫描磁盘时统一复用 `readUtf8FileStrict`（先读原始 `Buffer` 再以 `new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf)` 严格解码，拒收任何非法 UTF-8 字节并产出 `invalid_utf8` 诊断，同时不误杀合法 UTF-8 字面 U+FFFD `0xEF 0xBF 0xBD` / `\uFFFD` 转义、合法中文、Emoji 与 UTF-8 BOM）；遇非法 UTF-8、损坏 JSON、非法 Schema、ID 不匹配、符号链接或无法转换为配方的非法默认量化模式时，执行单条隔离（已有有效缓存时保留最近有效版本，冷启无缓存时单条跳过）并记录结构化诊断告警（经 `ProfileStore.getDiagnostics()`、`GET /profiles` 附带 `diagnostics`、`GET /profiles/diagnostics` 及 `ctx.registerDiagnostic` 上报至宿主 `/api/core/diagnostics`），确保内置 5 份与其他有效外部配方始终可用。兼容旧版 `${ctx.dataDir}/custom-recipes.json` 时通过 `lstatSync` 与 `readUtf8FileStrict` 严格区分真 `ENOENT`（首次 `importRecipe` 正常建表、`deleteRecipe` 无副作用返回 `false`）与读错（`EIO`/`EACCES` 等）、符号链接、非常规文件、非法 UTF-8 字节、损坏 JSON、非数组根结构、重复 ID 及部分坏项/内置 ID 冲突项：异常时 `listRecipes()` 只读降级展示内置 5 份与有效外部/最近有效项并上报诊断，而 `importRecipe()`/`deleteRecipe()` 严禁以空表或旧内存缓存回写覆盖磁盘文件，一律明确抛错拒写并逐字节保留原文件，待磁盘恢复可读或修复后再导入可同时保留原有与新增配方并自动清零旧告警。
     - **统一量化校验、能力门禁与显存冲突修复（`quantizeConfig.ts` + `configValidation.ts` + `vramEstimator.ts`）**：`getDefaultProfileQuantize` 严格拒绝空串、`!supportsQuantize` 下的非 `'none'` 默认模式及不在 `quantizeModes` 支持列表的默认模式；`resolveProfileQuantize` 统一供 `toVramEstimateConfig`、`evaluateVramAndConflicts`、`applyAutoFixSafely` 与 `configCompiler.ts` 复用，在保留旧别名 `qtype` 覆盖兼容的同时杜绝双默认值相互遮蔽，使界面改选后配方、显存估算与编译 YAML 三者严格一致；对空串/非字符串、配方不支持（含 `supportsQuantize: false` 请求量化）或 `quantizeMode`/`qtype` 非默认互斥的非法选择直接抛错拒绝（`POST /vram-estimate` 返回 HTTP `400`），绝不静默回退。显存评估复用 `@nova/plugin-sdk` 的 `estimateModelProfileVram` 并叠加 `applyGcActivationAdjustment`（当 `supportsGradientCheckpointing === true && gradientCheckpointing === false` 时激活显存 `batchActivationGb` 按 `2x` 计入，与 `trainer-studio/src/vramMath.ts` 口径 100% 一致；不支持 GC 或开启 GC 时无额外增量）；当 `gpuVramGb < profile.vram.minSupportedVramGb` 时注入 `vram-below-min-supported`（`severity: 'error'`、无 `autoFixPatch`），`applyAutoFixSafely` 恒返回 `converged: false` 且 `appliedPasses: 0`，绝不提示冲突清零或修复成功；在满足最低显存门槛时，超过 `gpuVramGb - 1.0` 生成 `vram-budget-exceeded`（`warning`/`error`）与渐进 `autoFixPatch`（仅当 `supportsGradientCheckpointing === true && gradientCheckpointing === false` 时建议 `{ gradientCheckpointing: true }`，不支持 GC 时绝不给出该补丁），同步输出 5 项能力冲突（`unsupported-gradient-checkpointing`/`unsupported-te-cache`/`unsupported-mid-sampling`/`unsupported-resume`/`unsupported-quantize-te`）与 `invalid-seed` 的 `severity: 'error'`，限制最大修复轮次防死循环，并拦截 `__proto__`/`constructor`/`prototype`/`jobName`/`triggerWord`/`datasetId` 等受保护键污染。
     - **通用配置编译器与启动脚本（`configCompiler.ts` + `configValidation.ts` + `scriptBuilder.ts`）**：将 `ModelProfile` + `TrainJobSpec` + `resolvedAssetPaths` 编译为无头训练 `job_config.yaml` 与 `_run_train.sh`（legacy `buildHeadlessYamlConfig` 同步对齐）：严格区分 `gradientCheckpointing` 的能力、默认与用户显式值（`supportsGradientCheckpointing === false` 时传入 `true` 直接抛错，未传/`false` 输出 `false`；支持时尊重显式 `false`/`true`，缺省 `true`）；真实消费 `seed`（`0..2147483647` 整数含 `seed: 0`，写入 `train.seed`、`!disableSampling` 时的 `sample.seed` 以及 `buildLaunchScriptText(runCtx, spec?)` 的 `export PYTHONHASHSEED=<seed>`；未传 `undefined`/`null`/`''` 严格省略不伪造；负值/小数/超范围/空白串/非纯数字/非标类型直接抛错）；杜绝静默忽略（对不支持的 `cacheTextEmbeddings: true`、`disableSampling: false`、`resumeCheckpointPath` 非空、`quantizeTe: true`、`supportedResolutions` 越界及非法 `dtype`/`sampleEvery` 一律明确抛错，legacy 配方同步补齐 `seed`/`gradientCheckpointing`/`scheduler`/`noiseScheduler`/`sampleEvery`/`samplePrompts` 消费）；Phase 14 已在全部 5 套内置画像与全 8 资产角色（`transformer`/`unet`/`repo`/`lora_base`/`vae`/`text_encoder`/`text_encoder_2`/`auxiliary` 及 `auxiliary_*`）上加固 `resolvedAssetPaths` 真实消费与路径/键名安全校验（拒非 `/`、孤立 `/`、`..`/`.` 段、`\\`、控制字符与原型键；保留 `name_or_path`/`vae_path`/`text_encoder_path`/`text_encoder_2_path` 兼容，多主角色次项落入 `<role>_path`，`auxiliary`/`auxiliary_*` 落入 `model.auxiliary_paths` 数组），未提供时自动回退至原始 HF Repo ID（零依赖独立可运行），绝不写入明文密钥或本机绝对路径。
     - **结构化遥测解析（`telemetryParser.ts`）**：解析 `step`/`totalSteps`/`loss`/`lr`/`vramUsedGb`/`speedText`/`checkpointPath`/`samplePath`/`oomDetected`，按 `MAX_TELEMETRY_LINE_LENGTH = 262_144`（256 KiB）尾窗与有界 O(n) 路径扫描剥离 ANSI 转义并过滤日期（`2026/12/20`）与分片下载噪音（`Fetching shard 1/4` / `Loading checkpoint shards`）。
     - **隔离 1 步冒烟与实证步数取证（`smokeScriptBuilder.ts` + `smokeStepHooksPy.ts` + `scriptBuilder.ts` + `server.ts`）、优雅早停、版本回滚与 SSRF 防护**：`buildSmokeTestScript` 委托至 `smokeScriptBuilder.ts`（`server.ts` 保持 `TrainingEngine` 完全兼容并附只读能力标志 `supportsOneStepSmoke: true`、`smokeCapability: 'one_step_train'`、`supportsOneStepSmokeForSpec: () => true`，零改动 `packages/plugin-sdk`），为每次探测注入唯一 `probeId`（优先安全校验 `spec.extraConfig.__novaSmokeProbeId`，否则生成 `smoke-<run>-<8hex>`）并在独立临时目录 `SMOKE_DIR="${remoteRunDir}/.nova_smoke_${probeId}"`（`SMOKE_OUT="${SMOKE_DIR}/output"`、`SMOKE_CFG="${SMOKE_DIR}/smoke_config.yaml"`、`SMOKE_RESULT="${SMOKE_DIR}/smoke_result.json"`）内执行可核验的真实 1 步训练：
       - **第 1 个 Python 块（`buildConfigRewritePy`，执行前恒定限步）**：校验 `torch.cuda.is_available()`（零吞错），将配置标识重写为 `__nova_smoke__<safe_job>__<probeId>`、将 `training_folder` 指向 `SMOKE_OUT`、清空 Drive/Hub/自动恢复字段（`auto_resume=False`、`resume_from_checkpoint=None`），**在禁用自动恢复与空隔离目录时恒定将 `smoke_config.yaml` 中 `train["steps"]` 设为 `1`**（绝不采信文件名或外部提示预设 `S + 1`，杜绝从零初始化的训练器误跑 `S + 1` 步），并彻底禁用采样与权重保存（`disable_sampling=True`、`sample_every=999999999`、`prompts=[]`、`save_every=1000000`、`max_step_saves_to_keep=0`、`save_final=False`、`save_on_exit=False`）；
       - **第 2 个 Python 块（`buildSmokeExecPy` 内联 `smokeStepHooksPy.ts` `buildSmokeStepHooksPy()`，三相挂钩取证 + 活体内核续训回调）**：复检 CUDA、`smoke_config.yaml` `train.steps == 1`、目录不重叠及 `run.py` 存在后，**在运行 `run.py` 之前**调用 `_nova_install_smoke_hooks(torch)` 安装并核验三相 PyTorch 真实训练事件挂钩：① **可训练前向（`forwardSteps`）**：优先 `torch.nn.modules.module.register_module_forward_hook`（回退 MRO 安全包装 `torch.nn.Module.__call__`），仅在 `torch.is_grad_enabled()` 为 `True` 时计入（排除 `torch.no_grad()` 潜变量/文本编码缓存）；② **反向传播（`backwardSteps`）**：包装 `torch.Tensor.backward` 与/或 `torch.autograd.backward`（共享重入深度防双计），最外层进入时若 `optimizer_step_count >= 1` 立即抛 `_SmokeExtraStepError` 阻断第 2 步；③ **优化器更新（`optimizerSteps`）**：优先 PyTorch 2.x 全局 `register_optimizer_step_pre_hook` / `register_optimizer_step_post_hook`（回退 `Optimizer.__init__` + `Optimizer.step` + 子类跟踪与共享重入深度），在执行第 2 步更新前抛 `_SmokeExtraStepError` 硬拦截，且仅当与前向/反向成对时递增 `verified_steps`（无前向/反向的裸 `optimizer.step()` 计入 `unpaired_optimizer_steps` 必拦）。若当前 Python/PyTorch 缺少任一挂钩能力（`not hooks_ready`），立即回滚钩子、**严禁运行未受保护的 `run.py`**，写入并输出纯 ASCII JSON `__NOVA_SMOKE_RESULT__`（`kind: 'unsupported'`, `status: 'unsupported'`, `cuda: true`, `executedSteps: 0`）并 `sys.exit(3)`（编排层映射为 `SMOKE_UNSUPPORTED` + `disable_smoke`）。同时通过轻量 `sys.meta_path` 导入监视与已导入/子类补挂接入 `ai-toolkit` `BaseSDTrainProcess` / `SDTrainer` 活体回调（`load_model`/`load_weights`/`run`/`hook_train_loop`/`train_single_accumulation`）：仅在活体内核完成初始化/权重加载且首步执行**之前**确认真实整数 `self.step_num == S >= 0` 时，才动态将活体 `train_config.steps` 设为 `S + 1` 并锁定 `save_config`（`save_every = (S + 1) + 999999`、`max_step_saves_to_keep=0`、`save_final=False`、`save_on_exit=False`）与 `sample_config`，单步入口同步在第 2 步开始前拦截；
       - **零假步数与 9 项执行后断言**：执行 `torch.cuda.reset_peak_memory_stats(0)` + `time.monotonic()` + 同进程 `runpy.run_path("run.py")`，**严禁以配置计划步数、退出码 `0`、显存占用或 `__nova_smoke_executed_steps__` 假变量替代实际训练**（若脚本显式设置整数 `__nova_smoke_executed_steps__` 且与 `verified_steps` 冲突则额外判冲突失败，绝不作为绕过钩子的通过凭据）。收尾严格核验 9 项断言：未触发第 2 步拦截（触发即 `status: 'error'`、`executedSteps: attempted_steps`、`sys.exit(4)`）、`unpaired_optimizer_steps == 0`、`forward_count >= 1 && backward_count >= 1`、`optimizer_step_count == 1 && verified_steps == 1`、无冲突假变量、活体内核确认时 `kernel_end_step == kernel_start_step + 1`、`max(max_memory_allocated(0), max_memory_reserved(0)) > 0`（`peakVramSource: 'cuda_max_memory'`，严禁用 `total_memory` 冒充）、`step_duration_sec > 0` 且 `SMOKE_OUT` 零权重落盘（`savedCheckpoints === 0`）；全过才以纯 ASCII JSON 写入 `SMOKE_RESULT` 并输出 `__NOVA_SMOKE_RESULT__`（清晰区分 `startStep`、`endStep` / `totalSteps` 总步数 `S + 1` 与 `executedSteps === 1` 本次新增步数，并附 `forwardSteps`/`backwardSteps`/`optimizerSteps`/`stepEvidenceSource`），Bash 侧在 `test -s "$SMOKE_RESULT"` 通过后才输出 `[+] NOVA_SMOKE_TEST_OK`；`trap cleanup EXIT INT TERM` 先终止在途子进程再仅删除 `${SMOKE_DIR}` 与非主密钥 `smoke_secrets.env`（词法与 `-ef` inode 双重保护 `${remoteRunDir}/secrets.env`、正式 `remoteOutputDir`、Drive 目录与续训输入），确保成功/失败/取消均零污染正式产物与 P09 历史/交付；`buildGracefulStopScript` 写入 `/content/.nova_graceful_stop`、发送 `SIGUSR1` 最多等待 90s 落盘权重后再执行 `kill -TERM`/`kill -KILL`（面向 `ignoreCancel: true` 执行），并严格输出状态标记与真实退出码：进程在等待窗内自行退出输出 `NOVA_GRACEFUL_STOP_STATUS=exited_gracefully` 并 `exit 0`、超时被迫强杀输出 `NOVA_GRACEFUL_STOP_STATUS=forced_kill` 并 `exit 124`、缺失 `train.pid` 或进程不存在输出 `NOVA_GRACEFUL_STOP_STATUS=not_running` 并以非 0（`exit 2`）返回，严禁伪造 `exit 0`；`security.ts` 持久化 `lastKnownGoodRef` 支持安装失败一键回滚（`GET /version`、`POST /pin-ref`、`POST /install-result`、`POST /rollback-ref`）；`repoUrlGuard.ts`（由 `security.ts` 重导出 `validateRepoUrl`）基于 `new URL()` 仅放行公网 `https://` 仓库，严格拦截内嵌凭据（`user:pass@`）与私网/回环/链路本地/未指定/组播 IPv4 & IPv6（含 `::ffff:*`）SSRF 风险。
   - 严禁在 `buildJobFiles` 输出的文件中包含本机绝对路径或明文密钥；密钥（如 `HF_TOKEN`）应由工作负载插件通过 `0600` 临时 `secrets.env` 注入，并在启动脚本 `source` 后立即 `rm -f` 销毁。
   - **Phase 07 自定义调试脚本引擎（`nova.engine-custom-script`）标准协议与安全契约**：
     - **标准 JSONL 遥测协议（`__NOVA_TELEMETRY__`）**：任意云端训练脚本只需向 stdout 打印单行 `__NOVA_TELEMETRY__ {"step":250,"totalSteps":2000,"loss":0.0384,"lr":0.0001,"vramUsedGb":18.4,"speedText":"1.42s/it","checkpointPath":"/content/out/step_250.safetensors","samplePath":"/content/out/sample_250.png"}`（兼容 `total -> totalSteps`、`sample -> samplePath`、`checkpoint -> checkpointPath` 短字段别名与 `oomDetected: true`）。解析层（`src/protocol.ts` + `src/security.ts`）通过 `StringDecoder('utf8')` 行缓冲器实现跨块/半行/CRLF 无损拆包，对 `> 64 KiB` 超大行、截断/非法 JSON、错误字段类型、负步数/`totalSteps <= 0`、`__proto__`/`constructor`/`prototype` 污染及相对/`..` 路径穿越整行拒绝返回 `null`；非前缀行兼容 OOM 检测与用户自定义正则。
     - **ReDoS 静态防护**：`isSafeCustomRegexPattern` / `compileSafeRegex` 在构造 `RegExp` 前以线性栈扫描拒绝嵌套量词（如 `(a+)+$`、`([a-zA-Z]+)*$`）、量化分支（如 `(a|a?)+$`、`(a|aa)+$`）、反向引用、环视、过大量词上界（`> 64`）、多无界通配及超长模式（`> 256` 字符），单行正则匹配截断至 `512` 字符，确保对抗探针毫秒级返回 `null`。
     - **12 项标准环境变量、Phase 14 `resolvedAssetPaths` 注入与优雅早停协议**：`buildLaunchScript` 与 `buildSmokeTestScript` 严格通过 `shQuote` 导出 `NOVA_RUN_ID`、`NOVA_JOB_NAME`、`NOVA_DATASET_DIR`、`NOVA_OUTPUT_DIR`、`NOVA_MODELS_DIR`（已启用 `StorageCloudProvider` 时优先取显式目录或自动推导 `resolvedAssetPaths` 最长公共目录，缺席时严格降级为空串 `""` 由脚本自行下载）、`NOVA_TRIGGER_WORD`（保留 `NOVA_TRIGGER` 等 5 项向后兼容别名）、`NOVA_STEPS`、`NOVA_LR`、`NOVA_RANK`、`NOVA_RESOLUTION`、`NOVA_RESUME_PATH`（本机路径自动映射为远端安全文件名）、`NOVA_GRACEFUL_STOP_FILE`（`${remoteRunDir}/.nova_graceful_stop`；`buildCustomSmokeTestScript` 省略该早停标记变量避免冒烟阶段误触发早停拦截），并在提供合法 `spec.extraConfig.resolvedAssetPaths` 时（经 `extractResolvedAssetPaths` 严格白名单校验角色键与 `/` 绝对路径，防 `..`/`\\`/控制字符/Shell 元字符注入）同步导出 `NOVA_MODEL_PATH`（优先主权重角色 `transformer`/`unet`/`repo`/`lora_base`）与 `NOVA_ASSET_<ROLE>`（同步透传至 `POST /env-preview` 且全程脱敏），并按需通过 `shQuote` 透传可选入口/启动器配置（`NOVA_TRAIN_ENTRYPOINT`、`NOVA_DIFFUSERS_SCRIPT`、`NOVA_KOHYA_SCRIPT`、`NOVA_SD_SCRIPTS_DIR`、`NOVA_LAUNCHER_BIN`、`NOVA_BASE_MODEL`、`NOVA_PYTHON_BIN`、`NOVA_DEBUG_DIR`、`NOVA_STOP_GRACE_SEC`）。`buildLaunchScript` 写入 `${remoteRunDir}/train.pid` 并 `trap` 转发 `SIGTERM`/`SIGINT` 给真实训练子进程并回收真实退出码至 `train.exit`；`buildGracefulStopScript` 写入 `$NOVA_GRACEFUL_STOP_FILE` 并轮询等待训练进程安全退出，严格输出 `NOVA_GRACEFUL_STOP_STATUS=exited_gracefully`（`exit 0`）、超时强杀 `SIGTERM → SIGKILL` 后输出 `NOVA_GRACEFUL_STOP_STATUS=forced_kill`（`exit 124`）、或进程不存在输出 `NOVA_GRACEFUL_STOP_STATUS=not_running`（`exit 2`），绝不伪报 `exit 0`。
     - **0033 冒烟能力三态契约与防吞错（`customSmokeBuilder.ts` + `envBuilder.ts` + `builtinTemplates.ts` + `templates.ts` + `server.ts`）**：`CustomScriptTemplate` 增量支持可选 `supportsOneStepSmoke?: boolean` 与 `smokeCommand?: string`（3 套内置模板显式标注 `supportsOneStepSmoke: false`，用户任意模板默认 `false`，`validateCustomTemplate` 拒绝 `supportsOneStepSmoke: true` 却缺非空 `smokeCommand` 或 `isSimulation: true` 模拟模板声明受控 1 步）；`envBuilder.ts` 将 `buildCustomSmokeTestScript` 委托至 `customSmokeBuilder.ts` 并重导出 `resolveCustomSmokeCapability` 等符号，`server.ts` 透传已解析模板并声明 `supportsOneStepSmoke: false` / `smokeCapability: 'unsupported'` / `supportsOneStepSmokeForSpec(spec?)`（不改 `packages/plugin-sdk`）。全链路零 `except ... pass` 吞错、零 `total_memory` 冒充峰值、全部 JSON 记录采用纯 ASCII 编码兼容 `python -I -S` 与任意 locale，并严格区分三态：① **受控 1 步模板**（模板显式 `supportsOneStepSmoke: true` + `smokeCommand` 且无 `customLaunchTemplate` 覆写与非模拟，或 `extraConfig.controlledSmokeTemplate === true` + 受控命令）：在隔离目录 `${remoteRunDir}/.nova_smoke_${probeId}/output`（重叠回退 `/tmp/.nova_smoke_${probeId}`）下覆写 `NOVA_OUTPUT_DIR=$SMOKE_OUT`、`NOVA_STEPS=resumeStep+1`、`NOVA_SAVE_EVERY>=999999`、`NOVA_DISABLE_SAMPLING=1`、`NOVA_SMOKE_MODE=1`、`NOVA_SMOKE_ID=$probeId`（剔除 `NOVA_GRACEFUL_STOP_FILE`），先严检 `import torch` 与 `torch.cuda.is_available()`（缺失或 `False` 输出 `kind: 'env_check', status: 'error'` 并 `sys.exit(2)`），再执行受控命令并核实 `executedSteps === 1`、`savedCheckpoints === 0`、真实 `peakVramGb > 0`（来源限定 `cuda_max_memory | nvidia_smi_compute | measured_telemetry`）与 `stepDurationSec > 0` 后输出 `__NOVA_SMOKE_RESULT__ { kind: 'one_step_train', status: 'ok', ... }`，`trap cleanup EXIT INT TERM` 按进程组终止子进程并仅清理 `${SMOKE_DIR}` 与非主 `smoke_secrets.env`；② **不支持 1 步的默认/内置模板或任意脚本（含 `customLaunchTemplate` 覆写）**：绝不执行用户任意命令、不建正式目录，直接输出 `__NOVA_SMOKE_RESULT__ { version: 1, kind: 'unsupported', status: 'unsupported', engine: 'nova.engine-custom-script', runId, probeId, cuda: false, executedSteps: 0, reason }` 并 `sys.exit(3)`；③ **明确关闭冒烟（`enableSmokeTest: false`）**：跳过冒烟并完整保留 `buildLaunchScript` 原训练路径。
     - **内置模板真实入口执行、模拟隔离、密钥恒定脱敏与零本地执行**：内置 3 套只读标准模板——`diffusers-lora-standard`（`isSimulation: false`）与 `kohya-sd-scripts-lora`（`isSimulation: false`）通过 `subprocess.Popen` 真实调用已配置训练入口，未配置入口/文件不存在（exit `2`）、缺 `diffusers`/`accelerate` 依赖（exit `127`）或子进程非零退出时直接以非零退出码阻断，严禁硬编码完成、伪造 Loss（如 `0.042`）或 `write_bytes` 写占位权重，且仅在子进程返回 `0` 并按训练模板核实 `$NOVA_OUTPUT_DIR` 存在本轮真实新落盘/更新的非符号链接非空模型权重时才上报 `checkpointPath`（`diffusers-lora-standard` 优先识别 `pytorch_lora_weights.*`/`adapter_model.*`/`diffusion_pytorch_model.*` 与非状态 `.safetensors`，`kohya-sd-scripts-lora` 识别非状态 `.safetensors`/`.ckpt`/`.pt` 及标准模型权重；两模板均严格排除 `optimizer.bin`、`random_states_0.pt`、`scheduler.bin`、`scaler.pt`、`training_args.bin`、`rng_state*.pth`、DeepSpeed/FSDP 分片状态、嵌套状态子目录如 `*-state/`/`optimizer_states/` 及启动前历史旧模型，仅产状态文件时不输出 `checkpointPath`）；`python-debug-benchmark`（`isSimulation: true`）明确标明为模拟/调试示例，日志仅写入独立隔离目录（`$NOVA_DEBUG_DIR` 或 `$NOVA_RUN_DIR/.nova-debug-sim`，若指向或位于 `$NOVA_OUTPUT_DIR` 之内直接 exit `2` 拦截），绝不向正式产物目录写入任何文件、绝不生成伪造 `.safetensors` 权重或占位 `.png` 样图，也不上报 `checkpointPath`/`samplePath`。模板经 `GET /templates`、`POST /templates`（禁止覆盖内置 ID 返回 `409`、校验正则防 ReDoS 与 `isSimulation` 布尔类型返回 `400`、带随机后缀原子落盘）、`DELETE /templates/:id`（内置保护返回 `403`）管理；`buildJobFiles` 剔除本机路径并对 `extraConfig` 与全部字符串递归脱敏（零明文密钥落入 `0644` 的 `job_spec.json`）；`POST /env-preview` 恒定以 `'[REDACTED]'` 脱敏所有密钥字段与嵌入令牌。本插件 TS 源码严禁导入 `node:child_process`（`CHILD_PROCESS_IMPORTS=0`）或在本地执行任何未知用户脚本。

3. **数据集提供器（`ctx.registry.registerDatasetProvider(provider)`）**
   - 注册中心支持**多槽位并存**，多个数据集插件互不覆盖、各自独立启停。
   - 任何涉及文件名的路由均须校验单段文件名与 `fs.realpathSync` 目录边界，禁止穿越或暴露非媒体文件；写入 `.txt` 标注（单图 `PUT /:name/caption` 与批量写入）须经 `lstatSync` 拒绝预存符号链接/非普通文件并采用同目录临时文件 + `fsync` + `rename` 原子落盘。
   - **Phase 05 体检与炼丹联动契约（`nova.dataset-studio`）**：
     - 可选扩展方法 `getDatasetHealth?(idOrName): Promise<DatasetHealthReport | null>`（含 `totalImages`、`captionedCount`、`missingCaptionFiles`、`emptyCaptionFiles`、`captionReadErrorFiles`、`corruptedFiles`、`smallImageFiles`、`aspectBuckets`、`duplicateGroups`、`readyForTraining`、`captionCoverage`、`truncatedByDepth`、`analyzedAt`），供 `trainer-studio` 与预检直接消费；缺 `.txt`（真 `ENOENT`）及 `.trim() === ''` 纯空白合法 UTF-8 `.txt` 计入 `missingCaptionFiles`（后者同步记入 `emptyCaptionFiles`），标注读错（非 UTF-8 如 GBK / 截断 UTF-8 / `EIO` / `EACCES` / `EISDIR` / `ENOTFILE` / 软链越界等）独立归入 `captionReadErrorFiles`（不计入 `captionedCount` / `missingCaptionFiles`，令 `readyForTraining = false` 且不缓存含读错的体检快照）；目录遍历带真实路径防环与 `MAX_SCAN_DEPTH = 32` 上限，并基于目录与图片/标注纳秒级 `mtimeNs`/`ctimeNs`/体积签名缓存健康结果。
     - 公开插件路由：`GET /:name/health`（附 `X-Nova-Cache: HIT|MISS` 与 `undoAvailable`）、`GET /:name/items`（每项含 `hasCaptionFile`/`hasCaption`/`captionStatus: 'ok' | 'empty' | 'missing' | 'read_error'`/`captionEditable`/`captionError?`/`captionErrorCode?`/`width`/`height`/`format`/`aspectBucket`/`lowRes`/`corrupted`；命中缓存时即时复检 `.txt` 状态并在变更或读错时失效健康缓存，严禁将读错静默伪装为空标注）、`PUT /:name/caption`（单张保存落盘前强制调用 `readCaptionFileAtPath` 校验目标 `.txt` 当前磁盘原件，遇 `INVALID_UTF8` 返回 HTTP 422 `{ ok: false, code: 'INVALID_UTF8', error }`、遇软链/越界返回 HTTP 400 `{ ok: false, code: 'UNSAFE_SYMLINK', error }`、遇 `EIO`/`EACCES`/`EISDIR`/`ENOTFILE` 等其他读错返回 HTTP 500 `{ ok: false, code, error }`，均严禁写盘、逐字节保留原件并失效健康缓存；仅当目标为真 `ENOENT` 或合法 UTF-8（含合法 0 字节/纯空白文件与合法中文 UTF-8）时允许原子写入，返回 HTTP 200 `{ ok: true, hasCaptionFile: true, hasCaption, captionStatus: 'ok' | 'empty', captionEditable: true }`）、`POST /:name/captions/batch`（强校验 `action: 'prepend_trigger' | 'append_trigger' | 'replace' | 'create_missing'`，支持中英文逗号规范化、去重、整词替换防子串误伤、`dryRun` 前 5 条零写入预演、预检拦截越权软链；读取现有 `.txt` 先读取原始 `Buffer` 并使用 `new TextDecoder('utf-8', { fatal: true })` 严格校验无损解码，仅 `err.code === 'ENOENT'` 按无标注处理，遇任意非 UTF-8 编码（如 GBK 字节 `d6d0cec4`）或 `EIO`/`EACCES`/`EPERM`/`EISDIR` 等非 `ENOENT` 读错时在整批写入（含混合批次内合法 UTF-8 同行文件）前直接中止、零落盘、不入撤销栈，并分别返回 HTTP 422 `INVALID_UTF8` 或 HTTP 500 明确提示；写入成功后的内存撤销快照保存精确原始字节 `previousBytesBase64`（含 UTF-8 BOM/CRLF 等）与写前/写后原始字节 SHA-256 及 `afterBytesBase64`）、`POST /:name/captions/undo`（撤销前逐个读取并比对当前磁盘原始字节及 SHA-256 与批量写后版本，遇手工修改（含仅 BOM/换行字节变更）、意外新建、删除或读错时整批不写、返回 HTTP 409 冲突错误并保留快照不出栈；恢复已存在标注时校验快照原始字节 SHA-256 并直接原子写入 `Buffer.from(entry.previousBytesBase64, 'base64')` 保证 100% 逐字节无损还原，写/删落盘遇真实 I/O 失败保留未恢复快照项供重试，仅全部真实成功后才出栈）、`POST /:name/dedupe`（SHA-256 精确去重 + 同尺寸轻量像素/块指纹近似重复分组，严格只读）与 `POST /:name/ready-for-train`（发射 `dataset.ready_for_train` 事件并返回 `/p/nova.trainer-studio?dataset=<id>`，前端通过 `/api/core/plugins` 检测 `nova.trainer-studio` 活跃态以按需隐藏「用于炼丹」按钮）。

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
   - **P13（`nova.workflow-automation`）独立分支后续与 `trainer-studio` 的合并点清单（分支隔离说明）**：
     - **不覆盖声明**：Phase 08（`parallel-0026/P08`）基于 `P03 + P04-0025 + P05-0024 + P06-0025 + P07-0023` 基线演进，**未包含也未覆盖 P13（`delivery-0023/P13`）独立并行分支的代码改动**（零改动 `packages/plugin-sdk`、`packages/core`、`pnpm-lock.yaml`，亦未引入 `plugins/workflow-automation` 或用 P13 旧版单文件 `trainer-studio` 覆盖 P08 重构代码）。
     - **P08 已预留的无耦合发现与界面挂点**：`nova.trainer-studio` 通过 `ctx.registry.listWorkflowPorts().length > 0` 动态探测已启用自动化插件并在 `GET /catalog` 返回 `hasWorkflowAutomation: boolean`；前端 Step 3 仅在 `hasWorkflowAutomation === true` 时展示 `加入队列` / `批量对比实验` 次级入口，缺席时自动隐藏且零报错。
     - **后续合入 P13 时的 5 项合并点清单**（对照 `outputs/delivery-0023/P13/p13-delta-from-0016.md`）：
       1. **SDK 与微内核公共端口契约合并**：将 P13 新增于 `packages/plugin-sdk/src/{workflow.ts, plugin.ts}` 与 `packages/core/src/{registry/capabilityRegistry.ts, plugins/pluginManager.ts}` 的可选 `TrainingWorkloadPort`（`startTraining(payload, { idempotencyKey?, expectedAccountId? })`、`cancelTraining(runId, { stopSession? })`、`findRunByIdempotencyKey(key)`）与 `registerTrainingWorkload` / `getTrainingWorkload` / `listTrainingWorkloads` 合并进主干，保持旧插件与 P03–P08 契约测试零回退。
       2. **`trainer-studio` 服务端入口适配（严禁覆盖回退 P08 模块化拆分）**：P13 原在旧单文件 `plugins/trainer-studio/src/server.ts`（937L）中增补的 `startTrainingInternal` / `cancelTrainingInternal`、`_idempotencyKey` 查重（内存 + 在途 + `ctx.runs.listRuns`）、`expectedAccountId` 会话归属校验与重启重附着账号核验、以及注册 `ctx.registry.registerTrainingWorkload(...)`，合入时须**直接接入 P08 拆解后的 `trainRunner.ts` + `validator.ts` 同源校验管线**（保证自动化调度提交的训练载荷同样经受 `POST /estimate` 参数/量化/低显存硬冲突校验与 `extraConfig` 完整透传），确保每个业务源码文件保持 `<= 300` 行。
       3. **G4 保卡守卫统一收口**：P13 独立新增 `plugins/trainer-studio/src/sessionReleaseGuard.ts`（`isProtectedG4Session` / `evaluateCatchSessionRelease` / `createG4GuardedProvider`），而 P08 已在 `policy.ts` / `trainRunner.ts`（配合 P04-0025 算力层 `G4_AUTO_RELEASE_PROTECTED`）落实 G4 失败与完训零自动释放保护；合入时须统一 G4 识别口径（覆盖 `G4` / `RTX PRO 6000` 大小写变体且不误伤 `L4`/`T4`/`A100`/`H100`/`G40`）并收口为单一无重复守卫。
       4. **前端 Step 3 自动化入口实连**：合入 `plugins/workflow-automation` 后，将 Step 3 预留的 `加入队列` / `批量对比实验` 按钮对接至 `/api/plugins/nova.workflow-automation/queue` 与 `/grid-enqueue`（直接复用前端 `buildStartTrainRequest` 载荷与 `datasetId`/`engineId`），或带参跳转至自动化队列页。
       5. **工作区包、锁文件与契约测试同步**：合入 `plugins/workflow-automation/` 新工作区包与 P13 补测（`apps/server/tests/p02-discovery-api.test.ts`、`packages/core/tests/p02-plugin-grouping.test.ts`、`packages/plugin-sdk/tests/sdk.test.ts`），经标准 `pnpm install` 更新 `pnpm-lock.yaml` 并跑通全量 `pnpm verify`。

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

7. **炼丹主线工作负载重构（Phase 08–09 & Phase 14 · `nova.trainer-studio`，向导、全屏专注监控台与预检/底模直下/冒烟闭环）**
   - **清单与模块边界**：保持 `apiVersion: "1"`、`category: "workload"`、`contributes.group: "training"`，侧边栏标签精简为 `炼丹`；Phase 08 删除旧版 `plugins/trainer-studio/src/TrainerInspector.tsx`，**Phase 09 正式删除旧版 `plugins/trainer-studio/src/TrainerRunPanel.tsx`**，Phase 14 增量拆分预检、底模下载与 1 步冒烟模块。全部源码单文件严格 `<= 300` 行、`0 any`、纯 LF 无 BOM、零跨插件源码 `import`（前端零 `setInterval` 单 SSE、零 `zod` 打包进 `client.mjs`）：
     - 后端模块：`src/safetensorsCheck.ts`、`src/artifactPolicy.ts`、`src/driveSync.ts`、`src/fieldGuards.ts`、`src/requestSchemas.ts`、`src/vramMath.ts`、`src/validator.ts`、`src/yamlParser.ts`、`src/urlGuard.ts`、`src/profileImport.ts`、`src/datasetHealth.ts`、`src/preflightTypes.ts`、`src/preflightAuth.ts`、`src/preflightDataset.ts`、`src/preflightVram.ts`、`src/preflightDisk.ts`、`src/preflight.ts`、`src/assetPrep.ts`、`src/assetDownloadProgress.ts`、`src/smokeRecordParser.ts`、`src/smokeTest.ts`、`src/catalogRoutes.ts`、`src/trainLaunch.ts`、`src/trainRunner.ts`、`src/policy.ts`、`src/monitor.ts`、`src/monitorTelemetry.ts`、`src/monitorSamples.ts`、`src/monitorFinish.ts`、`src/sampleRoutes.ts`、`src/runIntervention.ts`、`src/runHistory.ts`、`src/server.ts`。
     - 前端模块：`src/client.tsx`、`src/ui/wizardModels.ts`、`src/ui/wizardTypes.ts`、`src/ui/useTrainerWizard.ts`、`src/ui/Step1DatasetModel.tsx`、`src/ui/Step2ParamsPanel.tsx`、`src/ui/AdvancedParamsDrawer.tsx`、`src/ui/Step3ComputeLaunch.tsx`、`src/ui/ProfileImportModal.tsx`、`src/ui/monitorTypes.ts`、`src/ui/useTrainerMonitor.ts`、`src/ui/FocusMonitor.tsx`、`src/ui/PreflightDownloadBanner.tsx`、`src/ui/SampleGallery.tsx`、`src/ui/RunHistoryDrawer.tsx`。
   - **3 步向导、6 项核心参数与 4 分组高级抽屉（Phase 08）**：
     - 双模式视图：无活跃训练任务时展示 `@nova/ui` `StepWizard`（`1. 数据与模型` → `2. 参数` → `3. 算力与启动`），主标题仅留 `炼丹`（零冗长副标题，参数解释统一收进 `InfoTooltip`）；有活跃训练时切换至全屏专注监控台 `FocusMonitor` 并支持顶栏与「历史记录」抽屉无缝互切。
     - **Step 1（`Step1DatasetModel.tsx`）**：聚合全部已启用训练引擎、扁平 `ModelProfile`、用户自定义预设与旧配方卡片；展示数据集图片数/缺标注/损坏或读错/建议分辨率健康徽章（`hasDatasetProvider === false` 时显示轻提示与跳转插件中心链接）；提供「导入画像」弹窗与自定义画像/预设删除按钮；自动监听 URL `?dataset=<id>`（`search`/`hash`/`popstate`/`hashchange`）与 SSE `dataset.ready_for_train` 自动选中数据集。
     - **Step 2（`Step2ParamsPanel.tsx` + `AdvancedParamsDrawer.tsx`）**：首屏严格直显 **6 项核心参数**（1. 任务名称 `jobName`、2. 触发词 `triggerWord`、3. 总步数 `steps`、4. LoRA Rank `loraRank`、5. 学习率 `learningRate`、6. 分辨率 `resolution` 胶囊选择器）+ `@nova/ui` `VramBudgetBar` + 冲突告警列表（仅当 `conflict.autoFixPatch` 存在时显示「一键修复」按钮；低显存硬错误绝不渲染假修复按钮、仅给换卡指引）+「存为预设」弹窗 + 右上「高级参数」抽屉按钮。`AdvancedParamsDrawer` 基于 `InspectorDrawer` 按 4 分组披露：`训练核心`（`batchSize` / `gradAccum` / `optimizer` / `scheduler` / `dtype` / `seed`）、`显存与量化`（`quantizeMode` / `cacheTextEmbeddings` / `gradientCheckpointing`）、`采样与保存`（`saveEvery` / `disableSampling` / `sampleEvery` / `samplePrompts`）与 `断点与底模覆写`（`resumeCheckpointPath`、`modelNameOrPath`、去重后的引擎 `advancedFields`）。任一参数变更后 250ms 防抖调用 `POST /estimate`（应用 `autoFixPatch` 后立即重算）。
     - **Step 3（`Step3ComputeLaunch.tsx`）**：顶部 3 枚紧凑 `tabular-nums` 数字胶囊展示 `预估显存` / `预估耗时` / `预估 CU`；提供算力插件/显卡/复用会话/最小显存/A100 高显存选择；仅在 `hasStorageCloud === true` 时展示「底模下载源」（云端缓存与镜像源开关）；收尾动作区在 `G4` 或复用会话下强制禁用「完训自动停卡」，仅在 `supportsStorageMount === true` 时展示 Drive 备份选项；存在任意 `severity === 'error'` 冲突或缺少算力/数据集/引擎时禁用「启动训练」并给简短原因；仅在 `hasWorkflowAutomation === true` 时展示 `加入队列` / `批量对比实验` 次级按钮。
   - **前后端唯一真源 REST 契约与共享纯函数（基路径 `/api/plugins/nova.trainer-studio`）**：
     - `GET /catalog`（`200`）：返回 `{ engines, profiles, datasets, providers, presets, hasDatasetProvider, hasStorageCloud, hasWorkflowAutomation, datasetManagePath, gpuTiers, smokeSeenProfileIds }`（`smokeSeenProfileIds` 供前端对支持受控 1 步冒烟的新 Profile 首次默认开启探测；每个 `engines[]` 与 `profiles[]` 项均附只读能力探测产出的 `supportsOneStepSmoke: boolean` 与可选 `smokeUnsupportedReason?: string`），无数据集提供器时 `hasDatasetProvider: false`、`datasets: []`；对不支持 `listModelProfiles` 的旧引擎自动经 `recipeToSyntheticProfile` 合成兼容画像。
     - `POST /estimate`（`200` / `400` / `404`）：接受 `{ engineId, profileId?, recipeId?, hardware, gpuVramGb?, highMem?, config? }`，按显存表（`T4: 15`, `L4: 22.5`, `G4: 96`, `A100: 40` / `highMem: true` 时 `80`, `H100: 80`, `V5E1: 16`, `V6E1: 32`, `CPU: 0`）并对齐 `estimateModelProfileVram` 与 `engine.estimateVramGb` 返回 `{ estimatedVramGb, gpuVramGb, estimatedDurationMin, estimatedCu, vramSegments, conflicts, autoFixPatch?, resolvedConfig }`：
       - **低显存硬错误绝不给假修复**：当 `gpuVramGb < profile.vram.minSupportedVramGb` 或即使降至最低安全配置（支持量化 + TE 缓存 + `batchSize=1` + 最小支持分辨率 + `loraRank <= 8`）仍 `estimatedVramGb > gpuVramGb` 时，注入 `vram-hardware-insufficient`（`severity: 'error'`）并严格压制全部 `conflict.autoFixPatch` 与顶层 `autoFixPatch` 为 `undefined`。
       - **合法自动修复前后一致**：凡附带 `autoFixPatch` 的冲突均经 `evaluateTrainingEstimate` 二次重算验证（含关量化 + 大 batch 复合超限），确保应用补丁后消除对应冲突且不超显存，并剔除 `jobName` / `triggerWord` / `datasetId` 与 `__proto__` / `constructor` / `prototype` 等受保护键。
     - `POST /start`（`200` / `400` / `409`）：与前端 `src/ui/wizardTypes.ts` 导出的共享纯函数（`createDefaultWizardState`、`applyProfileDefaultsRespectingDirty`、`applyRecipeDefaultsRespectingDirty`、`applyAutoFixPatch`、`buildEstimateRequest`、`buildStartTrainRequest`、`pruneUnsupportedDirtyFields`）100% 同源对齐（零测试补字段）；切换画像自动重置目标画像不支持的能力开关并保留未冲突脏字段（含 `seed: 0`），高级抽屉对不支持的量化/TE 缓存/梯度检查点/中途采样/断点续训显式禁用并标明中文原因、对负值/小数/超范围种子即时提示错误且不截断不丢弃；`reuseSession` 命中实况会话时自动按实际会话硬件与 `gpuName` 执行显存校验及 G4 保护；显存硬上限强制按 `resolveGpuVramGb(hardware, { highMem })` 计算（严拒外部伪造高 `gpuVramGb` 绕过低显存拦截，仅允许向下收紧），并与引擎 `vramEstimator.ts` 同步在支持且关闭 `gradientCheckpointing` 时按 `2x` 计入激活显存；全参数与能力校验覆盖顶层与 `extraConfig`（`batchSize` `1..16`、`gradAccum` `1..64`、`loraRank` `4..256`、`learningRate` `(0, 1]`、`steps` `50..50000`、`saveEvery` `1..steps`、`resolution`、`sampleEvery` `1..50000`、`seed` `0..2147483647` 含 `seed: 0` 保留与未填省略，以及 `unsupported-gradient-checkpointing`/`unsupported-te-cache`/`unsupported-mid-sampling`/`unsupported-resume`/`unsupported-quantize-te` 全部按 `severity: 'error'` 输出合法 `autoFixPatch` 并在低显存硬错误时压制）；抢锁与 `provider.acquire` 前严格以 `400` 拦截无算力插件、缺少目录传输、禁用/未知引擎、未知配方、无数据集/空数据集、不支持或不存在的 `resumeCheckpointPath` 与任一 `severity === 'error'` 冲突（`acquire === 0`）；完整透传核心与高级参数至 `spec.extraConfig`（保留 `seed: 0` 与 `gradientCheckpointing: false`，未设 `seed` 时清理残余空值，剔除空 `modelNameOrPath` 与旧 `qtype`），确保真实 `engine-headless-lora`（P06）与 `engine-custom-script`（P07）直接编出与估算 100% 一致的 `job_config.yaml` 与 `_run_train.sh`。
     - `POST /profiles/import` & `DELETE /profiles/:id`：接受 `{ engineId?, raw?, content?, profile? }`、直接 `ModelProfile` JSON 对象或原始 JSON/YAML 文本；`yamlParser.ts` 以零外部新依赖支持映射/序列/内联数组与对象/引号/数字/布尔/注释，严拒锚点 `&`、别名 `*`、合并键 `<<`、标签 `!`、Tab、畸形缩进、重复键、畸形单/双引号标量与键名、孤立 UTF-16 代理项、原型污染键与非法 UTF-8；经 `ModelProfileSchema`、安全 ID、内置 ID 冲突与 `urlGuard.ts`（仅放行公网 `https://`、拦截私网/回环 IPv4 & IPv6 与内网域名 SSRF）校验后委托 `engine.importModelProfile`；`DELETE /profiles/:id` 严格拦截内置画像返回 `400`。
     - `GET /presets`、`POST /presets`、`DELETE /presets/:id`：用户自定义参数预设严格 UTF-8 原子持久化至 `${ctx.dataDir}/user-presets.json`，磁盘损坏时只读降级保留原件；保留 `POST /recipes/import`、`POST /engines/:engineId/check-update`、`POST /confirm-drive`、`POST /cancel` 兼容。
   - **全屏专注监控台、运行态干预、安全采样预览与历史续训契约（Phase 09）**：
     - **结构化遥测、二进制完整性校验、独立 Drive 最终落盘刷新核验与零破坏 P02 兼容（`safetensorsCheck.ts` + `artifactPolicy.ts` + `driveSync.ts` + `monitor.ts` + `monitorTelemetry.ts` + `monitorSamples.ts` + `monitorFinish.ts`）**：保留 `monitorRemoteAndFinish` / `ActiveRunControl`（增量扩展可选 `resumeInputFingerprint?: WeightFingerprint`）既有字段、Python `POLL_WRAPPER_RE` 分块包装与每轮 1 次 `updateRun` 契约，零破坏宿主 `apps/server/tests/p02-monitor-*.test.ts`；消费 `engine.parseTelemetryLine`（回退 `parseLogLine`）采集 `step`/`totalSteps`/`loss`/`lr`/`vramUsedGb`/`speedText`/`checkpointPath`/`samplePath`/`oomDetected`，严格成对采集 Loss 并在 200 点上限裁剪（断线/重附着不失点）；对 `train.checkpoint.saved`（按 `remotePath`）与 `train.sample.ready`（按 `(runId, remotePath)`）严格去重；发现新样本图时经 `downloadAndRegisterSample` 异步安全下载至 `${ctx.dataDir}/previews/<safeRunId>/<safeFile>`（临时文件写完校验非软链非空且 `realpathSync` 受限再原子重命名，0 字节或下载失败删除临时文件且不发假事件）。独立模块 `safetensorsCheck.ts` 仅用 `fs.openSync`/`fs.fstatSync`/有界 `fs.readSync` 读取前 8B 小端头长度与 JSON 头（绝不把整份大模型读进内存，且设最大头长防 OOM），严格校验非软链、非空、合法 JSON 对象、`__metadata__`、至少 1 个张量、16 种合法 dtype×shape 字节数、非重叠 `data_offsets` 与精确文件长度 `8n + headerLen + maxEnd === fileSize`（拦截空文件、短头、超大声明头、无张量、截断与尾部脏字节），并导出紧凑 Bash 校验片段 `buildBashSafetensorsCheckSnippet()` 供远端/模拟 Drive 复用。`artifactPolicy.ts` 作为单源共享策略（由 `monitorFinish.ts` 重导出 `parseWeightStep` 保兼容），新增 `corrupt_safetensors` 与 `corrupt_archive`（拦截断/缺失 EOCD 的 PyTorch ZIP `.pt`/`.ckpt`），兼容完整 `.safetensors`/`.ckpt` 与合法 `.pt` 模型权重（如 `case_300.pt`/`lora_model.pt`/`adapter_model.pt`），彻底拦截截断/损坏模型、优化器/调度器/缩放器/RNG/训练状态/元状态/临时文件/排除目录（含对 PyTorch ZIP 归档的有界纯优化器内容识别），并导出单源 `buildBashArtifactFilterSnippet()` 确保 TS 与 Bash 过滤 100% 同口径；`engine-custom-script` 将续训输入隔离至 `${remoteRunDir}/resume` 脱离输出树，`trainLaunch.ts` 与 `trainRunner.ts` 在 `POST /start` 抢卡前用 `validateResumeCheckpointFile` 拒收截断/损坏 `.safetensors`、损坏归档、非模型、软链或 0 字节 `resumeCheckpointPath`（`400`），上传续训输入前采集 `WeightFingerprint` 写入 `ctrl.resumeInputFingerprint` 与 `run.config.__novaResumeInputFingerprint`（跨 `reattach` 持久恢复，并由 `runHistory.ts` 严格剥离），按任务 ID 物理隔离本地与 Drive 产物目录（`<outputRoot>/<safeJobName>__<runId>` 并记录 `run.config.localOutputDir`，绝不删改历史目录原件），并均传入 `requireVerifiedRecovery: true`；`monitor.ts` 15m 增量备份与收尾链路均彻底移除 `cp -u`/`cp -ru`，且早停态绝不把 `exitCode === 143`（SIGTERM）、`137`（SIGKILL）、`124`（超时）或缺失 `train.exit`（`null`）当成功跳过核验；独立模块 `driveSync.ts`（`buildDriveSyncScript` + `syncOutputsToDrive`，返回 `{ syncedDrive, driveWeights, failureReason?, readbackVerified?, flushFailed?, skippedCorruptCount? }`）零 `cp -u`/`cp -ru`，在复制前与读回后复用 `buildBashSafetensorsCheckSnippet()` 拦截截断/损坏 `.safetensors`（混合目录跳过截断文件、仅交付完整合法模型），经临时文件原子强覆盖（`cp -f` + `mv -f`）+ `sync` + 逐字节 `cmp -s` 与目标 SHA-256 读回校验输出 `NOVA_DRIVE_VERIFIED:<sha256>:<size>:<rel>`（免疫同大小但目标 `mtime` 更新的陈旧文件）；复用会话仅执行 `sync`（输出 `NOVA_DRIVE_FLUSH_SKIPPED_REUSED`，绝不对复用卡强制卸载），普通会话执行 `drive.flush_and_unmount()` 时绝不吞错——任何刷新异常输出 `NOVA_DRIVE_FLUSH_FAILED:<err>` 并以非 0 终止、严禁输出 `NOVA_DRIVE_SYNCED`，精确区分「读回一致」与「最终落盘刷新失败」；`monitorFinish.ts` 在严格模式下经 `artifactPolicy.ts`、下载前后 SHA-256 快照比对与 `resolveResumeInputFingerprint` / `isUnchangedResumeInput` 仅承认本次新产出/变更的完整有效模型权重（混合存在完整与截断文件时仅交付完整文件，彻底拦截截断/损坏模型、日志/`metrics.json`/优化器与训练状态/0 字节/软链逃逸/本地未更新旧权重/无论改名与否的原封未动续训输入，目录缺失一律判失败），优雅早停 `filterVerifiedWeights` 强制核验当前步完整有效模型权重（拒绝低于当前步数的旧步权重、截断当前步或早停前既有无步数检查点）；按实际可恢复副本确认交付与自动释放——双副本均成功则同时落盘 `localOutputPath` 与 `driveOutputPath`；仅本机成功而 Drive 同步/刷新失败则置 `completed`、`localOutputPath` 有值、`driveOutputPath: undefined` 并明确反馈以本机副本为准；仅 Drive 成功且最终落盘刷新通过则置 `completed`、`localOutputPath: undefined`、`driveOutputPath` 有值并反馈以 Drive 副本为准；上述有效交付方发射 `train.artifact.delivered` 并按 `shouldAutoStopAfterFinish()` 停卡（严保 `G4`/`RTX PRO 6000` 与复用卡零释放）；若本地与 Drive 均无任何可确认的完整有效模型副本，一律置 `failed`、`autoStopped: false`、`localOutputPath: undefined`、`driveOutputPath: undefined`、**零 `provider.release()`**、禁发 `train.artifact.delivered` 并清晰写明本地与 Drive 各自失败及保卡原因（不传 `requireVerifiedRecovery: true` 且非早停的旧 P02 直调保持原行为）。
     - **安全样本预览路由（`sampleRoutes.ts`）**：`GET /runs/:id/samples/:file` 严格校验 `runId` 归属 `ctx.pluginId` 且安全单段、`file` 严格单段无 `/`/`\\`/`..`/空字节/`%` 且扩展名仅 `.png`/`.jpg`/`.jpeg`/`.webp`（拦截 `.svg`/`.html`/`.txt` 等），经 `lstatSync` + `fs.realpathSync` 严格限定于 `${ctx.dataDir}/previews/<runId>`（拦截软链与 Windows Junction 逃逸），缺图或 0 字节返回 `404`，正常返回二进制 Buffer + 正确 `Content-Type` + `X-Content-Type-Options: nosniff`。
     - **训练干预路由（`runIntervention.ts`，命令已发与权重已保存分离）**：
       - `POST /runs/:id/graceful-stop`：仅 `run.status === 'running'` 且有活跃 `ctrl`/`session` 放行；并发重复点击或与强停竞态返回 `409`；引擎未实现 `buildGracefulStopScript` 返回 `400`（绝不降级盲停卡）；发起时记录 `gracefulStopStep` 与 `preGracefulCheckpoints` 快照，以 `{ timeoutMs: 120_000, ignoreCancel: true }` 执行 `engine.buildGracefulStopScript(runCtx)` 并严格解析退出码与 `NOVA_GRACEFUL_STOP_STATUS=`：超时或 `exitCode === 124` / `forced_kill` 置 `gracefulStopOutcome = 'forced_kill'` 并返 `504`、缺失进程 `not_running` / 非 0 退出 / `ok === false` 返 `502`，均立即置 `failed`、`autoStopped: false`、零释放云卡、绝不报已保存或完成；仅当远端自行退出（`exited_gracefully` 且 `exitCode === 0`）时返 `200`，且响应、日志与前端弹窗/toast 均诚实提示「已发送优雅早停指令，等待进程落盘并核验当前步权重」，最终是否保存成功完全交由 `monitorFinish.ts` 严格核验落盘当前步非空权重定夺。
       - `POST /runs/:id/sample-now`：载荷 `{ prompt?: string }`（校验字符串类型、上限 1000 字符与禁控制字符，非法返 `400`）；仅 `run.status === 'running'`、有活跃会话、非早停/中止中（否则 `409`）、引擎实现 `buildOnDemandSampleScript` 且当前 `ModelProfile.capabilities.supportsMidSampling !== false`（否则 `400`）放行；并发 `ctrl.sampleInFlight` 返 `409`；执行 `engine.buildOnDemandSampleScript(runCtx, prompt)`，若输出含样本路径则复用 `downloadAndRegisterSample` 安全入库并返 `sample`/`previewUrl`。
       - `POST /cancel`（兼容原路径并挂别名 `POST /runs/:id/cancel`）：保留 `kill -TERM` + `ignoreCancel: true`；在 `gracefulStopInFlight` / 已 `cancelling` / 已终态返回 `409` 防竞态；若用户传 `stopSession: true` 但命中受保护的 `G4`/`RTX PRO 6000` 或复用会话，强制保留云卡（`stopSessionRequested: false`、`sessionProtected: true`、`protectedReason: 'protected_gpu' | 'reused_session'`），并在 `monitorFinish.ts` 同步兜底禁释且对 `provider.release()` 异常如实记 `autoStopped: false` 不吞错。
     - **历史记录、按任务隔离归属核验、参数复现与断点续训路由（`runHistory.ts`）**：
       - `GET /runs/history`（可选 `?limit=50`）：返回 `{ ok: true, runs }`，每条附 `run`、`localOutputPath`、`localOutputExists`、`latestCheckpoint`、`canResume`、`resumeBlockedReason?`、`supportsResume`、`supportsMidSampling`、`supportsGracefulStop`、`sampleCount` 与 `lossHistory`。
       - `POST /runs/:id/resume`（可选 `{ mode?: 'resume' | 'reproduce' }`）与 `GET /runs/:id/reproduce`：绝不合并或回退扫描当前输出根下的同名目录 `<outputRoot>/<safeJobName>`；仅扫描任务自身明确记录的专属目录（`run.metrics?.localOutputPath`，或缺失时仅当 `run.config?.localOutputDir` 显式携带本任务 `run.id` 且含真实非空产出），未记录专属目录（如失败无产物任务或归属不明历史记录）返回 `localOutputPath: null, canResume: false` 且续训返 `400`；在全量训练历史（`limit: 200`）中检测到多条不同任务记录规范化后完全相同的非隔离产物目录时判定归属不明，禁止自动续训（`canResume: false`，`POST /runs/:id/resume` 返 `400`）且绝不删改历史原件；复用 `artifactPolicy.ts` + `safetensorsCheck.ts` 安全扫描完整有效模型权重（支持完整 `.safetensors`/`.ckpt`/合法 `.pt` 模型，自动跳过截断/损坏高步权重改选完整低步模型；若目录仅存截断或损坏模型则置 `canResume: false`、以 `resumeBlockedReason` 明确提示「本地产物目录中的模型文件已截断或损坏，无法自动续训」且 `/resume` 返 `400`；同时跳过优化器与训练状态文件、纯优化器归档、排除目录、未变更续训输入原件、0 字节与软链逃逸），数值步数均可解析时优先按 `step` 降序选中最高步数权重（免疫文件复制/同步导致的 `mtimeMs` 颠倒），同步数或无步数再按 `mtimeMs` 与文件名排序；不支持续训或无有效非空模型权重返 `400`；`wizardPatch` 严格剥离内部指纹键并逐字段保真 **`seed: 0`**、**`gradientCheckpointing: false`**、**`cacheTextEmbeddings: false`**、**`disableSampling: false`**、**`autoStopOnFinish: false`**、`quantizeMode` 与 `extraConfig`；复现模式严格不含 `resumeCheckpointPath`。
     - **全屏专注监控台前端（`FocusMonitor.tsx` + `SampleGallery.tsx` + `RunHistoryDrawer.tsx` + `useTrainerMonitor.ts` + `monitorTypes.ts`）**：顶部 6 节点推进条（`抢卡 → 预检 → 下载 → 安装 → 训练 → 交付`）、4 枚 `tabular-nums` 指标胶囊、响应式双栏主区（1280×800 双栏 / 800×720 单栏零溢出）、左侧 `MetricSparkline` Loss 曲线（200 点）+ 按步分组并支持放大双步对比与缺图降级占位的 `SampleGallery`、右侧默认 8 行折叠终端日志、失败态完整换行展示截断/损坏或 Drive 刷新失败等产物核验失败原因与「云卡已保留，未自动释放」保卡标识（失败态绝不渲染交付横幅；完成态 `artifact-banner` 按实际可恢复副本明确标注「本机副本」「Drive 副本」或「本机 + Drive 双副本」，不展示已失败的 Drive 路径，并在本机成功但 Drive 刷新失败时醒目提示以本机副本为准）、分层操作钮（`立即采样`、`优雅早停` 二次确认弹窗与 toast 诚实提示已发指令等待落盘核验当前步权重、`强制停止` 二次确认弹窗区分留卡/停卡及 G4/复用卡保护提示）、保留 `awaiting_auth` Drive 授权横幅；`RunHistoryDrawer` 支持按 `runId` 隔离日志/样本切换查看历史任务、直显合法可续训模型权重文件名（含 `.pt` 模型与步数）并清晰标示截断/损坏模型、非模型状态/未变更续训输入/归属不明/无专属目录禁续训提示、一键「复现参数」与「从最新权重续训」（经 `applyRunConfigToWizardState` 完整保真 `seed: 0` 与全部显式关闭开关），全程单条 SSE 零轮询、零 `setInterval`、零 `zod` 进前端。
   - **P04–P07 联动与 G4/早停/零丢数据保护**：完整保留 `policy.ts` 中的 `shouldAutoStopAfterFinish()`、`isDownloadNonEmpty()`、取消时 `kill -TERM` `ignoreCancel: true` 与重启重附着；新增 `isProtectedGpu(hardware, gpuName)`（同步识别 `G4` 与 `RTX PRO 6000` 别名）与 `shouldReleaseOnPrelaunchFailure()`，对 `G4` 实例无论启动前/中失败、强停、早停还是训练完成均严禁自动释放或自动停卡（与 P04-0025 算力层 `G4_AUTO_RELEASE_PROTECTED` 双重保险）。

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
> **阶段边界**：Phase 03 已完成 `@nova/ui` 新组件、已有控件升级与 Web 宿主页面文案清洗（详见 §4.2 / §4.5）；**Phase 04 已完成 `nova.provider-colab` 无感算力池独立重构**（保持 `apiVersion: "1"` 零破坏既有发现/清单测试与 `/api/control/*` 10 条透传路由）：新增 `accountRouter.ts`（`selectBestAccount` fail-closed 过滤 `balanceCu === null`/`!Number.isFinite`/`usageStale`/`<= minBalanceCu`/并发上限/412（10m）与 503（2m）冷却窗，支持 `stickyPreferred` 与 `AccountCooldownTracker`）、`proxyDisplay.ts`/`proxyProbe.ts`/`proxySubprocess.ts` 模块化拆解与 `WslProxyBridge` 单飞锁（合并 `forceProbe: true` 防双启）+ 10s 窗口有界退避自愈（`1s -> 2s -> 4s`，`reportNetworkFailure`、异常退出/连续上游失败自动重探 Windows 代理端口并保持 P02 脱敏零泄露、`stop()` 清理全部定时器与子进程）、`provisioner.ts`/`provisionerOps.ts`/`provisionerGuards.ts`/`allocErrorClassify.ts`/`pendingReconcile.ts`/`provisionerPostAlloc.ts`/`pendingAllocStore.ts`/`ledger.ts`/`server.ts` 修复同账号未传 `reuseSession` 重名覆盖漏计费（409 拦截与账本防覆盖双保险、异账号隔离）、严格按每会话账号状态文件核实新端点归属（禁止单凭 `before/after` 差集认领或释放并发无关端点/多端点；当分配命令返回非明确拒绝错误如超时、`ETIMEDOUT`/`ECONNRESET`/网络断开/进程中断/`408`/`500`/`502`/`504` 或未知 stderr 时，即使首次远端列表查询返回 `{ ok: true, assignments: [] }` 且状态文件暂无新端点仍判受理未知 `unknown_outcome`，与查询失败 `!before.ok || !after.ok` 一律立即挂起且绝不重试，在独立 `pendingAllocations` 持久化 `accountId`/`idempotencyKey`/`sessionName`/`hardware`/`endpoint: knownEp ?? null` 并兼容最小 mock 账本，刷新可通过 `UsageTracker.refreshAll()` / `reconcilePendingAllocations()` 核对延迟出现的实例而不误删不误停，未核清前同键/同名重交与跨重启均禁另开/释放/重启/停卡；严格按实际下发 `runWslScript` 时点区分取消：提交前取消（入口、前置校验、额度刷新、`ensurePatched`、`allocationGate`、`before` 查询及 `slotLock.acquireRead` 后下发前最后瞬间）不发请求、不留锁并抛 `开卡已取消`；一旦已下发且非明确拒绝（含提交后取消、超时、首次远端列表暂空或 `runWslScript` 抛出异常）即使 `signal.aborted === true` 仍判受理未知并持久化待核记录（可及则补读状态文件端点，并发刷新与迟到端点原地合并且不复活已清记录），零释放、零停卡、零重试；明确服务端拒绝如 HTTP `400`/`401`/`403`/`412`/`429`/`503`/配额不足/无可用 GPU/账号被拒且无新增端点时（即使伴随取消）不留锁、同键可重交；`runWslScript` 返回成功但收尾取消时 G4 保卡留待核，普通非 G4 卡及时释放已确认归属实例防空烧费（释放失败则降级留待核））、G4 连接后遇探针失败/超时/取消严禁主动释放、重启或停卡且仍记住已分配 G4（同键/同名重交与跨重启未核清前一律拒开新卡、零释放/停卡，无关 `idempotencyKey` 与正常 `control` 同卡复用不受影响）、提供方 `ComputeProvider.release()` 增加 G4 与延迟待核清 G4 自动释放硬保护（导出 `createColabComputeProvider`、`isProtectedG4ReleaseSession`、`G4ReleaseProtectedError` / `G4_AUTO_RELEASE_PROTECTED`，拦截针对 G4 及未知端点待核清 G4 的自动 `release()` 并记录告警通知、零调用 `stopSession`，保留普通非 G4 卡费用保护与人工手动停卡路由 `POST /stop`）、HTTP 503 在 `autoRetry: true` 时可按排队策略重试而在 `autoRetry: false` 时严格只申请 1 次不重试、跨账号同 `idempotencyKey` 重放按归属账号严格核对身份与活跃账号（禁止拼接异账号邮箱，未核准正确账号时以错误/409 拒绝复用与新开卡，普通同账号复用正常）、开卡前身份/余额 fail-closed 预检、`AbortSignal` 可立即中断孤儿核查、无活跃隧道冲突时的单轮 `autoSwitchAccount` 切号接力（`attemptedAccountIds` 防环路），以及 `driver.ts`/`server.ts` 新增 `selectBestAccountForTier(tier)`、`GET /pool-summary`（`{ ready, totalBalanceCu, burnRatePerHour, activeSessionsCount, proxyMode, activeAccountEmail, ... }`）与 `POST /accounts/auto-select`（有活跃隧道默认返回 409 冲突保护），前端同步落地 Apple 极简双层结构（`TopbarWidget` 消费 `/pool-summary`、`SetupChecklist` 就绪隐身与单行异常条、`GuardDefaultsTab` 3 组折叠 + `InfoTooltip`、`SessionsTab` 零 `setInterval`）。**Phase 05（`nova.dataset-studio`）、Phase 06（`nova.engine-headless-lora`）、Phase 07（`nova.engine-custom-script`）、Phase 08–09（`nova.trainer-studio` 3 步向导、全屏专注监控台、运行态干预、安全预览与历史续训重构，详见 §3.3 第 2、3、7 项）、Phase 11–12（`nova.storage-cloud`，详见 §3.5）与 Phase 14（训练前免费预检、云端底模直下/缓存命中/降级与可选 1 步冒烟闭环，详见 §3.6）均已合入本基线**；`workload-comfyui`（Phase 10）、桌面 Rust 壳改动与独立分支 `workflow-automation`（Phase 13，后续合并点见 §3.3 第 5 项）属后续或独立阶段。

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
- **P02 前端兼容边界**：`src/client.tsx` 与 `src/CacheTab.tsx`（展示缓存总占用、启用/挂载/写回状态徽章、最近命中时间、逐项二次确认「清理缓存」及下载 `缓存命中` 绿色徽章）仅从 `@nova/plugin-sdk` 与 `./types.js` 做 `import type`（避免把 `zod` 或 `node:*` 打入浏览器包 `dist/client.mjs`），且仅使用 P02 `scripts/build-plugins.mjs` 公开导出的 22 个 `@nova/ui` 组件与 59 个 `lucide-react` 图标（在 Phase 03 扩展至 26 项 `@nova/ui` 公开导出后仍 100% 向后兼容）。

### 3.6 Phase 14 云端模型下载、训练前预检与 1 步冒烟流水线（`trainer-studio` ↔ `storage-cloud` ↔ 双训练引擎）

Phase 14 在零改动 `@nova/plugin-sdk` / `@nova/core` / `apps/server` 的前提下，完全通过 `ctx.registry`、`ctx.events` 与 `ctx.runs` 将 `nova.trainer-studio`、`nova.storage-cloud` 与双训练引擎（`nova.engine-headless-lora` / `nova.engine-custom-script`）串联为生产级训练启动闭环：

1. **共享类型契约（`plugins/trainer-studio/src/preflightTypes.ts`，纯 `import type` 与纯常量，前后端共用）**：
   - 导出 0033 完成记录常量 `SMOKE_RESULT_PREFIX = '__NOVA_SMOKE_RESULT__'` 与内部探测 ID 键 `INTERNAL_SMOKE_PROBE_ID_KEY = '__novaSmokeProbeId'`；
   - 定义 `PreflightActionKind`（`'open_settings_hf' | 'open_settings_civitai' | 'open_dataset' | 'apply_autofix' | 'open_plugins' | 'switch_gpu' | 'disable_smoke'`）、`PreflightActionHint`、`TrainerPreflightCheckItem`、`TrainerPreflightReport`、`SmokeCompletionKind`（`'one_step_train' | 'env_check' | 'unsupported'`）、`SmokeCompletionStatus`（`'ok' | 'error' | 'unsupported'`）、`SmokePeakVramSource`（`'cuda_max_memory' | 'nvidia_smi_compute' | 'measured_telemetry' | 'total_memory' | 'unknown'`）、`SmokeStepEvidenceSource`（`'pytorch_hooks' | 'ai_toolkit_hooks' | 'ai_toolkit_and_pytorch_hooks' | 'controlled_script'`）、`SmokeCompletionRecord`（0034 增量可选字段 `totalSteps`、`forwardSteps`、`backwardSteps`、`optimizerSteps`、`stepEvidenceSource`）、`SmokeTestResult`（含 0033–0034 增量可选字段 `executedSteps`、`startStep`、`endStep`、`totalSteps`、`stepEvidenceSource`、`probeId`、`unsupported`、`code`、`peakVramSource`、`isolatedOutputDir`、`action`）、`AssetPrepSummary`、`DownloadBannerState`、`PreflightDiskSummary`、`PreflightRouteResponse` 与 `TrainerPreflightRunMetrics`（供 `ctx.runs.updateRun` 持久化 `preflightReport` / `preflightAction` / `downloadProgress` / `downloadSummary` / `smokeSummary`）。
2. **5 项预检原阈值与零 CU 浪费门禁**：
   | 检查项 | 模块 | 执行阶段 | 阻断条件（`severity: 'error', ok: false`） | 警告条件（`severity: 'warning', ok: true`） |
   | --- | --- | --- | --- | --- |
   | `token` | `preflightAuth.ts` | 本机抢卡前 | 底模含 `requiresAuth: true`（跳过 `local_path`）且 `storageProvider.checkSourceAccess`（`8_000ms` 超时 + `AbortSignal`，空 Token 省略不覆盖私有配置）返回 401/403/未授权/缺凭据，或缺 `storageProvider` 且缺 Token（附 `open_settings_hf` / `open_settings_civitai`） | 网络超时/不可达无法预判，或缺 `storageProvider` 但已填 Token |
   | `dataset` | `preflightDataset.ts` | 本机抢卡前 | 0 张有效图片，或损坏图占比严格 `> 20%`（按 `dataset-studio` 实测口径 `totalImages` 已含坏图：`validImages = max(0, totalImages - corruptedCount)`、`corruptRatio = corruptedCount / max(totalImages, corruptedCount)`，`20.0%` 为警告、`> 20%` 如 `2/9` / `201/1000` 阻断，附 `open_dataset`） | 缺 `.txt` 标注、空标注、标注读错、短边 `< 512px` 或 `0 < 损坏图占比 <= 20%` |
   | `vram` | `preflightVram.ts` | 本机 + 开卡后实测 | 估算显存 `> 实卡可用显存` 或低于 `minSupportedVramGb`（开卡后优先经 `nvidia-smi` 实测总显存、回退 `session.vramMib / 1024`，可解时附 `apply_autofix`，否则 `switch_gpu`） | 估算显存严格 `> 实卡可用显存 × 0.92` 且 `<= 实卡可用显存` |
   | `disk` | `preflightDisk.ts` | 本机 + 开卡后 `/content` | 本机输出目录可用空间 `< 512 MiB`（`fs.statfsSync` 向上追溯父目录）；云端 `/content` 剩余空间 `< Math.ceil(sum(remoteAssets.approxBytes) * 1.4) + 6 GiB`（`df -PB1` 回退 `df -kP`，不足直接阻断下载与训练） | 本机 `< 2 GiB` 或无法读取；云端 `/content` `< 20 GiB` 或 mock 无法解析（明确 `ENOSPC` 仍阻断） |
   | `smoke` | `preflight.ts` + `smokeRecordParser.ts` + `smokeTest.ts` | 本机抢卡前能力预判 + 云端 `installing` 后（可选） | 本机抢卡前：启用 `enableSmokeTest: true` 但目标引擎/模板不支持受控 1 步冒烟（`SMOKE_UNSUPPORTED` + `disable_smoke`，0 CU 浪费）；云端实跑：默认引擎缺 PyTorch 挂钩能力（`SMOKE_UNSUPPORTED` + `disable_smoke`）、`CUDA out of memory`/`OutOfMemoryError`（产出能力自洽低显存 `autoFixPatch`）、`ImportError`/`ModuleNotFoundError`、Traceback、超时、非零退出，以及 0033–0034 全部 10 项 fail-closed 记录违规（`SMOKE_RECORD_MISSING`/`TRUNCATED`/`CONTRADICTORY`/`UNSUPPORTED`/`ENV_OR_ZERO_STEP`/`SMOKE_EXTRA_STEPS`/`REPORTED_ERROR`/`EXPIRED`/`METRICS_INVALID`/`ISOLATION_VIOLATION`） | 实测步耗时 `> 2.5×` 预估步耗时（不阻断训练） |
   - 全链路内置凭据脱敏（`redactSecretText` / `sanitizeDownloadText` / `redactSmokeText`），覆盖 `hf_`、`civitai_`、`ms_`、`ghp_`、`sk-`、`Bearer`、`Basic`、`Authorization`、URL 凭据与查询参数，严禁任何真实 Token 落入 HTTP 响应、`/preflight`、`/logs`、SSE 或持久化 `run.metrics`。
3. **免费预检路由与完整启动状态机（`preflight.ts` + `server.ts` + `trainRunner.ts` + `trainLaunch.ts` + `catalogRoutes.ts` + `requestSchemas.ts`）**：
   - **`POST /api/plugins/nova.trainer-studio/preflight`**：零费用预检路由，聚合 `token` + `dataset` + `vram(预估)` + `local disk` + 非显存参数冲突 + 冒烟能力校验（通过只读无副作用 `resolveEngineSmokeSupport(engine, opts?)` 探测，零硬编码插件 ID；当 `enableSmokeTest === true` 且目标引擎/模板不支持受控 1 步冒烟时直接产出 `id: 'smoke', phase: 'pre_acquire', ok: false, severity: 'error', code: 'SMOKE_UNSUPPORTED'` + `{ kind: 'disable_smoke', label: '关闭冒烟并重试' }`，0 CU 浪费提前告知；非布尔 `enableSmokeTest` 返回 `400`），返回 `{ ok: true, report, estimate }`（含 `blockingCheck` 与 `autoFixPatch`），**绝不调用 `provider.acquire`**。
   - **防重入、三态冒烟开关解析与状态顺序**：`POST /start` 入口剥离调用方注入的 `__novaSmokeProbeId`（同步覆盖 `mergeStartConfigForEstimate` 与 `STRIPPED_EXTRA_KEYS`）并执行并发重入锁（并发请求或活跃任务中返回 `409`）；对 `enableSmokeTest` 执行严格三态解析——显式 `true` 必入冒烟校验（不支持引擎在抢卡前即返 `400` + `SMOKE_UNSUPPORTED` + `disable_smoke`，不静默跳过）、显式 `false` 平滑跳过冒烟直走原训练路径、未传时支持受控 1 步冒烟的引擎按 `smokeSeenProfileIds` 首次默认 `true` / 不支持引擎默认 `false`；随后在 `acquireGlobalGrabLock` / `provider.acquire` 前强制执行免费 `runPreAcquirePreflight`（阻断即返 `400` 并附 `preflightReport`/`action`/`autoFixPatch`，`acquireCalls === 0`）；初始入库 `status: 'preflight'`，随后严格按序推进 `preflight` → `grabbing` → `mounting`（仅 `useDrive && mountStorage`）→ 开卡后云端 `preflight`（实测 `vram` + `/content` `disk`，不足时零下载/上传/安装/冒烟/启动）→ `downloading` → `uploading` → `installing` → 可选 1 步 `smoke`（`trainLaunch.ts` 传入 `formalOutputDir: remoteOutputDir`、`driveOutputDir` 与隔离 `smoke_secrets.env`，以 `if (!smokeRes.ok)` 统一阻断全部失败与 `executed: false, unsupported: true` 态，绝不启动正式训练，且仅在 `smokeRes.executed && smokeRes.ok && smokeRes.executedSteps === 1` 时调用 `markProfileSmokeSeen`）→ `running` → `finishing`。每阶段入口与异步返回后严格复查 `ctrl.cancelled || ctrl.abort.signal.aborted`，取消后零后续执行且不落 `smokeSeen`；完整保留 P09 交付校验、Drive 刷新失败拦截、G4/`RTX PRO 6000`/复用卡绝对零释放（同步核验 `session?.reused || body.reuseSession` 与 `isProtectedGpu`）及 `kill -TERM` `ignoreCancel: true`。
4. **底模并发下载、缓存命中、缺席降级与双引擎真实消费（`assetPrep.ts` + `assetDownloadProgress.ts`）**：
   - **`nova.storage-cloud` 启用时**：过滤 `local_path` 后调用 `storage.ensureAssetsOnSession({ session, assets, remoteTargetDir: '/content/models/' + sanitizeProfileId(profile.id), preferMirror, useRemoteCache, hfToken, civitaiToken, signal, onProgress })`；`createAssetDownloadTracker` 按 200ms 尾沿节流聚合多资产并发字节、速率与缓存命中状态，更新 `ctx.runs.updateRun`（`downloadProgress`、`downloadSummary`、`message`）并发射带 `runId` 的 `storage.download.progress` SSE 事件，文案严格遵循卷 6 §5：`底模下载 · 14.2 / 23.8 GB · 385 MB/s` 或 `底模缓存命中 · 0.8s 就绪`。严格校验 `resolvedPaths`（以 `/` 开头、禁止 `..`/`.` 段/`\\`/盘符/控制字符/Shell 元字符/`%2e%2e`/原型键/缺失角色），损坏缓存或非法路径即报错阻断；合法路径写入 `spec.extraConfig.resolvedAssetPaths` 供双引擎真实消费（`engine-headless-lora/src/configCompiler.ts` 全 5 套画像与 8 角色 YAML 落盘；`engine-custom-script/src/envBuilder.ts` 导出 `NOVA_MODELS_DIR`/`NOVA_MODEL_PATH`/`NOVA_ASSET_<ROLE>`）。
   - **`nova.storage-cloud` 缺席或无远端资产时**：`ensureTrainingAssets` 返回 `{ ok: true, skipped: true, skippedReason, resolvedPaths: {}, cacheHits: 0, ... }`，不切 `downloading`、不发假进度事件、零报错平滑进入 `installing`，由训练引擎按原始模型源拉取。
5. **1 步冒烟隔离目录/标识、实证步数取证、续训语义与可验证 `__NOVA_SMOKE_RESULT__` 契约（0033–0034 升级）**：
   - **可验证完成记录协议与 10 项强判定铁律（`smokeRecordParser.ts` + `smokeTest.ts`）**：每次启用冒烟时，`executeCloudSmokeTest` 生成唯一 `probeId`（`smoke-<12hex>`）并仅写入克隆副本 `smokeSpec.extraConfig.__novaSmokeProbeId`（严禁污染调用方 `remoteSpec`）；执行完成后由 `parseAndVerifySmokeCompletion` 扫描 `stdout`/`stderr` 中全部 `__NOVA_SMOKE_RESULT__ {...}` 行，全引擎统一要求 `kind === 'one_step_train'` 且 `status === 'ok'` 时 `executedSteps === 1`（严禁 `0`/非整数/`>= 2` 放行），严格执行 10 项 fail-closed 判定码：
     - `SMOKE_RECORD_MISSING`：空日志、仅含旧版 `[+] NOVA_SMOKE_TEST_OK` 标记或仅 stderr 出现而 stdout 缺失有效记录，严禁仅凭进程 `exitCode === 0` 放行；
     - `SMOKE_RECORD_TRUNCATED`：截断/损坏 JSON、同行拼接多记录或缺少必填信封字段（如 `engine`）；
     - `SMOKE_RECORD_CONTRADICTORY`：多条记录任意字段冲突，或 `status === 'ok'` 与 OOM/ImportError/Traceback/失败标记/`missingModule`/步数倒挂（`endStep < startStep` 或 `endStep - startStep !== 1`）/`totalSteps` 非法或与 `endStep`/`startStep + executedSteps` 冲突/阶段计数非非负整数矛盾，或 `status !== 'ok'` 却输出 `NOVA_SMOKE_TEST_OK`；
     - `SMOKE_UNSUPPORTED`：`kind === 'unsupported'` 或 `status === 'unsupported'`（涵盖默认引擎运行期缺 PyTorch 挂钩能力 `exitCode: 3` 与不支持 1 步的自定义脚本），或引擎缺 `buildSmokeTestScript`/返回空脚本，一律返回 `{ ok: false, executed: false, unsupported: true, executedSteps: 0, probeId, code: 'SMOKE_UNSUPPORTED', detail, action: { kind: 'disable_smoke', label: '关闭冒烟并重试' } }`，绝不静默放行；
     - `SMOKE_EXTRA_STEPS`：全引擎检测到 `executedSteps >= 2`、`optimizerSteps >= 2` 或运行期第 2 步在执行前被拦截（`exitCode: 4`），严格返回 `ok: false, executed: true, code: 'SMOKE_EXTRA_STEPS'`，绝不标 `smokeSeen`、绝不启动正式训练；
     - `SMOKE_ENV_OR_ZERO_STEP`：`kind === 'env_check'`、`cuda !== true`、`executedSteps` 非整数 `1`（`< 1` 或非整数）、`stepEvidenceSource` 为禁用/非法来源（拒绝 `planned_steps`/`exit_code`/`vram_only`/`wrapper_assumed`/`filename_hint`/`unknown` 等）、阶段计数未达标（`forwardSteps < 1`/`backwardSteps < 1`/`optimizerSteps !== 1`），以及**默认引擎（`nova.engine-headless-lora`）在 `status === 'ok'` 时缺失真实钩子证据**（强制要求 `stepEvidenceSource ∈ {'pytorch_hooks', 'ai_toolkit_hooks', 'ai_toolkit_and_pytorch_hooks'}` 且 `forwardSteps >= 1 && backwardSteps >= 1 && optimizerSteps === 1`，拒绝缺省或 `controlled_script`）；
     - `SMOKE_REPORTED_ERROR`：记录显式上报 `status: 'error'`；
     - `SMOKE_RECORD_EXPIRED`：`runId !== expectedRunId` 或 `probeId !== expectedProbeId`，阻断过期/串任务/伪造记录（且不向返回对象泄露任何伪造元数据）；
     - `SMOKE_METRICS_INVALID`：`peakVramSource === 'total_memory'`、非法来源、未知来源撞当前 `gpuTotalVramGb`（`<= 0.05 GB` 容差）、`peakVramGb <= 0` 或超合理上限、`stepDurationSec <= 0`；
     - `SMOKE_ISOLATION_VIOLATION`：`savedCheckpoints !== 0`（冒烟禁止落盘正式权重）或 `isolatedOutputDir` 规范化后与 `formalOutputDir`/`driveOutputDir` 相等或互含。
     - `smokeTest.ts` 在通过与非过期失败分支透传 `startStep`/`endStep`/`totalSteps`/`stepEvidenceSource`，在 `smokeResultToCheckItem` `metrics` 中同步支持 `totalSteps`，保留 OOM 低显存自洽 `buildLowVramSmokeAutoFix`（`apply_autofix`/`switch_gpu`）、`ImportError` 缺失模块提取、`> 2.5×` 慢步警告、取消中断检查与全链路 `redactSmokeText` 脱敏（零密钥/零 Traceback 泄露）。
   - **默认引擎实证步数取证、续训语义与隔离保护（`engine-headless-lora/src/{smokeScriptBuilder.ts,smokeStepHooksPy.ts}`）**：
     - 隔离目录 `SMOKE_DIR="${remoteRunDir}/.nova_smoke_${probeId}"`（`output`/`smoke_config.yaml`/`smoke_result.json`）、配置名 `__nova_smoke__<safe_job>__<probeId>`、`training_folder = SMOKE_OUT`、清空 Drive/Hub/自动恢复字段（`auto_resume=False`、`resume_from_checkpoint=None`），禁用采样与保存（`save_every=1000000`、`max_step_saves_to_keep=0`、`save_final=False`、`save_on_exit=False`、`disable_sampling=True`、`sample_every=999999999`、`prompts=[]`）；
     - **实证取证与防伪造**：执行 `run.py` 前通过 `smokeStepHooksPy.ts` 安装并验证三相 PyTorch 钩子（`nn.Module` 仅 `is_grad_enabled()` 为真的可训练前向 + `Tensor.backward`/`autograd.backward` 反向 + `Optimizer` step 钩子）并挂接 `ai-toolkit` `BaseSDTrainProcess`/`SDTrainer` 活体回调；**严禁以配置计划步数、退出码、显存占用或 `__nova_smoke_executed_steps__` 假变量替代实际训练**（`__nova_smoke_executed_steps__` 仅作冲突检测、不可充当通过凭据）；缺少任一挂钩能力时直接输出 `kind: 'unsupported', status: 'unsupported'` 并 `sys.exit(3)`（绝不执行未受保护 `run.py`），编排层返回 `SMOKE_UNSUPPORTED` + `disable_smoke`；
     - **续训语义与执行前第 2 步拦截**：`smoke_config.yaml` 在禁用自动恢复与空隔离目录时**恒定 `steps = 1`**（绝不采信文件名或外部提示设为 `S + 1`，确保从零初始化的训练器无论原任务续训起点为 `8`、`50000` 或不可靠文件名 `fake_step_99999.safetensors` 均最多仅跑 `1` 步）；仅当活体内核 `BaseSDTrainProcess`/`SDTrainer` 在初始化/加载权重后、首步执行前确认真实整数 `self.step_num == S` 时，才将活体 `train_config.steps` 动态设为 `S + 1`（同步锁定 `save_config`/`sample_config`）并在结束后核验 `step_num == S + 1`；清晰区分 `totalSteps`（训练总步数 `S + 1`，无续训为 `1`）与 `executedSteps`（本次新增步数，恒须为 `1`）；第 2 步在反向传播、优化器更新或单步入口执行前抛出 `_SmokeExtraStepError` 硬拦截并 `sys.exit(4)`（映射 `SMOKE_EXTRA_STEPS`）；
     - 实测 `cuda_max_memory` 峰值 `peakVramGb > 0`（严禁用 `total_memory` 冒充）、`stepDurationSec > 0`、零权重落盘并通过 `test -s "$SMOKE_RESULT"` 校验后输出 `[+] NOVA_SMOKE_TEST_OK`；`trap cleanup EXIT INT TERM` 仅删 `${SMOKE_DIR}` 与非主密钥 `smoke_secrets.env`（词法 + `-ef` 双重保护主 `secrets.env`、正式输出、Drive 与续训输入），确保成功/失败/取消均不污染正式产物与 P09 历史/交付。
   - **自定义脚本三态契约（`engine-custom-script/src/customSmokeBuilder.ts`）**：① **受控 1 步**：显式声明 `supportsOneStepSmoke: true` + `smokeCommand`（或 `extraConfig.controlledSmokeTemplate: true`），隔离目录 `${remoteRunDir}/.nova_smoke_${probeId}/output` 严检 `torch` 与 `torch.cuda.is_available()` 零吞错，仅实跑 1 步（`executedSteps === 1`）且采集真实 `peakVramGb > 0` 与 `stepDurationSec > 0`、零权重落盘后输出合法 `__NOVA_SMOKE_RESULT__`；② **不支持显式阻断**：默认/内置模板、模拟模板与任意 `customLaunchTemplate` 绝不当 1 步任务执行，显式输出 `kind: 'unsupported', status: 'unsupported'` 并 `sys.exit(3)`，开启冒烟时由 `/preflight` 与运行期双层以 `SMOKE_UNSUPPORTED` + `disable_smoke` 阻断；③ **关闭走原路径**：用户明确设 `enableSmokeTest: false` 后跳过冒烟，完整执行 `buildLaunchScript` 原训练路径。
   - **默认首跑策略、前端极简交互与单 SSE 恢复（`Step3ComputeLaunch.tsx` + `PreflightDownloadBanner.tsx` + `FocusMonitor.tsx` + `useTrainerWizard.ts` + `useTrainerMonitor.ts` + `client.tsx`）**：`preflight.ts` 在 `${ctx.dataDir}/smoke-seen-profiles.json` 原子持久化已核验通过 1 步冒烟的 Profile ID 并由 `GET /catalog` 返回 `smokeSeenProfileIds` 与引擎/画像 `supportsOneStepSmoke`；前端仅在目标引擎/画像支持受控 1 步且未测过时默认开启 `enableSmokeTest: true`，不支持或已测过默认 `false`，且冒烟失败/多步违规/不支持绝不误标已测，页面刷新重载 `/catalog` 后准确保持待重试状态。Step 3 在不支持受控 1 步的引擎/模板旁清晰展示「不支持 1 步冒烟」提示胶囊，并保留「启动前免费预检」按钮与紧凑预检清单；预检失败弹窗（`preflight-error-modal`）与专注监控台 `PreflightDownloadBanner.tsx`（`hasPreflightOrSmokeFailure` 覆盖所有 `!smoke.ok` 含 `executed: false, unsupported: true` 与 `SMOKE_EXTRA_STEPS`，缺省不支持兜底文案泛化为「当前引擎或脚本不支持受控 1 步冒烟，请关闭冒烟探测后重试」）仅展示 1 句脱敏中文原因 + 1 个直达修复按钮（`去填写 HF_TOKEN` / `去填写 Civitai Token` / `前往检查数据集` / `自动开启低显存策略` / `切换更高显存显卡` / `关闭冒烟并重试`；点击 `disable_smoke` 立即切关 `enableSmokeTest`、清错并回到 Step 3 供重试）；监控台 `isVerifiedSmokePass` 严格收紧为 `smoke.executed && smoke.ok && !smoke.unsupported && smoke.code !== 'SMOKE_EXTRA_STEPS' && steps === 1`（绝不对 0 步或 `>= 2` 步渲染 `1步冒烟通过`），仅在合法 1 步通过后渲染 `1步冒烟通过` 与实测峰值显存/步耗时胶囊，并在 `downloading` 阶段仅渲染 1 条组合进度条（`role="progressbar"`）与绿色 `缓存命中` 徽章（缺 `storage-cloud` 跳过时平滑隐藏）；`useTrainerMonitor.ts` 订阅单条 SSE `storage.download.progress`（按 `ev.runId` 过滤与二次脱敏），刷新/断线重连后从 `run.metrics` 与 `/logs` 无缝恢复，前端保持 `0 zod`、`0 setInterval` 与 100% `HOST_ICONS` 白名单。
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
- **`@nova/ui`（插件公开 26 项导出：既有 22 项 + Phase 03 新增 4 项）**：`Button`, `Card`, `CardHeader`, `CardTitle`, `CardContent`, `Badge`, `StatusDot`, `Input`, `PathPickerInput`, `Textarea`, `Select`, `Switch`, `SegmentedControl`, `Tabs`, `InspectorDrawer`, `Modal`, `EmptyState`, `TerminalLog`, `MetricCard`, `SchemaForm`, `ProgressBar`, `cn`, **`MetricSparkline`**, **`VramBudgetBar`**, **`StepWizard`**, **`InfoTooltip`**（仓内构建脚本 `scripts/build-plugins.mjs:60` 与外部插件 shim 保持上述 26 项具名导出不变；宿主 `apps/web/src/lib/pluginHost.tsx` 经 `import * as ui from '@nova/ui'` 整体挂载至 `globalThis.__NOVA_HOST__.ui`，另由 `@nova/ui` 导出供宿主壳使用的内部浮层栈工具 `useOverlayLayer` 与 `hasLockedOverlay`；旧插件仅引用原 22 项即可零修改向后兼容）。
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

### 4.5 `@nova/ui` v2 新增组件、升级控件与宿主界面规范（Phase 03）

> **契约核实说明**：路线图卷 2 总述写“5 个”，明确文件清单与仓内契约仅包含以下 **4 个新增组件** 与既有 `EmptyState`/`Modal`/`SchemaForm` 升级，未新建第 5 个无契约组件。全部新组件均采用**纯 SVG / 轻量交互实现（零第三方图表库）**、双主题 `--nova-*` CSS 变量与数字 `tabular-nums`，并通过 `globalThis.__NOVA_HOST__.ui` 及 `scripts/build-plugins.mjs:60` 向内置与外部热装插件透传（向后兼容旧插件）。

| 组件 / 升级项 | 关键导出与 Props | 核心边界与无障碍行为 |
| --- | --- | --- |
| `MetricSparkline` | `MetricSparklinePoint`、`MetricSparklineProps`（`points`, `height?`, `accentColor?`, `valueFormatter?`, `emptyText?`, `className?`） | 过滤非有限点并按 `x` 升序排列；空态显示 `emptyText`（默认 `'暂无数据'`），单点/恒定值/同 `x` 零 `NaN` 除零；`ResizeObserver` 随空态→非空自动绑定；鼠标悬停与焦点态 `ArrowLeft`/`ArrowRight`/`Home`/`End` 切换读数并钳位下标；SSR 安全 |
| `VramBudgetBar` | `VramBudgetSegment`、`VramBudgetBarProps`（`estimatedGb`, `capacityGb`, `segments?`, `className?`） | `<= 85%` 正常、`> 85%` 警告（琥珀）、`> 100%` 或 `capacityGb <= 0` / `Infinity` 超限（红）并显示超限差额徽章；条宽严格钳位 `<= 100%`；`NaN`/负值/负段安全归零；`role="meter"`、`aria-valuemin`/`valuemax`/`valuenow`/`valuetext` |
| `StepWizard` | `StepWizardStatus`、`StepWizardItem`、`StepWizardProps`（`steps`, `activeStep`, `onStepChange?`, `allowJumpForward?`, `className?`） | 纯 SVG 完成/警示/错误状态徽标；支持已完成回点与 `allowJumpForward` 未来步门控；`steps=[]` 安全返回 `null`，越界/`NaN` 下标钳位；`aria-current="step"` 与 `ArrowLeft`/`ArrowRight`/`Home`/`End` 焦点切换 |
| `InfoTooltip` | `InfoTooltipProps`（`content`, `label?`, `side?`, `className?`） | 纯 SVG `?` 按钮（`aria-expanded`/`aria-describedby`/`role="tooltip"`）；支持 hover、focus/blur、点击固定与点外关闭；捕获阶段 `Escape` 尊重 IME（忽略 `isComposing` / `keyCode === 229`），调用 `preventDefault()` + `stopPropagation()` + `stopImmediatePropagation()` 先关闭气泡而不穿透误关外层浮层（`Modal`/`InspectorDrawer`/`SpotlightModal`）；外层定位盒按 `margin` 钳位至视口 `[8, clientWidth-8]`；空内容返回 `null` |
| `EmptyState`（升级） | 保持 `{ title, description?, action? }` 不变 | 副文统一单行截断（`w-full max-w-md truncate`）并附 `title={description}` 悬浮保留全文 |
| `Modal` / `InspectorDrawer` / 统一浮层栈（升级） | `ModalProps` 新增可选 `closeDisabled?`、`onConfirm?`、`confirmDisabled?`；`@nova/ui` 另为宿主壳导出 `useOverlayLayer`、`hasLockedOverlay`（`OverlayLayerOptions`） | `Modal`、`InspectorDrawer`、`SpotlightModal` 与 `QuitGuardModal`（经 `Modal`）共用模块级浮层栈：仅栈顶浮层独占键盘事件，跳过 `defaultPrevented`/IME（`isComposing`/`keyCode === 229`）；`Tab`/`Shift+Tab`（无修饰键）将焦点限制在当前栈顶容器内循环，关闭时恢复开启前焦点（若下层浮层仍在则优先回到下层栈顶或其内原焦点）；`closeDisabled={true}` 将栈顶标记为 `locked`，拦截 `Escape`（`preventDefault`/`stopPropagation`）、`Enter`（`stopPropagation`）、遮罩点击与关闭按钮防向下穿透；`Modal` 仅在传入 `onConfirm && !closeDisabled && !confirmDisabled` 时响应 `Enter`，且忽略 `repeat`/修饰键与输入/按钮/气泡焦点 |
| `SchemaForm`（升级） | `SchemaFormProps` 新增可选 `savedValues?: Record<string, unknown>`、`errors?: Record<string, string>` | 传入 `savedValues` 时按受控模式明确区分已保存（`'__REDACTED__'`）、草稿与待清除（`pendingClear`）边界：清除成功（宿主更新 `savedValues` 后）归位为未配置，不残留撤销按钮或伪造已保存态；清除失败（`savedValues` 仍为 `'__REDACTED__'`）保留待清除意图供重试或「撤销清除」；普通清空非待清除密键时回填 `'__REDACTED__'`，绝不覆写已保存密钥。任意 `secret: true` 字段（即使 `type` 为 `'textarea'`/`'text'`/`'path'`/`'folder'`）一律渲染为 `type="password"`、`autoComplete="off"` 掩码输入框防止明文回显；`secret`/`number`/`text` 输入控件始终固定包裹于 `<div className="flex items-center gap-2 min-w-0">{inp}{tail \|\| null}</div>` 中，不随 `清除`/`撤销清除` 或单位胶囊显隐切换父节点类型（且避免空字符串产生多余文本节点），确保键入已保存密钥首字或跨态切换时不重挂载 `<input>`、不丢失焦点。`field.description` 与数字字段括号说明迁入 `<InfoTooltip>`；`type: 'number'` 拆分尾部括号单位为右侧双主题胶囊（不改 `field.key` 与存储值）；`errors` 渲染 `role="alert"` 并联动 `aria-invalid`/`aria-describedby`；`Button`/`Switch`/`PathPickerInput` 防窄窗折行 |

**Phase 03 Web 宿主界面与 Apple 文案纪律**（由 `apps/web/src/lib/hostDiscovery.ts` 提供纯函数，全程 `HOST_PLUGIN_ID_HARDCODES=0`、单条 SSE 零轮询）：
- **`AppShell`（6 组侧栏）**：按 `SIDEBAR_GROUP_ORDER`（`training` 炼丹 / `comfyui` ComfyUI / `storage` 模型与存储 / `compute` 算力 / `automation` 自动化 / `system` 系统）收拢活跃插件，严格剔除 `hiddenInSidebar === true` 且不渲染空组标题；全插件停用时固定保留「总控台」「插件」「设置」；底部状态链接区分 `pluginsError`（`加载失败`）、`pluginsLoading`（`加载中`）与活跃数；`PluginRoutePage` 同步区分清单加载中与连接失败（带「重试连接」）；视口 `< 900px` 自动收起为 `56px` 图标轨并保留切换按钮。
- **`DashboardPage`（严格 `workload` 6 态双主线与全局健康计数）**：`resolveMainTracks` 严格只识别 `category === 'workload'` 主线插件（`MainTrackStatus` 6 态：`'active' | 'hidden' | 'no-nav' | 'disabled' | 'error' | 'missing'`），同组 `utility`、`training-engine`、`dataset` 插件绝不冒充主线入口或提升异常；全部 5 种非 `active` 态统一导流至 `/plugins?group=training` 或 `/plugins?group=comfyui`。全局「活跃任务」计数改读 `/api/core/health` 的 `runsActive`（`queryKey: ['runs', 'health']`，复用既有 `EventStreamProvider` 在 `run.updated` 与重连时按 `['runs']` 前缀失效，零轮询），`/api/core/runs?limit=20` 仅用于最近任务明细与首条活跃标题提示；`health`（含非合法非负安全整数响应）、`capabilities`、`runs`、`plugins` 的加载与错误均显式展示 `加载中...` / `加载失败`（插件错误卡片提供重试），不再伪装为 `未安装` / `未启用` / `暂无活跃任务`。顶部提供算力/存储/自动化状态胶囊；漫游纯只读零写入，`InspectorDrawer` 在 `lossHistory` 含有效点时条件渲染 `MetricSparkline`。
- **`PluginsPage`（分组筛选与依赖查看）**：提供 `全部 / 炼丹 / ComfyUI / 算力 / 存储 / 自动化`（及动态 `系统`）筛选并与 URL `?group=` 双向同步；只要存在 `pluginsError`（无论 `plugins` 缓存是否为空，例如 SSE `plugin.changed` 触发后台刷新失败或当前筛选分组为空），一律优先显式渲染「加载失败」（附错误说明与「重试」按钮调用 `onRefresh`）并隐藏过期列表与分组依赖条，不将过期缓存或「暂无插件」/「暂无<分组>插件」伪装为实时结果，同时保留当前 `?group=` 筛选并在重试成功后恢复真实列表与依赖；仅无错误且 `plugins` 为空时区分 `pluginsLoading`（「加载中...」）与正常空态（「暂无插件」/「暂无<分组>插件」）；展示后端 `groups[].dependencies` 满足态条（缺席时经 `resolvePluginGroupsWithFallback` 降级）；每张卡片仅保留名称/版本/来源/开关/严格 `<= 18` 字短描述（`summarizeDescription`，全文进 `InfoTooltip`）/权限与依赖 `InfoTooltip`/异常 `lastError` 红条/热重载/卸载；保留 HTTP 409 `PLUGIN_IN_USE` 保护，弹窗传 `closeDisabled={busyId !== null}` 且不传 `onConfirm`。
- **`SettingsPage`（`InfoTooltip`、单调脏版本与安全保存）**：删去长副标题，`scope.description` 迁入标题旁 `InfoTooltip`；采用严格单调递增编辑序号（`verRef`，回退撤销仅删键绝不复用旧序号），向 `SchemaForm` 传入 `savedValues={s.values}`；初始未配置密钥（`savedValues[k] !== '__REDACTED__'`）普通退格清空时（含首次保存 `PUT` 在途期间）仅取消草稿并删除脏键与序号，绝不进入待清除态或隐式删除刚保存的新密钥（请求删除已保存密钥须显式点击「清除」，保存中且已标记清除时拦截撤销，且后续改填新值仍保留新草稿）；`PUT` 成功后先取消在途 `['settings']` 查询、仅清理序号未变的已提交脏键并回写 `['settings']` 查询缓存（重挂载即得最新状态且保留保存期并发编辑）；通过 `savingRef` 防重复提交，提交载荷过滤 `'__REDACTED__'`，`collectErrors` 跳过 `secret: true` 字段数字校验；列表加载失败时显式展示错误与「重试」按钮。
- **`SpotlightModal` & `QuitGuardModal`**：`SpotlightModal`（`Ctrl+K` / `Cmd+K`）接入统一浮层栈（`useOverlayLayer`），仅动态发现活跃插件导航、复用 `summarizeDescription(..., 18)`、具备完整 ARIA（`dialog`/`combobox`/`listbox`/`option`）、IME 保护（`isComposing`/`keyCode === 229`），并将 `Tab` 焦点与选项高亮同步（`onFocus` 更新选中索引），`Enter`（含 `!e.repeat` 防连发）优先执行当前聚焦选项（否则按同步索引 `idxRef` 执行高亮选项）；`QuitGuardModal` 保留 `createQuitGuardController` 与 `quitGuardCheck.ts` 零变动，新增可选 `onActiveChange` 在 `open || checking || confirming || stopping` 期间通知 `AppShell`——`AppShell` 立即关闭已打开的 `SpotlightModal`，并在 `QuitGuardModal` 活跃或 `hasLockedOverlay()` 为真时屏蔽 `Ctrl+K`/`Cmd+K` 与顶部搜索按钮；`QuitGuardModal` 继续向 `Modal` 传 `closeDisabled={stopping || confirming}` 且绝不传 `onConfirm`。
- **Apple 文案红线**：主标题精简为 `2–6` 字，删除技术自夸长副标题与教学式长段落，表单单位与说明外置为胶囊与 `InfoTooltip`，数字强制 `tabular-nums`。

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
  '@nova/ui': 'const m = globalThis.__NOVA_HOST__.ui; export default m; export const { Button, Card, CardHeader, CardTitle, CardContent, Badge, StatusDot, Input, PathPickerInput, Textarea, Select, Switch, SegmentedControl, Tabs, InspectorDrawer, Modal, EmptyState, TerminalLog, MetricCard, SchemaForm, ProgressBar, cn, MetricSparkline, VramBudgetBar, StepWizard, InfoTooltip } = m;',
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
- [ ] **Phase 03 UI 与宿主兼容性核验（如涉及前端界面）**：按需复用 `@nova/ui` 新增 4 组件（`MetricSparkline`、`VramBudgetBar`、`StepWizard`、`InfoTooltip`）及升级后 `EmptyState`/`Modal`/`SchemaForm`（外部 `esbuild.config.mjs` 与仓内 `scripts/build-plugins.mjs:60` 保持 26 项公开插件导出不变；宿主壳专用 `useOverlayLayer`/`hasLockedOverlay` 不进插件 shim；使用 `SchemaForm` 时传入 `savedValues` 区分密钥边界、确保任意 `secret: true` 字段以 `type="password"` 掩码渲染并保持 `secret`/`number`/`text` 包装容器结构稳定防失焦）；遵循 Apple 文案纪律（主标题精简、无长副标题、说明收进 `InfoTooltip`、卡片短描述 `<= 18` 字、数字 `tabular-nums`）；高危弹窗传入 `closeDisabled` 且禁止绑定危险 `Enter` `onConfirm`（锁定栈顶阻断 `Escape`/`Enter` 穿透，`InfoTooltip` 捕获阶段 `Escape` 尊重 IME 并优先关闭）；宿主侧零硬编码插件 ID、主线入口仅认 `category === 'workload'` 6 态（非 `active` 统一导流 `/plugins?group=training|comfyui`）、全局活跃计数读 `/api/core/health` `runsActive`（SSE `['runs']` 前缀失效，零轮询），且各宿主页显式处理加载/错误与重试态（插件页非空缓存刷新失败亦优先显示「加载失败」与「重试」且保留 `?group=`；设置页未配置密键退格清空仅取消草稿，删除已保存密钥须显式点击「清除」）。
- [ ] **安全核验**：包内无符号链接、无硬编码密钥、所有用户输入路径均经过边界校验。
- [ ] **主题适配**：在 Apple 浅色与深空暗黑两种主题下可读性良好，未使用未扫描的生僻 Tailwind 类。

> **验证范围口径**：`pnpm verify` 当前覆盖 `12/13` 个包的 `typecheck`（含 `@nova/plugin-storage-cloud`，`@nova/desktop` 无该脚本）；WSL2、真实桌面端与云端实机链路待实测。
