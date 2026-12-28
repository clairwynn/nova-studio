# Stelaxis插件开发指南

本文档面向希望为 **Stelaxis**（`apiVersion: "1" | "2"`，缺省 `"1"` 向后兼容）开发内置插件或独立社区插件（本地文件夹导入 / `.zip` 压缩包热装）的创作者与开发者，涵盖架构边界、清单规范、前后端接口、能力契约、打包分发、隐私安全与发布自检。

- **双语与仓库参考文档**：[简体中文 README](../README.md) · [English README](../README_EN.md) · [系统架构说明](../ARCHITECTURE.md) · [贡献与协作指南](../CONTRIBUTING.md) · [免责声明](../DISCLAIMER.md) · [MIT License](../LICENSE)
- **路线图与演进规划**：2.x 完整阶段规划见 [`docs/roadmap/README.md`](./roadmap/README.md)；3.0 基线之上的后续架构规划与矢量图标母版见 [`docs/stelaxis-3x/README.md`](./stelaxis-3x/README.md) 及 [`docs/stelaxis-3x/assets/`](./stelaxis-3x/assets/)（含 `stelaxis_icon_master.svg`、`stelaxis_icon_small.svg`、`stelaxis_icon_tray.svg`）。**当前 2.x 主线保持「Stelaxis」品牌名称、`stelaxis.*` 插件 ID 与既有图标不变，不提前改名或替换图标。**

> **SDK v2 与当前主线整合基线**：Phase 01–02 已落地 `@stelaxis/plugin-sdk` v2 契约（`ModelProfileSchema`、`StorageCloudProvider`、`WorkflowAutomationPort`、`TrainingWorkloadPort`、`TrainingEngine` v2 可选扩展、`StelaxisEvent` v2、`RunStatus` 扩展、`LossHistoryPoint` / `MAX_LOSS_HISTORY_POINTS`、`PluginGroupSummary` / `SidebarNavItem` 与 `onMigrateSettings` 钩子）及微内核集合分组聚合、配置原子迁移（含同键密级单调 `MAX`、无钩子密级原地升级、CAS 并发防丢失、双重遮罩兜底与迁移异常安全摘要）、通用 5 步生命周期安全错误边界（`lifecycleError.ts`，零特判）、代理展示源头脱敏与传输解耦（`wslProxyBridge.ts`）、发现/诊断增量 API（含全协议 `http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h` 等单遍线性脱敏、非 `Error` 异常零序列化、先全量脱敏后截断与注册表逐回调隔离）及 200 点成对指标持久化与增量 `"partial"` 有界跨块日志消费。**Phase 03 已落地 `@stelaxis/ui` 4 个新纯 SVG/交互组件（`MetricSparkline`、`VramBudgetBar`、`StepWizard`、`InfoTooltip`）、既有 `EmptyState`/`Modal`/`SchemaForm` 升级（含 `savedValues` 密钥边界、`secret: true` 全类型掩码渲染与 `secret`/数字/文本稳定输入包装）、宿主统一浮层栈（`useOverlayLayer`、`hasLockedOverlay`，外部插件 `scripts/build-plugins.mjs:60` 保持 26 项公开导出透传不变），以及 Web 宿主 6 组侧栏、严格 `workload` 6 态双主线动态发现、`/api/core/health` `runsActive` 全局活跃计数（SSE 失效刷新）、各宿主页显式加载/错误重试、插件中心分组筛选与依赖查看（含非空缓存刷新失败显式重试）、设置页 `InfoTooltip`/单调脏版本（含未配置密键退格仅取消草稿）/缓存回写、`SpotlightModal` 与 `QuitGuardModal`（`onActiveChange`）联动及 Apple 文案大清洗**（路线图卷 2 总述写“5 个”，文件清单与仓内契约明确为 4 个新组件 + 已有 `EmptyState`/`Modal` 升级，未凭空自造第 5 项）。**当前主线已完整合入 8 个官方内置插件与 Phase 04–14 能力**：Phase 04（`stelaxis.provider-colab`）、Phase 05（`stelaxis.dataset-studio`）、Phase 06（`stelaxis.engine-headless-lora`）、Phase 07（`stelaxis.engine-custom-script`）、Phase 08–09（`stelaxis.trainer-studio` 3 步向导、分层参数配置、全屏专注监控台、运行态干预、安全预览与历史续训重构）、Phase 10（`stelaxis.workload-comfyui`）、Phase 11–12（`stelaxis.storage-cloud` 多源云端直下、镜像加速、持久化卷缓存复用、显式写回与清理、多目标训练产物原子归档，详见 §3.5）、Phase 13（`stelaxis.workflow-automation` 及 `TrainingWorkloadPort` / `expectedAccountId` / `_idempotencyKey` / G4 保卡统一守卫，详见 §3.3 第 5 项）以及 **Phase 14 云端模型下载、训练前免费预检（`POST /preflight`）与可选 1 步冒烟全链路打通（`trainer-studio` ↔ `storage-cloud` ↔ 双训练引擎，含 0033–0034 1 步冒烟隔离目录/标识、`__STELAXIS_SMOKE_RESULT__` 可验证完成记录、真实 CUDA 峰值显存采集、默认引擎 PyTorch/`BaseSDTrainProcess` 三相实证步数取证与缺挂钩 `SMOKE_UNSUPPORTED` + `disable_smoke`、`smoke_config.yaml` 恒定 `steps = 1` 与活体内核确认起点 `S` 动态 `S + 1` 续训语义、`totalSteps` 与 `executedSteps === 1` 分离、第 2 步执行前拦截 `SMOKE_EXTRA_STEPS` 与自定义脚本三态契约，详见 §3.3 第 2、7 项与 §3.6）**。8 插件集合化与 20 阶段完整规划见 [`docs/roadmap/README.md`](./roadmap/README.md)。

---

## 1. 架构模型与基本原则

Stelaxis采用 **微内核 + 动态热插拔插件** 架构：

- **微内核**（`packages/core`、`apps/server`、`apps/web`）负责插件生命周期管理、SQLite 配置与任务持久化、单条 SSE 事件总线、能力注册中心、动态 HTTP 路由与宿主界面渲染。
- **插件** 仅通过 `@stelaxis/plugin-sdk`（服务端契约）与 `@stelaxis/ui` / `globalThis.__STELAXIS_HOST__`（前端宿主共享模块）与内核协作。

### 开发必须遵守的 5 条原则
1. **严格隔离**：禁止跨插件直接 `import` 内部源码，也禁止在插件源码或测试中导入 `@stelaxis/core` 或 `packages/core`。跨插件能力一律通过 `ctx.registry`、`ctx.events` 与 `ctx.runs` 交互。
2. **动态发现与缺席降级**：不要假设任何其他插件必定安装或启用。调用 `ctx.registry.get*()`（缺席返回 `null`）或 `list*()`（缺席返回 `[]`）时，需平滑降级并给出清晰引导。
3. **单条 SSE 驱动更新**：前端禁止使用 `setInterval` 轮询后端接口。状态变化通过服务端 `ctx.events.emit(...)` 推送，前端用 `host.subscribe(...)` 响应。
4. **强类型与运行时校验**：所有外部输入、HTTP 请求体与持久化 JSON 都必须做严格校验（如 Zod），防止畸形数据与原型污染。
5. **信任与安全模型**：`stelaxis.plugin.json` 中的 `permissions` 仅用于向用户披露所需权限。服务端插件运行于宿主 Node.js 进程内，并非系统级沙箱——请务必自行防范路径穿越、命令注入、SSRF 与密钥泄露。

---

## 2. 目录结构与 `stelaxis.plugin.json` 清单

### 2.1 标准目录结构

```text
my-plugin/
├── stelaxis.plugin.json       # 必需：插件清单
├── package.json
├── src/
│   ├── server.ts          # 可选：服务端入口
│   └── client.tsx         # 可选：前端入口
├── dist/
│   ├── server.mjs         # 构建产物（对应 entry.server）
│   └── client.mjs         # 构建产物（对应 entry.client）
└── scripts/               # 可选：远端辅助脚本
```

### 2.2 清单字段说明

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 小写字母/数字/点/短横线，3~64 位。禁止保留词（`core`、`system`、`plugins`、`runs`、`events`、`health`、`capabilities`）；**外部插件禁止使用 `stelaxis.*` 前缀**，推荐反向域名如 `acme.provider-runpod`。 |
| `name` | `string` | 是 | 插件显示名称（1~80 字符）。 |
| `version` | `string` | 是 | SemVer 版本号（如 `"1.0.0"`）。 |
| `apiVersion` | `"1" \| "2"` | 否 | 默认 `"1"`；v2 新增模型画像、存储与自动化等可选扩展，完全兼容 v1 插件。 |
| `category` | 枚举 | 是 | `compute-provider` / `storage` / `dataset` / `training-engine` / `workload` / `automation` / `utility`。 |
| `description` | `string` | 否 | 简介（≤ 400 字符），插件中心卡片展示。 |
| `author` | `string` | 否 | 作者或组织名（≤ 80 字符）。 |
| `settingsSchemaVersion` | `number` | 否 | 正整数，配合 `onMigrateSettings` 实现配置结构平滑升级。 |
| `entry.server` / `entry.client` | `string` | 否 | 入口相对路径（禁止绝对路径与 `..`）。声明 `navItems` 或 `topbarWidget: true` 时必须提供 `entry.client`。 |
| `contributes.group` | 枚举 | 否 | 侧栏分组：`compute` / `storage` / `training` / `comfyui` / `automation` / `system`。 |
| `contributes.navItems` | 数组 | 否 | 含 `id`、`label`、`path`（必须以 `/p/<id>` 开头）、`icon`、`order`、`section`、可选 `hiddenInSidebar`。 |
| `contributes.topbarWidget` | `boolean` | 否 | 是否在顶部标题栏显示状态挂件（需默认导出 `TopbarWidget`）。 |
| `contributes.settings` | 数组 | 否 | 声明式设置表单（支持 `text`/`textarea`/`password`/`number`/`boolean`/`select`/`path`/`folder`）。标记 `secret: true` 或 `type: 'password'` 的字段会在 API 返回时自动脱敏。 |
| `permissions` | 数组 | 否 | 权限披露：`process.exec` / `wsl` / `network.local` / `network.remote` / `fs.datasets` / `fs.output` / `fs.external`。 |

---

## 3. 服务端插件开发

### 3.1 入口与生命周期

```ts
import { defineServerPlugin, type PluginContext } from '@stelaxis/plugin-sdk';

export default defineServerPlugin({
  async activate(ctx: PluginContext) {
    const endpoint = ctx.settings.get<string>('apiEndpoint', 'https://api.example.com');

    // 注册路由：完整路径为 /api/plugins/<pluginId>/hello
    ctx.registerRoute({
      method: 'GET',
      path: '/hello',
      handler: async () => ({
        status: 200,
        body: { ok: true, endpoint },
      }),
    });

    // 注册环境自检项（展示在「系统设置 → 一键环境自检」）
    ctx.registerDiagnostic(() => [
      {
        id: 'connectivity',
        label: '自定义服务配置',
        ok: Boolean(endpoint),
        severity: endpoint ? 'ok' : 'warning',
        detail: endpoint || '尚未配置地址',
      },
    ]);

    // 如需手动清理子进程、文件锁等句柄，推入 ctx.subscriptions
    ctx.subscriptions.push({
      dispose: () => ctx.logger.info('资源已释放'),
    });
  },
});
```

- **超时限制**：`activate()` 15 秒，`deactivate()` 5 秒；请勿在激活时执行阻塞下载或长耗时网络请求。
- **自动回收**：`ctx.registerRoute`、`ctx.registerInterval`、`ctx.registerDiagnostic`、`ctx.events.on`、`ctx.registry.register*`、`ctx.runs.acquireGlobalGrabLock` 与 `ctx.runs.registerReattachHandler` 均会在停用/热重载时自动释放，无需手动推入 `ctx.subscriptions`。

### 3.2 HTTP 路由约定

- 路由挂载前缀：`/api/plugins/<pluginId>`，支持 `GET` / `POST` / `PUT` / `DELETE`。
- 匹配规则为先注册先匹配、严格按段匹配（支持 `:param`）；静态路径（如 `/list`）应注册在动态参数路径（如 `/:name`）之前。
- 自动解析 `application/json`、`application/octet-stream` 与 `application/zip`（单次上限 512 MiB）。
- 请向耗时操作透传 `req.signal`，便于客户端断开时及时取消。

### 3.3 能力注册接口（`ctx.registry`）

插件可通过 `ctx.registry` 注册或动态消费以下标准化接口：

- **算力提供方**（`registerComputeProvider` / `getComputeProvider` / `listComputeProviders`）
- **数据集提供方**（`registerDatasetProvider` / `getDatasetProvider` / `listDatasetProviders`）
- **训练引擎**（`registerTrainingEngine` / `getTrainingEngine` / `listTrainingEngines`）—— 支持声明式 `ModelProfileSchema`、1 步冒烟探测脚本、优雅早停脚本、按需采样脚本与结构化遥测解析
- **训练工作负载端口**（`registerTrainingWorkload` / `getTrainingWorkload` / `listTrainingWorkloads`）—— 供自动化插件发起/取消训练与幂等查重（与手动启动共用同一预检、账号校验与保卡守卫）
- **云端存储与归档**（`registerStorageProvider` / `getStorageProvider` / `listStorageProviders`）
- **自动化调度端口**（`registerWorkflowPort` / `getWorkflowPort` / `listWorkflowPorts`）

#### 各能力槽位与核心工作负载契约细则

1. **算力提供器（`ctx.registry.registerComputeProvider(provider)`）**
   - 须保证 `provider.id` 全局唯一（通常等于 `ctx.pluginId`），同 ID 冲突会被注册中心拒绝；实现核心接口 `getOverview`、`acquire`、`release`、`extend`、`exec`、`uploadFile`、`downloadFile`、`openPortForward`、`closePortForward` 及可选 `checkHealth?`、`packAndUploadDir?`、`downloadAndExtractDir?`、`mountStorage?`、`switchAccount?`。
   - 触发算力状态变更事件时务必携带自身 ID：`ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId })`。
   - 实现 `getOverview({ bypassCache: true })` 与 `release(session)` 即可自动接入桌面端退出防烧卡守卫（`QuitGuardModal`）与 `/api/control/*` 控制面；对 `G4` / `RTX PRO 6000` 及延迟待核清 G4 会话须实施自动释放硬保护（`G4_AUTO_RELEASE_PROTECTED`，保留人工显式停卡路由）。

2. **训练器引擎（`ctx.registry.registerTrainingEngine(engine)`）**
   - **v1 核心接口**：实现 `getVersionInfo`、`listRecipes`、`importRecipe`、`deleteRecipe`、`buildInstallScript`、`buildJobFiles`、`buildLaunchScript`、`parseLogLine`，可选 `checkUpstreamUpdate`、`setPinnedRef`、`resolveCheckpointRemoteDir`。
   - **v2 可选扩展（`TrainingEngineV2Extensions`）**：`TrainingEngine` 继承 `TrainingEngineV2Extensions`，全部 8 个方法均为可选（`?`），v1 引擎零修改兼容：
     - 模型画像管理：`listModelProfiles?`、`importModelProfile?`、`deleteModelProfile?`
     - 显存估算：`estimateVramGb?(profile, config)`
     - 云端训练控制脚本：`buildSmokeTestScript?`、`buildGracefulStopScript?`（先保存当前步 checkpoint 再退出）、`buildOnDemandSampleScript?`
     - 结构化遥测解析：`parseTelemetryLine?(line): TrainTelemetryEvent | null`（支持 `step`、`totalSteps`、`loss`、`lr`、`vramUsedGb`、`speedText`、`checkpointPath`、`samplePath`、`oomDetected`）。
     - 配套导出类型：`PreflightReport`（含 `PreflightCheckItem`，检查项 `id` 为 `'disk' | 'token' | 'dataset' | 'vram' | 'smoke' | 'assets'`）、`SampleImageEvent`、`TrainTelemetryEvent`。
   - **Phase 06 参考实现（`stelaxis.engine-headless-lora`）**：保持 `apiVersion: "1"` 向后兼容并完整实现全部 8 项 `TrainingEngineV2Extensions`（宿主 `/api/core/capabilities` 按 `typeof e.listModelProfiles === 'function'` 动态上报 `supportsModelProfiles: true`）：
     - **声明式内置画像、原子校验导入与坏项隔离诊断（`profileCatalog.ts` + `profileDiskLoader.ts` + `legacyRecipesLoader.ts` + `profileStore.ts`）**：内置 5 套 `src/profiles/{anima,moss_image,flux1_dev,sdxl_illustrious,dit_generic}.json`（全部通过 `ModelProfileSchema`，`advancedFields` 与 `profileToTrainingRecipe` `defaultConfig` 统一使用单一权威量化字段 `quantizeMode` 且兼容旧 `recipeId` 别名 `anima-l4-24g`/`moss-image-l4-24g`/`flux1-dev-l4-24g`）；用户自定义画像原子持久化于 `${ctx.dataDir}/profiles/<id>.json`，严禁覆盖或删除内置 ID。`importProfile` 在写盘或更新内存缓存前强制完成 `ModelProfileSchema`、`getDefaultProfileQuantize` 与 `profileToTrainingRecipe` 全链路校验，非法同名导入（如无效或不受支持的默认 `quantizeMode`）直接抛错拒绝（`POST /profiles/import` 返回 HTTP `400`），绝不覆写原磁盘文件、绝不破坏内存缓存，保证当次与重启后外部配方均完好可用；热载与冷启扫描磁盘时统一复用 `readUtf8FileStrict`（先读原始 `Buffer` 再以 `new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf)` 严格解码，拒收任何非法 UTF-8 字节并产出 `invalid_utf8` 诊断，同时不误杀合法 UTF-8 字面 U+FFFD `0xEF 0xBF 0xBD` / `\uFFFD` 转义、合法中文、Emoji 与 UTF-8 BOM）；遇非法 UTF-8、损坏 JSON、非法 Schema、ID 不匹配、符号链接或无法转换为配方的非法默认量化模式时，执行单条隔离（已有有效缓存时保留最近有效版本，冷启无缓存时单条跳过）并记录结构化诊断告警（经 `ProfileStore.getDiagnostics()`、`GET /profiles` 附带 `diagnostics`、`GET /profiles/diagnostics` 及 `ctx.registerDiagnostic` 上报至宿主 `/api/core/diagnostics`），确保内置 5 份与其他有效外部配方始终可用。兼容旧版 `${ctx.dataDir}/custom-recipes.json` 时通过 `lstatSync` 与 `readUtf8FileStrict` 严格区分真 `ENOENT`（首次 `importRecipe` 正常建表、`deleteRecipe` 无副作用返回 `false`）与读错（`EIO`/`EACCES` 等）、符号链接、非常规文件、非法 UTF-8 字节、损坏 JSON、非数组根结构、重复 ID 及部分坏项/内置 ID 冲突项：异常时 `listRecipes()` 只读降级展示内置 5 份与有效外部/最近有效项并上报诊断，而 `importRecipe()`/`deleteRecipe()` 严禁以空表或旧内存缓存回写覆盖磁盘文件，一律明确抛错拒写并逐字节保留原文件，待磁盘恢复可读或修复后再导入可同时保留原有与新增配方并自动清零旧告警。
     - **统一量化校验、能力门禁与显存冲突修复（`quantizeConfig.ts` + `configValidation.ts` + `vramEstimator.ts`）**：`getDefaultProfileQuantize` 严格拒绝空串、`!supportsQuantize` 下的非 `'none'` 默认模式及不在 `quantizeModes` 支持列表的默认模式；`resolveProfileQuantize` 统一供 `toVramEstimateConfig`、`evaluateVramAndConflicts`、`applyAutoFixSafely` 与 `configCompiler.ts` 复用，在保留旧别名 `qtype` 覆盖兼容的同时杜绝双默认值相互遮蔽，使界面改选后配方、显存估算与编译 YAML 三者严格一致；对空串/非字符串、配方不支持（含 `supportsQuantize: false` 请求量化）或 `quantizeMode`/`qtype` 非默认互斥的非法选择直接抛错拒绝（`POST /vram-estimate` 返回 HTTP `400`），绝不静默回退。显存评估复用 `@stelaxis/plugin-sdk` 的 `estimateModelProfileVram` 并叠加 `applyGcActivationAdjustment`（当 `supportsGradientCheckpointing === true && gradientCheckpointing === false` 时激活显存 `batchActivationGb` 按 `2x` 计入，与 `trainer-studio/src/vramMath.ts` 口径 100% 一致；不支持 GC 或开启 GC 时无额外增量）；当 `gpuVramGb < profile.vram.minSupportedVramGb` 时注入 `vram-below-min-supported`（`severity: 'error'`、无 `autoFixPatch`），`applyAutoFixSafely` 恒返回 `converged: false` 且 `appliedPasses: 0`，绝不提示冲突清零或修复成功；在满足最低显存门槛时，超过 `gpuVramGb - 1.0` 生成 `vram-budget-exceeded`（`warning`/`error`）与渐进 `autoFixPatch`（仅当 `supportsGradientCheckpointing === true && gradientCheckpointing === false` 时建议 `{ gradientCheckpointing: true }`，不支持 GC 时绝不给出该补丁），同步输出 5 项能力冲突（`unsupported-gradient-checkpointing`/`unsupported-te-cache`/`unsupported-mid-sampling`/`unsupported-resume`/`unsupported-quantize-te`）与 `invalid-seed` 的 `severity: 'error'`，限制最大修复轮次防死循环，并拦截 `__proto__`/`constructor`/`prototype`/`jobName`/`triggerWord`/`datasetId` 等受保护键污染。
     - **通用配置编译器与启动脚本（`configCompiler.ts` + `configValidation.ts` + `scriptBuilder.ts`）**：将 `ModelProfile` + `TrainJobSpec` + `resolvedAssetPaths` 编译为无头训练 `job_config.yaml` 与 `_run_train.sh`（legacy `buildHeadlessYamlConfig` 同步对齐）：严格区分 `gradientCheckpointing` 的能力、默认与用户显式值（`supportsGradientCheckpointing === false` 时传入 `true` 直接抛错，未传/`false` 输出 `false`；支持时尊重显式 `false`/`true`，缺省 `true`）；真实消费 `seed`（`0..2147483647` 整数含 `seed: 0`，写入 `train.seed`、`!disableSampling` 时的 `sample.seed` 以及 `buildLaunchScriptText(runCtx, spec?)` 的 `export PYTHONHASHSEED=<seed>`；未传 `undefined`/`null`/`''` 严格省略不伪造；负值/小数/超范围/空白串/非纯数字/非标类型直接抛错）；杜绝静默忽略（对不支持的 `cacheTextEmbeddings: true`、`disableSampling: false`、`resumeCheckpointPath` 非空、`quantizeTe: true`、`supportedResolutions` 越界及非法 `dtype`/`sampleEvery` 一律明确抛错，legacy 配方同步补齐 `seed`/`gradientCheckpointing`/`scheduler`/`noiseScheduler`/`sampleEvery`/`samplePrompts` 消费）；Phase 14 已在全部 5 套内置画像与全 8 资产角色（`transformer`/`unet`/`repo`/`lora_base`/`vae`/`text_encoder`/`text_encoder_2`/`auxiliary` 及 `auxiliary_*`）上加固 `resolvedAssetPaths` 真实消费与路径/键名安全校验（拒非 `/`、孤立 `/`、`..`/`.` 段、`\\`、控制字符与原型键；保留 `name_or_path`/`vae_path`/`text_encoder_path`/`text_encoder_2_path` 兼容，多主角色次项落入 `<role>_path`，`auxiliary`/`auxiliary_*` 落入 `model.auxiliary_paths` 数组），未提供时自动回退至原始 HF Repo ID（零依赖独立可运行），绝不写入明文密钥或本机绝对路径。
     - **结构化遥测解析（`telemetryParser.ts`）**：解析 `step`/`totalSteps`/`loss`/`lr`/`vramUsedGb`/`speedText`/`checkpointPath`/`samplePath`/`oomDetected`，按 `MAX_TELEMETRY_LINE_LENGTH = 262_144`（256 KiB）尾窗与有界 O(n) 路径扫描剥离 ANSI 转义并过滤日期（`2026/12/20`）与分片下载噪音（`Fetching shard 1/4` / `Loading checkpoint shards`）。
     - **隔离 1 步冒烟与实证步数取证（`smokeScriptBuilder.ts` + `smokeStepHooksPy.ts` + `scriptBuilder.ts` + `server.ts`）、优雅早停、版本回滚与 SSRF 防护**：`buildSmokeTestScript` 委托至 `smokeScriptBuilder.ts`（`server.ts` 保持 `TrainingEngine` 完全兼容并附只读能力标志 `supportsOneStepSmoke: true`、`smokeCapability: 'one_step_train'`、`supportsOneStepSmokeForSpec: () => true`，零改动 `packages/plugin-sdk`），为每次探测注入唯一 `probeId`（优先安全校验 `spec.extraConfig.__stelaxisSmokeProbeId`，否则生成 `smoke-<run>-<8hex>`）并在独立临时目录 `SMOKE_DIR="${remoteRunDir}/.stelaxis_smoke_${probeId}"`（`SMOKE_OUT="${SMOKE_DIR}/output"`、`SMOKE_CFG="${SMOKE_DIR}/smoke_config.yaml"`、`SMOKE_RESULT="${SMOKE_DIR}/smoke_result.json"`）内执行可核验的真实 1 步训练：
       - **第 1 个 Python 块（`buildConfigRewritePy`，执行前恒定限步）**：校验 `torch.cuda.is_available()`（零吞错），将配置标识重写为 `__stelaxis_smoke__<safe_job>__<probeId>`、将 `training_folder` 指向 `SMOKE_OUT`、清空 Drive/Hub/自动恢复字段（`auto_resume=False`、`resume_from_checkpoint=None`），**在禁用自动恢复与空隔离目录时恒定将 `smoke_config.yaml` 中 `train["steps"]` 设为 `1`**（绝不采信文件名或外部提示预设 `S + 1`，杜绝从零初始化的训练器误跑 `S + 1` 步），并彻底禁用采样与权重保存（`disable_sampling=True`、`sample_every=999999999`、`prompts=[]`、`save_every=1000000`、`max_step_saves_to_keep=0`、`save_final=False`、`save_on_exit=False`）；
       - **第 2 个 Python 块（`buildSmokeExecPy` 内联 `smokeStepHooksPy.ts` `buildSmokeStepHooksPy()`，三相挂钩取证 + 活体内核续训回调）**：复检 CUDA、`smoke_config.yaml` `train.steps == 1`、目录不重叠及 `run.py` 存在后，**在运行 `run.py` 之前**调用 `_stelaxis_install_smoke_hooks(torch)` 安装并核验三相 PyTorch 真实训练事件挂钩：① **可训练前向（`forwardSteps`）**：优先 `torch.nn.modules.module.register_module_forward_hook`（回退 MRO 安全包装 `torch.nn.Module.__call__`），仅在 `torch.is_grad_enabled()` 为 `True` 时计入（排除 `torch.no_grad()` 潜变量/文本编码缓存）；② **反向传播（`backwardSteps`）**：包装 `torch.Tensor.backward` 与/或 `torch.autograd.backward`（共享重入深度防双计），最外层进入时若 `optimizer_step_count >= 1` 立即抛 `_SmokeExtraStepError` 阻断第 2 步；③ **优化器更新（`optimizerSteps`）**：优先 PyTorch 2.x 全局 `register_optimizer_step_pre_hook` / `register_optimizer_step_post_hook`（回退 `Optimizer.__init__` + `Optimizer.step` + 子类跟踪与共享重入深度），在执行第 2 步更新前抛 `_SmokeExtraStepError` 硬拦截，且仅当与前向/反向成对时递增 `verified_steps`（无前向/反向的裸 `optimizer.step()` 计入 `unpaired_optimizer_steps` 必拦）。若当前 Python/PyTorch 缺少任一挂钩能力（`not hooks_ready`），立即回滚钩子、**严禁运行未受保护的 `run.py`**，写入并输出纯 ASCII JSON `__STELAXIS_SMOKE_RESULT__`（`kind: 'unsupported'`, `status: 'unsupported'`, `cuda: true`, `executedSteps: 0`）并 `sys.exit(3)`（编排层映射为 `SMOKE_UNSUPPORTED` + `disable_smoke`）。同时通过轻量 `sys.meta_path` 导入监视与已导入/子类补挂接入 `ai-toolkit` `BaseSDTrainProcess` / `SDTrainer` 活体回调（`load_model`/`load_weights`/`run`/`hook_train_loop`/`train_single_accumulation`）：仅在活体内核完成初始化/权重加载且首步执行**之前**确认真实整数 `self.step_num == S >= 0` 时，才动态将活体 `train_config.steps` 设为 `S + 1` 并锁定 `save_config`（`save_every = (S + 1) + 999999`、`max_step_saves_to_keep=0`、`save_final=False`、`save_on_exit=False`）与 `sample_config`，单步入口同步在第 2 步开始前拦截；
       - **零假步数与 9 项执行后断言**：执行 `torch.cuda.reset_peak_memory_stats(0)` + `time.monotonic()` + 同进程 `runpy.run_path("run.py")`，**严禁以配置计划步数、退出码 `0`、显存占用或 `__stelaxis_smoke_executed_steps__` 假变量替代实际训练**（若脚本显式设置整数 `__stelaxis_smoke_executed_steps__` 且与 `verified_steps` 冲突则额外判冲突失败，绝不作为绕过钩子的通过凭据）。收尾严格核验 9 项断言：未触发第 2 步拦截（触发即 `status: 'error'`、`executedSteps: attempted_steps`、`sys.exit(4)`）、`unpaired_optimizer_steps == 0`、`forward_count >= 1 && backward_count >= 1`、`optimizer_step_count == 1 && verified_steps == 1`、无冲突假变量、活体内核确认时 `kernel_end_step == kernel_start_step + 1`、`max(max_memory_allocated(0), max_memory_reserved(0)) > 0`（`peakVramSource: 'cuda_max_memory'`，严禁用 `total_memory` 冒充）、`step_duration_sec > 0` 且 `SMOKE_OUT` 零权重落盘（`savedCheckpoints === 0`）；全过才以纯 ASCII JSON 写入 `SMOKE_RESULT` 并输出 `__STELAXIS_SMOKE_RESULT__`（清晰区分 `startStep`、`endStep` / `totalSteps` 总步数 `S + 1` 与 `executedSteps === 1` 本次新增步数，并附 `forwardSteps`/`backwardSteps`/`optimizerSteps`/`stepEvidenceSource`），Bash 侧在 `test -s "$SMOKE_RESULT"` 通过后才输出 `[+] STELAXIS_SMOKE_TEST_OK`；`trap cleanup EXIT INT TERM` 先终止在途子进程再仅删除 `${SMOKE_DIR}` 与非主密钥 `smoke_secrets.env`（词法与 `-ef` inode 双重保护 `${remoteRunDir}/secrets.env`、正式 `remoteOutputDir`、Drive 目录与续训输入），确保成功/失败/取消均零污染正式产物与 P09 历史/交付；`buildGracefulStopScript` 写入 `/content/.stelaxis_graceful_stop`、发送 `SIGUSR1` 最多等待 90s 落盘权重后再执行 `kill -TERM`/`kill -KILL`（面向 `ignoreCancel: true` 执行），并严格输出状态标记与真实退出码：进程在等待窗内自行退出输出 `STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully` 并 `exit 0`、超时被迫强杀输出 `STELAXIS_GRACEFUL_STOP_STATUS=forced_kill` 并 `exit 124`、缺失 `train.pid` 或进程不存在输出 `STELAXIS_GRACEFUL_STOP_STATUS=not_running` 并以非 0（`exit 2`）返回，严禁伪造 `exit 0`；`security.ts` 持久化 `lastKnownGoodRef` 支持安装失败一键回滚（`GET /version`、`POST /pin-ref`、`POST /install-result`、`POST /rollback-ref`）；`repoUrlGuard.ts`（由 `security.ts` 重导出 `validateRepoUrl`）基于 `new URL()` 仅放行公网 `https://` 仓库，严格拦截内嵌凭据（`user:pass@`）与私网/回环/链路本地/未指定/组播 IPv4 & IPv6（含 `::ffff:*`）SSRF 风险。
   - 严禁在 `buildJobFiles` 输出的文件中包含本机绝对路径或明文密钥；密钥（如 `HF_TOKEN`）应由工作负载插件通过 `0600` 临时 `secrets.env` 注入，并在启动脚本 `source` 后立即 `rm -f` 销毁。
   - **Phase 07 自定义调试脚本引擎（`stelaxis.engine-custom-script`）标准协议与安全契约**：
     - **标准 JSONL 遥测协议（`__STELAXIS_TELEMETRY__`）**：任意云端训练脚本只需向 stdout 打印单行 `__STELAXIS_TELEMETRY__ {"step":250,"totalSteps":2000,"loss":0.0384,"lr":0.0001,"vramUsedGb":18.4,"speedText":"1.42s/it","checkpointPath":"/content/out/step_250.safetensors","samplePath":"/content/out/sample_250.png"}`（兼容 `total -> totalSteps`、`sample -> samplePath`、`checkpoint -> checkpointPath` 短字段别名与 `oomDetected: true`）。解析层（`src/protocol.ts` + `src/security.ts`）通过 `StringDecoder('utf8')` 行缓冲器实现跨块/半行/CRLF 无损拆包，对 `> 64 KiB` 超大行、截断/非法 JSON、错误字段类型、负步数/`totalSteps <= 0`、`__proto__`/`constructor`/`prototype` 污染及相对/`..` 路径穿越整行拒绝返回 `null`；非前缀行兼容 OOM 检测与用户自定义正则。
     - **ReDoS 静态防护**：`isSafeCustomRegexPattern` / `compileSafeRegex` 在构造 `RegExp` 前以线性栈扫描拒绝嵌套量词（如 `(a+)+$`、`([a-zA-Z]+)*$`）、量化分支（如 `(a|a?)+$`、`(a|aa)+$`）、反向引用、环视、过大量词上界（`> 64`）、多无界通配及超长模式（`> 256` 字符），单行正则匹配截断至 `512` 字符，确保对抗探针毫秒级返回 `null`。
     - **12 项标准环境变量、Phase 14 `resolvedAssetPaths` 注入与优雅早停协议**：`buildLaunchScript` 与 `buildSmokeTestScript` 严格通过 `shQuote` 导出 `STELAXIS_RUN_ID`、`STELAXIS_JOB_NAME`、`STELAXIS_DATASET_DIR`、`STELAXIS_OUTPUT_DIR`、`STELAXIS_MODELS_DIR`（已启用 `StorageCloudProvider` 时优先取显式目录或自动推导 `resolvedAssetPaths` 最长公共目录，缺席时严格降级为空串 `""` 由脚本自行下载）、`STELAXIS_TRIGGER_WORD`（保留 `STELAXIS_TRIGGER` 等 5 项向后兼容别名）、`STELAXIS_STEPS`、`STELAXIS_LR`、`STELAXIS_RANK`、`STELAXIS_RESOLUTION`、`STELAXIS_RESUME_PATH`（本机路径自动映射为远端安全文件名）、`STELAXIS_GRACEFUL_STOP_FILE`（`${remoteRunDir}/.stelaxis_graceful_stop`；`buildCustomSmokeTestScript` 省略该早停标记变量避免冒烟阶段误触发早停拦截），并在提供合法 `spec.extraConfig.resolvedAssetPaths` 时（经 `extractResolvedAssetPaths` 严格白名单校验角色键与 `/` 绝对路径，防 `..`/`\\`/控制字符/Shell 元字符注入）同步导出 `STELAXIS_MODEL_PATH`（优先主权重角色 `transformer`/`unet`/`repo`/`lora_base`）与 `STELAXIS_ASSET_<ROLE>`（同步透传至 `POST /env-preview` 且全程脱敏），并按需通过 `shQuote` 透传可选入口/启动器配置（`STELAXIS_TRAIN_ENTRYPOINT`、`STELAXIS_DIFFUSERS_SCRIPT`、`STELAXIS_KOHYA_SCRIPT`、`STELAXIS_SD_SCRIPTS_DIR`、`STELAXIS_LAUNCHER_BIN`、`STELAXIS_BASE_MODEL`、`STELAXIS_PYTHON_BIN`、`STELAXIS_DEBUG_DIR`、`STELAXIS_STOP_GRACE_SEC`）。`buildLaunchScript` 写入 `${remoteRunDir}/train.pid` 并 `trap` 转发 `SIGTERM`/`SIGINT` 给真实训练子进程并回收真实退出码至 `train.exit`；`buildGracefulStopScript` 写入 `$STELAXIS_GRACEFUL_STOP_FILE` 并轮询等待训练进程安全退出，严格输出 `STELAXIS_GRACEFUL_STOP_STATUS=exited_gracefully`（`exit 0`）、超时强杀 `SIGTERM → SIGKILL` 后输出 `STELAXIS_GRACEFUL_STOP_STATUS=forced_kill`（`exit 124`）、或进程不存在输出 `STELAXIS_GRACEFUL_STOP_STATUS=not_running`（`exit 2`），绝不伪报 `exit 0`。
     - **0033 冒烟能力三态契约与防吞错（`customSmokeBuilder.ts` + `envBuilder.ts` + `builtinTemplates.ts` + `templates.ts` + `server.ts`）**：`CustomScriptTemplate` 增量支持可选 `supportsOneStepSmoke?: boolean` 与 `smokeCommand?: string`（3 套内置模板显式标注 `supportsOneStepSmoke: false`，用户任意模板默认 `false`，`validateCustomTemplate` 拒绝 `supportsOneStepSmoke: true` 却缺非空 `smokeCommand` 或 `isSimulation: true` 模拟模板声明受控 1 步）；`envBuilder.ts` 将 `buildCustomSmokeTestScript` 委托至 `customSmokeBuilder.ts` 并重导出 `resolveCustomSmokeCapability` 等符号，`server.ts` 透传已解析模板并声明 `supportsOneStepSmoke: false` / `smokeCapability: 'unsupported'` / `supportsOneStepSmokeForSpec(spec?)`（不改 `packages/plugin-sdk`）。全链路零 `except ... pass` 吞错、零 `total_memory` 冒充峰值、全部 JSON 记录采用纯 ASCII 编码兼容 `python -I -S` 与任意 locale，并严格区分三态：① **受控 1 步模板**（模板显式 `supportsOneStepSmoke: true` + `smokeCommand` 且无 `customLaunchTemplate` 覆写与非模拟，或 `extraConfig.controlledSmokeTemplate === true` + 受控命令）：在隔离目录 `${remoteRunDir}/.stelaxis_smoke_${probeId}/output`（重叠回退 `/tmp/.stelaxis_smoke_${probeId}`）下覆写 `STELAXIS_OUTPUT_DIR=$SMOKE_OUT`、`STELAXIS_STEPS=resumeStep+1`、`STELAXIS_SAVE_EVERY>=999999`、`STELAXIS_DISABLE_SAMPLING=1`、`STELAXIS_SMOKE_MODE=1`、`STELAXIS_SMOKE_ID=$probeId`（剔除 `STELAXIS_GRACEFUL_STOP_FILE`），先严检 `import torch` 与 `torch.cuda.is_available()`（缺失或 `False` 输出 `kind: 'env_check', status: 'error'` 并 `sys.exit(2)`），再执行受控命令并核实 `executedSteps === 1`、`savedCheckpoints === 0`、真实 `peakVramGb > 0`（来源限定 `cuda_max_memory | nvidia_smi_compute | measured_telemetry`）与 `stepDurationSec > 0` 后输出 `__STELAXIS_SMOKE_RESULT__ { kind: 'one_step_train', status: 'ok', ... }`，`trap cleanup EXIT INT TERM` 按进程组终止子进程并仅清理 `${SMOKE_DIR}` 与非主 `smoke_secrets.env`；② **不支持 1 步的默认/内置模板或任意脚本（含 `customLaunchTemplate` 覆写）**：绝不执行用户任意命令、不建正式目录，直接输出 `__STELAXIS_SMOKE_RESULT__ { version: 1, kind: 'unsupported', status: 'unsupported', engine: 'stelaxis.engine-custom-script', runId, probeId, cuda: false, executedSteps: 0, reason }` 并 `sys.exit(3)`；③ **明确关闭冒烟（`enableSmokeTest: false`）**：跳过冒烟并完整保留 `buildLaunchScript` 原训练路径。
     - **内置模板真实入口执行、模拟隔离、密钥恒定脱敏与零本地执行**：内置 3 套只读标准模板——`diffusers-lora-standard`（`isSimulation: false`）与 `kohya-sd-scripts-lora`（`isSimulation: false`）通过 `subprocess.Popen` 真实调用已配置训练入口，未配置入口/文件不存在（exit `2`）、缺 `diffusers`/`accelerate` 依赖（exit `127`）或子进程非零退出时直接以非零退出码阻断，严禁硬编码完成、伪造 Loss（如 `0.042`）或 `write_bytes` 写占位权重，且仅在子进程返回 `0` 并按训练模板核实 `$STELAXIS_OUTPUT_DIR` 存在本轮真实新落盘/更新的非符号链接非空模型权重时才上报 `checkpointPath`（`diffusers-lora-standard` 优先识别 `pytorch_lora_weights.*`/`adapter_model.*`/`diffusion_pytorch_model.*` 与非状态 `.safetensors`，`kohya-sd-scripts-lora` 识别非状态 `.safetensors`/`.ckpt`/`.pt` 及标准模型权重；两模板均严格排除 `optimizer.bin`、`random_states_0.pt`、`scheduler.bin`、`scaler.pt`、`training_args.bin`、`rng_state*.pth`、DeepSpeed/FSDP 分片状态、嵌套状态子目录如 `*-state/`/`optimizer_states/` 及启动前历史旧模型，仅产状态文件时不输出 `checkpointPath`）；`python-debug-benchmark`（`isSimulation: true`）明确标明为模拟/调试示例，日志仅写入独立隔离目录（`$STELAXIS_DEBUG_DIR` 或 `$STELAXIS_RUN_DIR/.stelaxis-debug-sim`，若指向或位于 `$STELAXIS_OUTPUT_DIR` 之内直接 exit `2` 拦截），绝不向正式产物目录写入任何文件、绝不生成伪造 `.safetensors` 权重或占位 `.png` 样图，也不上报 `checkpointPath`/`samplePath`。模板经 `GET /templates`、`POST /templates`（禁止覆盖内置 ID 返回 `409`、校验正则防 ReDoS 与 `isSimulation` 布尔类型返回 `400`、带随机后缀原子落盘）、`DELETE /templates/:id`（内置保护返回 `403`）管理；`buildJobFiles` 剔除本机路径并对 `extraConfig` 与全部字符串递归脱敏（零明文密钥落入 `0644` 的 `job_spec.json`）；`POST /env-preview` 恒定以 `'[REDACTED]'` 脱敏所有密钥字段与嵌入令牌。本插件 TS 源码严禁导入 `node:child_process`（`CHILD_PROCESS_IMPORTS=0`）或在本地执行任何未知用户脚本。

3. **数据集提供器（`ctx.registry.registerDatasetProvider(provider)`）**
   - 注册中心支持多槽位并存，多个数据集插件互不覆盖、各自独立启停；涉及文件名的路由须校验单段文件名、`lstatSync` 禁软链与 `fs.realpathSync` 目录边界，写入 `.txt` 标注采用同目录临时文件 + `fsync` + `rename` 原子落盘。
   - Phase 05 参考实现（`stelaxis.dataset-studio`）提供可选 `getDatasetHealth?(idOrName)`、严格 UTF-8 标注状态区分（`ok` / `empty` / `missing` / `read_error`）、批量标注校验与逐字节无损撤销（`POST /:name/captions/batch`、`/undo`）、精确/近似去重（`POST /:name/dedupe`）及 `dataset.ready_for_train` 炼丹直达联动。

4. **云端存储与模型源提供器（`ctx.registry.registerStorageProvider(provider)`，SDK v2）**
   - 支持多槽位并存、停用/热重载自动回收与一次性幂等 `dispose()`；实现 `StorageCloudProvider` 核心接口：`ensureAssetsOnSession`、`listCachedModels`、`evictCacheEntry`、`archiveArtifacts` 与 `checkSourceAccess`（官方实现 `stelaxis.storage-cloud` 详见 §3.5）。

5. **自动化与工作流端口（`ctx.registry.registerWorkflowPort(port)`）与训练工作负载端口（`ctx.registry.registerTrainingWorkload(port)`，SDK v2）**
   - 注册中心支持多槽位并存，同 `port.id` 冲突会被拒绝；插件停用/热重载时自动回收，返回句柄的 `dispose()` 具备一次性幂等保障（重复调用安全无副作用，且同对象实例「释放后重新注册」时再次调用旧句柄的 `dispose()` 不会误删新注册）。
   - **`WorkflowAutomationPort`**：由 `stelaxis.workflow-automation`（Phase 13，已合入主线）实现，提供 `enqueue(req: AutomationJobEnqueueRequest)`（支持 `kind: 'train_single' | 'train_resume' | 'train_grid_sweep'` 及定时、断线接力、低余额切号、完成通知等选项）与 `listQueue(): Promise<AutomationQueueItem[]>`；`stelaxis.trainer-studio` 通过 `ctx.registry.listWorkflowPorts().length > 0` 动态暴露 `hasWorkflowAutomation` 并在前端 Step 3 按需展示 `加入队列` / `批量对比实验` 入口，缺席时自动隐藏零报错。
   - **`TrainingWorkloadPort`（主线已合入）**：定义于 `packages/plugin-sdk/src/{workflow.ts,plugin.ts}` 与 `packages/core/src/{registry/capabilityRegistry.ts,plugins/pluginManager.ts}`，导出 `registerTrainingWorkload` / `getTrainingWorkload` / `listTrainingWorkloads` 与接口方法 `startTraining(payload, { idempotencyKey?, expectedAccountId? })`、`cancelTraining(runId, { stopSession? })`、`findRunByIdempotencyKey(key)`，由 `stelaxis.trainer-studio` 注册并供自动化插件统一调度。
   - **队列与手动启动统一守卫及安全保护**：自动化队列经 `TrainingWorkloadPort.startTraining` 与用户手动 `POST /start` 100% 走同一 `createTrainStartController` 守卫管线——依次执行 `expectedAccountId` 严格校验（显式空值 `400` 拦截；`reuseSession` 指向异账号拒绝零操作；`acquire` 返回不同账号或缺失 `accountId` 会话时置 `foreignOrUnverifiedSession = true` 立即阻断，零 `exec`/`upload`/`mount`/`release`；`trainReattach.ts` 同步核验云端活跃账号归属）、`_idempotencyKey` 幂等查重（命中已有或在途任务直接返回 `deduplicated: true`，不被并发锁误伤 `409`）、并发防重锁、P14 免费 `runPreAcquirePreflight`（0 CU 拦截空数据集/无权底模/低显存/不支持冒烟），以及经 `createG4GuardedProvider` + `evaluateCatchSessionRelease` 统一收口的 G4 / `RTX PRO 6000` 与复用会话全路径零自动释放保护。

6. **长生命周期任务、`RunStatus` 与热重载保护（`ctx.runs`）**
   - **`RunStatus`（14 态）与辅助函数**：`@stelaxis/plugin-sdk` 导出 `ACTIVE_RUN_STATUSES`、`TERMINAL_RUN_STATUSES`、`isActiveRunStatus(status)` 与 `isTerminalRunStatus(status)`：
     - **活跃态（10 态）**：`'preflight'`、`'downloading'`（SDK v2 新增）、`'grabbing'`、`'mounting'`、`'awaiting_auth'`、`'uploading'`、`'installing'`、`'running'`、`'finishing'`、`'cancelling'`。
     - **终态（3 态）**：`'completed'`、`'stopped'`、`'failed'`；另有初始态 `'idle'`（既非活跃也非终态）。
   - 启动云端任务前，需通过 `ctx.runs.acquireGlobalGrabLock(runId)` 获取全局抢卡锁，防止多工作负载并发抢卡冲突。
   - **热重载不误杀原则**：当插件被热重载或停用时，在 `ctx.subscriptions` 的 `dispose()` 中应设置 `pluginDisposing = true` 再 `abort()` 轮询循环，**切勿**把仍在云端运行的任务标记为 `failed` 或释放云卡。
   - 注册幂等的 `ctx.runs.registerReattachHandler(ctx.pluginId, async (run) => ...)`：服务重启或插件热重载完成后，微内核会自动回调该函数无缝恢复监控与 15m 续期看门狗。
   - 当插件拥有任意活跃态任务（含 `preflight` / `downloading`），或正被其他插件的活跃任务依赖时，微内核会以 `HTTP 409 (PLUGIN_IN_USE)` 拦截停用或卸载，并在 `RunOrchestrator` 中防止已达终态的任务被并发更新倒退回活跃态。
   - **全库活跃计数与串行退出守卫语义**：微内核 `RunOrchestrator.countActiveRuns()` 基于 `ACTIVE_RUN_STATUSES` 执行全库 SQL 计数（命中 `idx_runs_status` 索引，不受历史分页或条数上限截断），由 `GET /api/core/health` 通过 `runsActive` 暴露。桌面端退出守卫（`QuitGuardModal` 与统一控制器 `createQuitGuardController`）按严格串行顺序**先完成 `/api/core/compute/sessions?fresh=1`，再读取本地 `/api/core/health`**，使慢会话等待期间新增的活跃任务（含 `preflight` / `downloading`）能被随后的本地健康查询捕获；同时须知**该快照仅代表读取时刻状态，不宣称跨进程绝对原子**。仅当两项查询均成功且无计费云会话、无算力查询错误且 `runsActive === 0` 时才静默退出；存在任意活跃任务、查询失败或返回未知/异常时一律阻止静默退出并弹出确认。
   - **退出守卫统一控制器失效代次与确认权锁**：全部会话有效性与确认生命周期收敛于单一控制器 `createQuitGuardController`（弹窗不复制第二套控制器），通过单调递增代次（`requestSeq` / `lifeEpoch` / `mountSeq` / `promptEpochSeq`）与确认权互斥锁（`confirming` / `confirmed`，经 `isConfirming()` / `isConfirmed()` 及 `onConfirmStart` / `onConfirmEnd` 回调暴露）协同管控——启动新一轮核查（`checkBeforeQuit`，在 `onCheckStart` 之前）、取消退出（`cancelQuit`）、关闭弹窗、作废待决核查（`cancelPendingCheck`）、挂载/卸载（`mount()` / `unmount()`，支持幂等卸载与重新挂载恢复）以及进入确认态（静默自动确认或显式 `confirmExplicitQuit`）均立即令在途旧请求失效（等待 `sessions` 阶段失效后不再补发 `/api/core/health`）并同步清空旧会话快照与有效代次（`validPromptEpoch`）；旧请求收尾仅清理自身请求 ID 而绝不解除新请求的单飞保护；静默退出与显式退出共享确认权锁防止重复确认，`confirmQuit()` 失败抛错后立即复位 `confirming = false`（保持 `confirmed = false`）并触发 `onConfirmEnd(false)`，若未取消/未卸载则仅提交空会话错误态（`billingSessions: []`）供用户重试核查或显式退出（`confirmExplicitQuit` 同时原样抛出异常）。全流程严守单条 SSE 原则，无新增轮询、不假造云会话，也不对无计费云会话的任务新增停卡动作。
   - **防过期会话操作与未决核查/确认态隔离**：刷新/重试核查开始时，`QuitGuardModal` 在 `onCheckStart` 中同步清空旧 `billingSessions`、`providerErrors`、`activeRunsCount`、`checkError` 与 `promptEpoch` 并进入核查态（`checking`）；未决核查期标题明确显示「正在核查运行与云端状态...」并展示核查中提示，隐藏旧会话列表与停卡/重试/显式退出按钮、避免误报活跃，仅保留「取消退出」与关窗（`onClose` 走 `controller.cancelQuit()`）。进入不可撤回确认态（静默自动确认或显式确认）时，`onConfirmStart` 同步清空展示态与代次、收起弹窗并禁用相关操作（确认与停卡期间同步屏蔽 `onClose`）。取消、核查失败、确认失败、卸载重挂与晚到旧回包均不可恢复旧会话操作权；仅最新有效代次（`getPromptEpoch()` 且 `isActionable(promptEpoch)` 为真）可用于显式操作，按钮层与处理函数层（`handleExplicitQuit` / `handleStopAllAndQuit`）双重拦截过期闭包；停卡逻辑严禁读取可能过期的 React 闭包列表，而是从 `controller.getLatestPromptState(promptEpoch)` 读取最新有效会话，经 `stoppingRef` 防双击与并发触发，并在每步停卡及最终确认前复检 `isActionable(promptEpoch)`、每停完一项通过 `syncRemainingBillingSessions(promptEpoch, remaining)`（保持当前代次）同步剩余列表，完整保留既有会话保护与部分停卡失败后的续停能力。

7. **炼丹主线工作负载重构（Phase 08–09 & Phase 14 · `stelaxis.trainer-studio`，向导、全屏专注监控台与预检/底模直下/冒烟闭环）**
   - **清单与模块边界**：保持 `apiVersion: "1"`、`category: "workload"`、`contributes.group: "training"`，侧边栏标签精简为 `炼丹`；Phase 08 删除旧版 `plugins/trainer-studio/src/TrainerInspector.tsx`，**Phase 09 正式删除旧版 `plugins/trainer-studio/src/TrainerRunPanel.tsx`**，Phase 14 增量拆分预检、底模下载与 1 步冒烟模块。全部源码单文件严格 `<= 300` 行、`0 any`、纯 LF 无 BOM、零跨插件源码 `import`（前端零 `setInterval` 单 SSE、零 `zod` 打包进 `client.mjs`）：
     - 后端模块：`src/safetensorsCheck.ts`、`src/artifactPolicy.ts`、`src/driveSync.ts`、`src/fieldGuards.ts`、`src/requestSchemas.ts`、`src/vramMath.ts`、`src/validator.ts`、`src/yamlParser.ts`、`src/urlGuard.ts`、`src/profileImport.ts`、`src/datasetHealth.ts`、`src/preflightTypes.ts`、`src/preflightAuth.ts`、`src/preflightDataset.ts`、`src/preflightVram.ts`、`src/preflightDisk.ts`、`src/preflight.ts`、`src/assetPrep.ts`、`src/assetDownloadProgress.ts`、`src/smokeRecordParser.ts`、`src/smokeTest.ts`、`src/catalogRoutes.ts`、`src/trainLaunch.ts`、`src/trainRunner.ts`、`src/policy.ts`、`src/monitor.ts`、`src/monitorTelemetry.ts`、`src/monitorSamples.ts`、`src/monitorFinish.ts`、`src/sampleRoutes.ts`、`src/runIntervention.ts`、`src/runHistory.ts`、`src/server.ts`。
     - 前端模块：`src/client.tsx`、`src/ui/wizardModels.ts`、`src/ui/wizardTypes.ts`、`src/ui/useTrainerWizard.ts`、`src/ui/Step1DatasetModel.tsx`、`src/ui/Step2ParamsPanel.tsx`、`src/ui/AdvancedParamsDrawer.tsx`、`src/ui/Step3ComputeLaunch.tsx`、`src/ui/ProfileImportModal.tsx`、`src/ui/monitorTypes.ts`、`src/ui/useTrainerMonitor.ts`、`src/ui/FocusMonitor.tsx`、`src/ui/PreflightDownloadBanner.tsx`、`src/ui/SampleGallery.tsx`、`src/ui/RunHistoryDrawer.tsx`。
   - **3 步向导、6 项核心参数与 4 分组高级抽屉（Phase 08）**：
     - 双模式视图：无活跃训练任务时展示 `@stelaxis/ui` `StepWizard`（`1. 数据与模型` → `2. 参数` → `3. 算力与启动`），主标题仅留 `炼丹`（零冗长副标题，参数解释统一收进 `InfoTooltip`）；有活跃训练时切换至全屏专注监控台 `FocusMonitor` 并支持顶栏与「历史记录」抽屉无缝互切。
     - **Step 1（`Step1DatasetModel.tsx`）**：聚合全部已启用训练引擎、扁平 `ModelProfile`、用户自定义预设与旧配方卡片；展示数据集图片数/缺标注/损坏或读错/建议分辨率健康徽章（`hasDatasetProvider === false` 时显示轻提示与跳转插件中心链接）；提供「导入画像」弹窗与自定义画像/预设删除按钮；自动监听 URL `?dataset=<id>`（`search`/`hash`/`popstate`/`hashchange`）与 SSE `dataset.ready_for_train` 自动选中数据集。
     - **Step 2（`Step2ParamsPanel.tsx` + `AdvancedParamsDrawer.tsx`）**：首屏严格直显 **6 项核心参数**（1. 任务名称 `jobName`、2. 触发词 `triggerWord`、3. 总步数 `steps`、4. LoRA Rank `loraRank`、5. 学习率 `learningRate`、6. 分辨率 `resolution` 胶囊选择器）+ `@stelaxis/ui` `VramBudgetBar` + 冲突告警列表（仅当 `conflict.autoFixPatch` 存在时显示「一键修复」按钮；低显存硬错误绝不渲染假修复按钮、仅给换卡指引）+「存为预设」弹窗 + 右上「高级参数」抽屉按钮。`AdvancedParamsDrawer` 基于 `InspectorDrawer` 按 4 分组披露：`训练核心`（`batchSize` / `gradAccum` / `optimizer` / `scheduler` / `dtype` / `seed`）、`显存与量化`（`quantizeMode` / `cacheTextEmbeddings` / `gradientCheckpointing`）、`采样与保存`（`saveEvery` / `disableSampling` / `sampleEvery` / `samplePrompts`）与 `断点与底模覆写`（`resumeCheckpointPath`、`modelNameOrPath`、去重后的引擎 `advancedFields`）。任一参数变更后 250ms 防抖调用 `POST /estimate`（应用 `autoFixPatch` 后立即重算）。
     - **Step 3（`Step3ComputeLaunch.tsx`）**：顶部 3 枚紧凑 `tabular-nums` 数字胶囊展示 `预估显存` / `预估耗时` / `预估 CU`；提供算力插件/显卡/复用会话/最小显存/A100 高显存选择；仅在 `hasStorageCloud === true` 时展示「底模下载源」（云端缓存与镜像源开关）；收尾动作区在 `G4` 或复用会话下强制禁用「完训自动停卡」，仅在 `supportsStorageMount === true` 时展示 Drive 备份选项；存在任意 `severity === 'error'` 冲突或缺少算力/数据集/引擎时禁用「启动训练」并给简短原因；仅在 `hasWorkflowAutomation === true` 时展示 `加入队列` / `批量对比实验` 次级按钮。
   - **前后端唯一真源 REST 契约与共享纯函数（基路径 `/api/plugins/stelaxis.trainer-studio`）**：
     - `GET /catalog`（`200`）：返回 `{ engines, profiles, datasets, providers, presets, hasDatasetProvider, hasStorageCloud, hasWorkflowAutomation, datasetManagePath, gpuTiers, smokeSeenProfileIds }`（`smokeSeenProfileIds` 供前端对支持受控 1 步冒烟的新 Profile 首次默认开启探测；每个 `engines[]` 与 `profiles[]` 项均附只读能力探测产出的 `supportsOneStepSmoke: boolean` 与可选 `smokeUnsupportedReason?: string`），无数据集提供器时 `hasDatasetProvider: false`、`datasets: []`；对不支持 `listModelProfiles` 的旧引擎自动经 `recipeToSyntheticProfile` 合成兼容画像。
     - `POST /estimate`（`200` / `400` / `404`）：接受 `{ engineId, profileId?, recipeId?, hardware, gpuVramGb?, highMem?, config? }`，按显存表（`T4: 15`, `L4: 22.5`, `G4: 96`, `A100: 40` / `highMem: true` 时 `80`, `H100: 80`, `V5E1: 16`, `V6E1: 32`, `CPU: 0`）并对齐 `estimateModelProfileVram` 与 `engine.estimateVramGb` 返回 `{ estimatedVramGb, gpuVramGb, estimatedDurationMin, estimatedCu, vramSegments, conflicts, autoFixPatch?, resolvedConfig }`：
       - **低显存硬错误绝不给假修复**：当 `gpuVramGb < profile.vram.minSupportedVramGb` 或即使降至最低安全配置（支持量化 + TE 缓存 + `batchSize=1` + 最小支持分辨率 + `loraRank <= 8`）仍 `estimatedVramGb > gpuVramGb` 时，注入 `vram-hardware-insufficient`（`severity: 'error'`）并严格压制全部 `conflict.autoFixPatch` 与顶层 `autoFixPatch` 为 `undefined`。
       - **合法自动修复前后一致**：凡附带 `autoFixPatch` 的冲突均经 `evaluateTrainingEstimate` 二次重算验证（含关量化 + 大 batch 复合超限），确保应用补丁后消除对应冲突且不超显存，并剔除 `jobName` / `triggerWord` / `datasetId` 与 `__proto__` / `constructor` / `prototype` 等受保护键。
     - `POST /start`（`200` / `400` / `409`）：与前端 `src/ui/wizardTypes.ts` 导出的共享纯函数（`createDefaultWizardState`、`applyProfileDefaultsRespectingDirty`、`applyRecipeDefaultsRespectingDirty`、`applyAutoFixPatch`、`buildEstimateRequest`、`buildStartTrainRequest`、`pruneUnsupportedDirtyFields`）100% 同源对齐（零测试补字段）；切换画像自动重置目标画像不支持的能力开关并保留未冲突脏字段（含 `seed: 0`），高级抽屉对不支持的量化/TE 缓存/梯度检查点/中途采样/断点续训显式禁用并标明中文原因、对负值/小数/超范围种子即时提示错误且不截断不丢弃；`reuseSession` 命中实况会话时自动按实际会话硬件与 `gpuName` 执行显存校验及 G4 保护；显存硬上限强制按 `resolveGpuVramGb(hardware, { highMem })` 计算（严拒外部伪造高 `gpuVramGb` 绕过低显存拦截，仅允许向下收紧），并与引擎 `vramEstimator.ts` 同步在支持且关闭 `gradientCheckpointing` 时按 `2x` 计入激活显存；全参数与能力校验覆盖顶层与 `extraConfig`（`batchSize` `1..16`、`gradAccum` `1..64`、`loraRank` `4..256`、`learningRate` `(0, 1]`、`steps` `50..50000`、`saveEvery` `1..steps`、`resolution`、`sampleEvery` `1..50000`、`seed` `0..2147483647` 含 `seed: 0` 保留与未填省略，以及 `unsupported-gradient-checkpointing`/`unsupported-te-cache`/`unsupported-mid-sampling`/`unsupported-resume`/`unsupported-quantize-te` 全部按 `severity: 'error'` 输出合法 `autoFixPatch` 并在低显存硬错误时压制）；抢锁与 `provider.acquire` 前严格以 `400` 拦截无算力插件、缺少目录传输、禁用/未知引擎、未知配方、无数据集/空数据集、不支持或不存在的 `resumeCheckpointPath` 与任一 `severity === 'error'` 冲突（`acquire === 0`）；完整透传核心与高级参数至 `spec.extraConfig`（保留 `seed: 0` 与 `gradientCheckpointing: false`，未设 `seed` 时清理残余空值，剔除空 `modelNameOrPath` 与旧 `qtype`），确保真实 `engine-headless-lora`（P06）与 `engine-custom-script`（P07）直接编出与估算 100% 一致的 `job_config.yaml` 与 `_run_train.sh`。
     - `POST /profiles/import` & `DELETE /profiles/:id`：接受 `{ engineId?, raw?, content?, profile? }`、直接 `ModelProfile` JSON 对象或原始 JSON/YAML 文本；`yamlParser.ts` 以零外部新依赖支持映射/序列/内联数组与对象/引号/数字/布尔/注释，严拒锚点 `&`、别名 `*`、合并键 `<<`、标签 `!`、Tab、畸形缩进、重复键、畸形单/双引号标量与键名、孤立 UTF-16 代理项、原型污染键与非法 UTF-8；经 `ModelProfileSchema`、安全 ID、内置 ID 冲突与 `urlGuard.ts`（仅放行公网 `https://`、拦截私网/回环 IPv4 & IPv6 与内网域名 SSRF）校验后委托 `engine.importModelProfile`；`DELETE /profiles/:id` 严格拦截内置画像返回 `400`。
     - `GET /presets`、`POST /presets`、`DELETE /presets/:id`：用户自定义参数预设严格 UTF-8 原子持久化至 `${ctx.dataDir}/user-presets.json`，磁盘损坏时只读降级保留原件；保留 `POST /recipes/import`、`POST /engines/:engineId/check-update`、`POST /confirm-drive`、`POST /cancel` 兼容。
   - **全屏专注监控台、运行态干预、安全采样预览与历史续训契约（Phase 09）**：
     - **结构化遥测、二进制完整性校验、独立 Drive 最终落盘刷新核验与零破坏 P02 兼容（`safetensorsCheck.ts` + `artifactPolicy.ts` + `driveSync.ts` + `monitor.ts` + `monitorTelemetry.ts` + `monitorSamples.ts` + `monitorFinish.ts`）**：保留 `monitorRemoteAndFinish` / `ActiveRunControl`（增量扩展可选 `resumeInputFingerprint?: WeightFingerprint`）既有字段、Python `POLL_WRAPPER_RE` 分块包装与每轮 1 次 `updateRun` 契约，零破坏宿主 `apps/server/tests/p02-monitor-*.test.ts`；消费 `engine.parseTelemetryLine`（回退 `parseLogLine`）采集 `step`/`totalSteps`/`loss`/`lr`/`vramUsedGb`/`speedText`/`checkpointPath`/`samplePath`/`oomDetected`，严格成对采集 Loss 并在 200 点上限裁剪（断线/重附着不失点）；对 `train.checkpoint.saved`（按 `remotePath`）与 `train.sample.ready`（按 `(runId, remotePath)`）严格去重；发现新样本图时经 `downloadAndRegisterSample` 异步安全下载至 `${ctx.dataDir}/previews/<safeRunId>/<safeFile>`（临时文件写完校验非软链非空且 `realpathSync` 受限再原子重命名，0 字节或下载失败删除临时文件且不发假事件）。独立模块 `safetensorsCheck.ts` 仅用 `fs.openSync`/`fs.fstatSync`/有界 `fs.readSync` 读取前 8B 小端头长度与 JSON 头（绝不把整份大模型读进内存，且设最大头长防 OOM），严格校验非软链、非空、合法 JSON 对象、`__metadata__`、至少 1 个张量、16 种合法 dtype×shape 字节数、非重叠 `data_offsets` 与精确文件长度 `8n + headerLen + maxEnd === fileSize`（拦截空文件、短头、超大声明头、无张量、截断与尾部脏字节），并导出紧凑 Bash 校验片段 `buildBashSafetensorsCheckSnippet()` 供远端/模拟 Drive 复用。`artifactPolicy.ts` 作为单源共享策略（由 `monitorFinish.ts` 重导出 `parseWeightStep` 保兼容），新增 `corrupt_safetensors` 与 `corrupt_archive`（拦截断/缺失 EOCD 的 PyTorch ZIP `.pt`/`.ckpt`），兼容完整 `.safetensors`/`.ckpt` 与合法 `.pt` 模型权重（如 `case_300.pt`/`lora_model.pt`/`adapter_model.pt`），彻底拦截截断/损坏模型、优化器/调度器/缩放器/RNG/训练状态/元状态/临时文件/排除目录（含对 PyTorch ZIP 归档的有界纯优化器内容识别），并导出单源 `buildBashArtifactFilterSnippet()` 确保 TS 与 Bash 过滤 100% 同口径；`engine-custom-script` 将续训输入隔离至 `${remoteRunDir}/resume` 脱离输出树，`trainLaunch.ts` 与 `trainRunner.ts` 在 `POST /start` 抢卡前用 `validateResumeCheckpointFile` 拒收截断/损坏 `.safetensors`、损坏归档、非模型、软链或 0 字节 `resumeCheckpointPath`（`400`），上传续训输入前采集 `WeightFingerprint` 写入 `ctrl.resumeInputFingerprint` 与 `run.config.__stelaxisResumeInputFingerprint`（跨 `reattach` 持久恢复，并由 `runHistory.ts` 严格剥离），按任务 ID 物理隔离本地与 Drive 产物目录（`<outputRoot>/<safeJobName>__<runId>` 并记录 `run.config.localOutputDir`，绝不删改历史目录原件），并均传入 `requireVerifiedRecovery: true`；`monitor.ts` 15m 增量备份与收尾链路均彻底移除 `cp -u`/`cp -ru`，且早停态绝不把 `exitCode === 143`（SIGTERM）、`137`（SIGKILL）、`124`（超时）或缺失 `train.exit`（`null`）当成功跳过核验；独立模块 `driveSync.ts`（`buildDriveSyncScript` + `syncOutputsToDrive`，返回 `{ syncedDrive, driveWeights, failureReason?, readbackVerified?, flushFailed?, skippedCorruptCount? }`）零 `cp -u`/`cp -ru`，在复制前与读回后复用 `buildBashSafetensorsCheckSnippet()` 拦截截断/损坏 `.safetensors`（混合目录跳过截断文件、仅交付完整合法模型），经临时文件原子强覆盖（`cp -f` + `mv -f`）+ `sync` + 逐字节 `cmp -s` 与目标 SHA-256 读回校验输出 `STELAXIS_DRIVE_VERIFIED:<sha256>:<size>:<rel>`（免疫同大小但目标 `mtime` 更新的陈旧文件）；复用会话仅执行 `sync`（输出 `STELAXIS_DRIVE_FLUSH_SKIPPED_REUSED`，绝不对复用卡强制卸载），普通会话执行 `drive.flush_and_unmount()` 时绝不吞错——任何刷新异常输出 `STELAXIS_DRIVE_FLUSH_FAILED:<err>` 并以非 0 终止、严禁输出 `STELAXIS_DRIVE_SYNCED`，精确区分「读回一致」与「最终落盘刷新失败」；`monitorFinish.ts` 在严格模式下经 `artifactPolicy.ts`、下载前后 SHA-256 快照比对与 `resolveResumeInputFingerprint` / `isUnchangedResumeInput` 仅承认本次新产出/变更的完整有效模型权重（混合存在完整与截断文件时仅交付完整文件，彻底拦截截断/损坏模型、日志/`metrics.json`/优化器与训练状态/0 字节/软链逃逸/本地未更新旧权重/无论改名与否的原封未动续训输入，目录缺失一律判失败），优雅早停 `filterVerifiedWeights` 强制核验当前步完整有效模型权重（拒绝低于当前步数的旧步权重、截断当前步或早停前既有无步数检查点）；按实际可恢复副本确认交付与自动释放——双副本均成功则同时落盘 `localOutputPath` 与 `driveOutputPath`；仅本机成功而 Drive 同步/刷新失败则置 `completed`、`localOutputPath` 有值、`driveOutputPath: undefined` 并明确反馈以本机副本为准；仅 Drive 成功且最终落盘刷新通过则置 `completed`、`localOutputPath: undefined`、`driveOutputPath` 有值并反馈以 Drive 副本为准；上述有效交付方发射 `train.artifact.delivered` 并按 `shouldAutoStopAfterFinish()` 停卡（严保 `G4`/`RTX PRO 6000` 与复用卡零释放）；若本地与 Drive 均无任何可确认的完整有效模型副本，一律置 `failed`、`autoStopped: false`、`localOutputPath: undefined`、`driveOutputPath: undefined`、**零 `provider.release()`**、禁发 `train.artifact.delivered` 并清晰写明本地与 Drive 各自失败及保卡原因（不传 `requireVerifiedRecovery: true` 且非早停的旧 P02 直调保持原行为）。
     - **安全样本预览路由（`sampleRoutes.ts`）**：`GET /runs/:id/samples/:file` 严格校验 `runId` 归属 `ctx.pluginId` 且安全单段、`file` 严格单段无 `/`/`\\`/`..`/空字节/`%` 且扩展名仅 `.png`/`.jpg`/`.jpeg`/`.webp`（拦截 `.svg`/`.html`/`.txt` 等），经 `lstatSync` + `fs.realpathSync` 严格限定于 `${ctx.dataDir}/previews/<runId>`（拦截软链与 Windows Junction 逃逸），缺图或 0 字节返回 `404`，正常返回二进制 Buffer + 正确 `Content-Type` + `X-Content-Type-Options: nosniff`。
     - **训练干预路由（`runIntervention.ts`，命令已发与权重已保存分离）**：
       - `POST /runs/:id/graceful-stop`：仅 `run.status === 'running'` 且有活跃 `ctrl`/`session` 放行；并发重复点击或与强停竞态返回 `409`；引擎未实现 `buildGracefulStopScript` 返回 `400`（绝不降级盲停卡）；发起时记录 `gracefulStopStep` 与 `preGracefulCheckpoints` 快照，以 `{ timeoutMs: 120_000, ignoreCancel: true }` 执行 `engine.buildGracefulStopScript(runCtx)` 并严格解析退出码与 `STELAXIS_GRACEFUL_STOP_STATUS=`：超时或 `exitCode === 124` / `forced_kill` 置 `gracefulStopOutcome = 'forced_kill'` 并返 `504`、缺失进程 `not_running` / 非 0 退出 / `ok === false` 返 `502`，均立即置 `failed`、`autoStopped: false`、零释放云卡、绝不报已保存或完成；仅当远端自行退出（`exited_gracefully` 且 `exitCode === 0`）时返 `200`，且响应、日志与前端弹窗/toast 均诚实提示「已发送优雅早停指令，等待进程落盘并核验当前步权重」，最终是否保存成功完全交由 `monitorFinish.ts` 严格核验落盘当前步非空权重定夺。
       - `POST /runs/:id/sample-now`：载荷 `{ prompt?: string }`（校验字符串类型、上限 1000 字符与禁控制字符，非法返 `400`）；仅 `run.status === 'running'`、有活跃会话、非早停/中止中（否则 `409`）、引擎实现 `buildOnDemandSampleScript` 且当前 `ModelProfile.capabilities.supportsMidSampling !== false`（否则 `400`）放行；并发 `ctrl.sampleInFlight` 返 `409`；执行 `engine.buildOnDemandSampleScript(runCtx, prompt)`，若输出含样本路径则复用 `downloadAndRegisterSample` 安全入库并返 `sample`/`previewUrl`。
       - `POST /cancel`（兼容原路径并挂别名 `POST /runs/:id/cancel`）：保留 `kill -TERM` + `ignoreCancel: true`；在 `gracefulStopInFlight` / 已 `cancelling` / 已终态返回 `409` 防竞态；若用户传 `stopSession: true` 但命中受保护的 `G4`/`RTX PRO 6000` 或复用会话，强制保留云卡（`stopSessionRequested: false`、`sessionProtected: true`、`protectedReason: 'protected_gpu' | 'reused_session'`），并在 `monitorFinish.ts` 同步兜底禁释且对 `provider.release()` 异常如实记 `autoStopped: false` 不吞错。
     - **历史记录、按任务隔离归属核验、参数复现与断点续训路由（`runHistory.ts`）**：
       - `GET /runs/history`（可选 `?limit=50`）：返回 `{ ok: true, runs }`，每条附 `run`、`localOutputPath`、`localOutputExists`、`latestCheckpoint`、`canResume`、`resumeBlockedReason?`、`supportsResume`、`supportsMidSampling`、`supportsGracefulStop`、`sampleCount` 与 `lossHistory`。
       - `POST /runs/:id/resume`（可选 `{ mode?: 'resume' | 'reproduce' }`）与 `GET /runs/:id/reproduce`：绝不合并或回退扫描当前输出根下的同名目录 `<outputRoot>/<safeJobName>`；仅扫描任务自身明确记录的专属目录（`run.metrics?.localOutputPath`，或缺失时仅当 `run.config?.localOutputDir` 显式携带本任务 `run.id` 且含真实非空产出），未记录专属目录（如失败无产物任务或归属不明历史记录）返回 `localOutputPath: null, canResume: false` 且续训返 `400`；在全量训练历史（`limit: 200`）中检测到多条不同任务记录规范化后完全相同的非隔离产物目录时判定归属不明，禁止自动续训（`canResume: false`，`POST /runs/:id/resume` 返 `400`）且绝不删改历史原件；复用 `artifactPolicy.ts` + `safetensorsCheck.ts` 安全扫描完整有效模型权重（支持完整 `.safetensors`/`.ckpt`/合法 `.pt` 模型，自动跳过截断/损坏高步权重改选完整低步模型；若目录仅存截断或损坏模型则置 `canResume: false`、以 `resumeBlockedReason` 明确提示「本地产物目录中的模型文件已截断或损坏，无法自动续训」且 `/resume` 返 `400`；同时跳过优化器与训练状态文件、纯优化器归档、排除目录、未变更续训输入原件、0 字节与软链逃逸），数值步数均可解析时优先按 `step` 降序选中最高步数权重（免疫文件复制/同步导致的 `mtimeMs` 颠倒），同步数或无步数再按 `mtimeMs` 与文件名排序；不支持续训或无有效非空模型权重返 `400`；`wizardPatch` 严格剥离内部指纹键并逐字段保真 **`seed: 0`**、**`gradientCheckpointing: false`**、**`cacheTextEmbeddings: false`**、**`disableSampling: false`**、**`autoStopOnFinish: false`**、`quantizeMode` 与 `extraConfig`；复现模式严格不含 `resumeCheckpointPath`。
     - **全屏专注监控台前端（`FocusMonitor.tsx` + `SampleGallery.tsx` + `RunHistoryDrawer.tsx` + `useTrainerMonitor.ts` + `monitorTypes.ts`）**：顶部 6 节点推进条（`抢卡 → 预检 → 下载 → 安装 → 训练 → 交付`）、4 枚 `tabular-nums` 指标胶囊、响应式双栏主区（1280×800 双栏 / 800×720 单栏零溢出）、左侧 `MetricSparkline` Loss 曲线（200 点）+ 按步分组并支持放大双步对比与缺图降级占位的 `SampleGallery`、右侧默认 8 行折叠终端日志、失败态完整换行展示截断/损坏或 Drive 刷新失败等产物核验失败原因与「云卡已保留，未自动释放」保卡标识（失败态绝不渲染交付横幅；完成态 `artifact-banner` 按实际可恢复副本明确标注「本机副本」「Drive 副本」或「本机 + Drive 双副本」，不展示已失败的 Drive 路径，并在本机成功但 Drive 刷新失败时醒目提示以本机副本为准）、分层操作钮（`立即采样`、`优雅早停` 二次确认弹窗与 toast 诚实提示已发指令等待落盘核验当前步权重、`强制停止` 二次确认弹窗区分留卡/停卡及 G4/复用卡保护提示）、保留 `awaiting_auth` Drive 授权横幅；`RunHistoryDrawer` 支持按 `runId` 隔离日志/样本切换查看历史任务、直显合法可续训模型权重文件名（含 `.pt` 模型与步数）并清晰标示截断/损坏模型、非模型状态/未变更续训输入/归属不明/无专属目录禁续训提示、一键「复现参数」与「从最新权重续训」（经 `applyRunConfigToWizardState` 完整保真 `seed: 0` 与全部显式关闭开关），全程单条 SSE 零轮询、零 `setInterval`、零 `zod` 进前端。
   - **P04–P07 联动与 G4/早停/零丢数据保护**：完整保留 `policy.ts` 中的 `shouldAutoStopAfterFinish()`、`isDownloadNonEmpty()`、取消时 `kill -TERM` `ignoreCancel: true` 与重启重附着；新增 `isProtectedGpu(hardware, gpuName)`（同步识别 `G4` 与 `RTX PRO 6000` 别名）与 `shouldReleaseOnPrelaunchFailure()`，对 `G4` 实例无论启动前/中失败、强停、早停还是训练完成均严禁自动释放或自动停卡（与 P04-0025 算力层 `G4_AUTO_RELEASE_PROTECTED` 双重保险）。

### 3.4 配置迁移、安全边界与 SDK v2 契约（Phase 01–02）

- 声明 `settingsSchemaVersion` 后，可实现可选的 `onMigrateSettings(fromVersion, toVersion, currentValues, ctx?)`；微内核会在 SQLite 事务内完成原子升级与并发保护。
- 敏感键（`secret: true` 或 `type: 'password'`）在接口响应与日志中一律自动脱敏；同键更新不会降低既有密级，写入 `'__REDACTED__'` 不会覆盖已有密值。
- 诊断信息与异常消息会自动剥离 URL 凭据、Authorization/Cookie 头与常见 Token 前缀后再展示，但插件仍应尽量在源头避免打印敏感内容。

> [!NOTE]
> **Phase 02 已落地范围与阶段边界**：除 Phase 01 的 SDK v2 契约/纯函数与微内核最小兼容外，**Phase 02 已落地**：
> - `GET /api/core/capabilities` 增量字段：`supportsModelProfiles`（按引擎是否实现 `listModelProfiles`）、`storageProviders`、`workflowPorts`、`hasStorageProvider`、`hasWorkflowPort`（缺席时严格返回 `200 OK`、空数组与 `false`）；
> - `GET /api/core/plugins` 增量字段：`groups`（6 组确定性集合聚合与可选依赖摘要）与 `navigation`（自动剔除 `hiddenInSidebar === true`，同时保留 `plugins[]` / `groups[]` 完整详情与路由）；宿主 `AppShell.tsx` 同步执行 `hiddenInSidebar` 过滤与确定性排序；
> - `GET /api/core/diagnostics` 增量诊断、全协议统一线性脱敏、非 `Error` 零序列化与注册表严格隔离：自动纳入算力、数据集、存储与自动化提供器探测（缺席时返回 `compute:none` / `datasets:none` / `storage:none` / `automation:none` 的 `info`、`ok: true` 项；已启用且未被插件自身同前缀诊断覆盖时，经 `Promise.allSettled` 聚合 `datasets:summary`、`storage:summary`、`automation:summary`）。`apps/server/src/coreDiscoveryRoutes.ts`（仅含 `import type`，无运行时相对导入）导出 `formatErrorDetail(reason)`，彻底避免对任意非 `Error` 异常对象（含 `Object.create(null)`、循环引用、数组、`Proxy`、含长密码或嵌套请求头对象及抛错 getter）调用 `JSON.stringify` 或裸调 `String(reason)`——仅非数组对象检查自有 string `message` 并脱敏，否则按原型返回 `'诊断检查返回不可序列化异常'`（无原型）或 `'诊断检查返回结构化异常'`；`symbol` 经 `Symbol.prototype.toString.call` 脱敏，`function` 返回 `'[function]'`，`number`/`boolean`/`bigint` 转串后有界脱敏，`Error` 仅安全读取 `message`（空则按白名单错误类名或 `'诊断检查返回异常'` 回退）。文本清洗 `sanitizeDiagnosticText` 基于前向线性扫描（`scanReplace` 与 `redactUrlCredentials`，消除 ReDoS 与 4096 字符先截断绕过），统一**先全量脱敏、后压缩空白并有界截断至 `240` 字符（超长末尾加 `'...'`）**，覆盖**全协议** `[a-zA-Z][a-zA-Z0-9+.-]{0,15}://`（含 `http`/`https`/`ws`/`wss`/`socks4`/`socks4a`/`socks5`/`socks5h`）URL 凭据（含用户名、明文 `@`、截断无 `@` 非 1–5 位端口凭据与 `%40`/`%3a` 编码凭据）、引号/单引号/转义/未闭合引号与非引号标量键值、`(Proxy-)Authorization` / `Cookie` / `Set-Cookie` / `X-*` 头及驼峰/复合/`%` 编码敏感键、`Bearer`/`Basic`、已知令牌前缀（`hf_`、`ghp_`、`gho_`、`github_pat_`、`sk-`、`AIza`、`ya29.`、`AKIA` 16 位访问键）与允许 `=` 两侧水平空白的敏感查询参数 / `K=V`，并对已脱敏 `[REDACTED]` 保持二次清洗幂等。`packages/core/src/registry/capabilityRegistry.ts` 的 `CoreCapabilityRegistry.collectDiagnostics()` 将每个回调封装进永不抛错的 `runDiagnosticCallback(pluginId, fn)` 并外层叠加 `Promise.allSettled`，逐回调严格隔离同步 throw 与异步 reject（含 `Object.create(null)`、含密/循环对象、非数组或全畸形数组返回），单项单独产出 `id: '${pluginId}:diagnostic-error'`、`ok: false`、`severity: 'warning'` 告警且完整保留其余健康诊断；注册表侧同样零 `JSON.stringify`、采用同一全协议线性 URL 凭据与 `%` 编码键/用户名/查询参数/`AKIA` 脱敏契约，并按白名单字段拷贝有效诊断项（清洗 `id`/`label`/`detail`；路由层读取注册表结果时会再次清洗 `detail`）。`list*` 读取与单提供器异常均隔离降级为 `ok: false`、`severity: 'warning'`，永不返回 HTTP 500，同时保留正常中英文故障描述。
> - **算力代理展示源头脱敏与传输解耦（`plugins/provider-colab/src/wslProxyBridge.ts`）**：新增导出 `formatProxyEndpointForDisplay` 与 `formatProxyUrlForDisplay`（仅用于 `detail` 与 `upstreamProxy` 展示/诊断，不改动 `parseWindowsProxyServer`、`parseProxyEndpoint`、`ensureBridge` 及 `effectiveProxyUrl` 真实代理连接与传输逻辑）——允许协议 `http`/`https`/`socks4`/`socks4a`/`socks5`/`socks5h`，有效地址严格输出 `scheme://host:port`（IPv6 加方括号），剥离凭据、`%` 编码 userinfo、路径、查询参数与片段；含 `=` 的直连 URL 在展示回退分支单独解析；非字符串、空值、非法协议/端口、host 含危险字符、无效 IPv6 以及无显式端口的非 HTTP(S) 代理（如未带 `:port` 的 `socks5://...`）一律返回 `'已隐藏无效代理地址'`，禁止回显无效原文或子串。`resolveImpl` 覆盖自定义有效/无效、直连、系统代理复用、桥接与失败全路径；构造函数支持可选 `WslProxyBridgeDeps` 探针注入（`probeGoogleFromWsl`、`isWindowsTcpReachable`、`detectWindowsSystemProxy`、`ensureBridge`），组件单测仅注入假对象而不触达真实代理、账号、系统设置或网络。
> - `onMigrateSettings` 激活前原子迁移与 `_schemaVersion` 防降级/防篡改语义（SQLite `BEGIN IMMEDIATE` 事务内执行版本、键值内容与密级 CAS 校验、单源同键密级单调 `MAX(settings.is_secret, excluded.is_secret)`、无钩子升版原地升密、双重遮罩兜底，以及迁移/热重载清单阶段封闭白名单异常类别安全摘要与并发冲突可操作提示保留）；
> - `RunRecord.metrics` 增量持久化：`lossHistory`（`MAX_LOSS_HISTORY_POINTS = 200` 点滑动窗口，单条解析事件成对采集并每轮单次 `updateRun` 批量提交）、`samples`、`preflightOk`、`downloadProgress`。
>
> **阶段边界**：Phase 03 已完成 `@stelaxis/ui` 新组件、已有控件升级与 Web 宿主页面文案清洗（详见 §4.2 / §4.3）；**Phase 04 已完成 `stelaxis.provider-colab` 无感算力池独立重构**（保持 `apiVersion: "1"` 零破坏既有发现/清单测试与 `/api/control/*` 10 条透传路由）：新增 `accountRouter.ts`（`selectBestAccount` fail-closed 过滤 `balanceCu === null`/`!Number.isFinite`/`usageStale`/`<= minBalanceCu`/并发上限/412（10m）与 503（2m）冷却窗，支持 `stickyPreferred` 与 `AccountCooldownTracker`）、`proxyDisplay.ts`/`proxyProbe.ts`/`proxySubprocess.ts` 模块化拆解与 `WslProxyBridge` 单飞锁（合并 `forceProbe: true` 防双启）+ 10s 窗口有界退避自愈（`1s -> 2s -> 4s`，`reportNetworkFailure`、异常退出/连续上游失败自动重探 Windows 代理端口并保持 P02 脱敏零泄露、`stop()` 清理全部定时器与子进程）、`provisioner.ts`/`provisionerOps.ts`/`provisionerGuards.ts`/`allocErrorClassify.ts`/`pendingReconcile.ts`/`provisionerPostAlloc.ts`/`pendingAllocStore.ts`/`ledger.ts`/`server.ts` 修复同账号未传 `reuseSession` 重名覆盖漏计费（409 拦截与账本防覆盖双保险、异账号隔离）、严格按每会话账号状态文件核实新端点归属（禁止单凭 `before/after` 差集认领或释放并发无关端点/多端点；当分配命令返回非明确拒绝错误如超时、`ETIMEDOUT`/`ECONNRESET`/网络断开/进程中断/`408`/`500`/`502`/`504` 或未知 stderr 时，即使首次远端列表查询返回 `{ ok: true, assignments: [] }` 且状态文件暂无新端点仍判受理未知 `unknown_outcome`，与查询失败 `!before.ok || !after.ok` 一律立即挂起且绝不重试，在独立 `pendingAllocations` 持久化 `accountId`/`idempotencyKey`/`sessionName`/`hardware`/`endpoint: knownEp ?? null` 并兼容最小 mock 账本，刷新可通过 `UsageTracker.refreshAll()` / `reconcilePendingAllocations()` 核对延迟出现的实例而不误删不误停，未核清前同键/同名重交与跨重启均禁另开/释放/重启/停卡；严格按实际下发 `runWslScript` 时点区分取消：提交前取消（入口、前置校验、额度刷新、`ensurePatched`、`allocationGate`、`before` 查询及 `slotLock.acquireRead` 后下发前最后瞬间）不发请求、不留锁并抛 `开卡已取消`；一旦已下发且非明确拒绝（含提交后取消、超时、首次远端列表暂空或 `runWslScript` 抛出异常）即使 `signal.aborted === true` 仍判受理未知并持久化待核记录（可及则补读状态文件端点，并发刷新与迟到端点原地合并且不复活已清记录），零释放、零停卡、零重试；明确服务端拒绝如 HTTP `400`/`401`/`403`/`412`/`429`/`503`/配额不足/无可用 GPU/账号被拒且无新增端点时（即使伴随取消）不留锁、同键可重交；`runWslScript` 返回成功但收尾取消时 G4 保卡留待核，普通非 G4 卡及时释放已确认归属实例防空烧费（释放失败则降级留待核））、G4 连接后遇探针失败/超时/取消严禁主动释放、重启或停卡且仍记住已分配 G4（同键/同名重交与跨重启未核清前一律拒开新卡、零释放/停卡，无关 `idempotencyKey` 与正常 `control` 同卡复用不受影响）、提供方 `ComputeProvider.release()` 增加 G4 与延迟待核清 G4 自动释放硬保护（导出 `createColabComputeProvider`、`isProtectedG4ReleaseSession`、`G4ReleaseProtectedError` / `G4_AUTO_RELEASE_PROTECTED`，拦截针对 G4 及未知端点待核清 G4 的自动 `release()` 并记录告警通知、零调用 `stopSession`，保留普通非 G4 卡费用保护与人工手动停卡路由 `POST /stop`）、HTTP 503 在 `autoRetry: true` 时可按排队策略重试而在 `autoRetry: false` 时严格只申请 1 次不重试、跨账号同 `idempotencyKey` 重放按归属账号严格核对身份与活跃账号（禁止拼接异账号邮箱，未核准正确账号时以错误/409 拒绝复用与新开卡，普通同账号复用正常）、开卡前身份/余额 fail-closed 预检、`AbortSignal` 可立即中断孤儿核查、无活跃隧道冲突时的单轮 `autoSwitchAccount` 切号接力（`attemptedAccountIds` 防环路），以及 `driver.ts`/`server.ts` 新增 `selectBestAccountForTier(tier)`、`GET /pool-summary`（`{ ready, totalBalanceCu, burnRatePerHour, activeSessionsCount, proxyMode, activeAccountEmail, ... }`）与 `POST /accounts/auto-select`（有活跃隧道默认返回 409 冲突保护），前端同步落地 Apple 极简双层结构（`TopbarWidget` 消费 `/pool-summary`、`SetupChecklist` 就绪隐身与单行异常条、`GuardDefaultsTab` 3 组折叠 + `InfoTooltip`、`SessionsTab` 零 `setInterval`）。**Phase 05（`stelaxis.dataset-studio`）、Phase 06（`stelaxis.engine-headless-lora`）、Phase 07（`stelaxis.engine-custom-script`）、Phase 08–09（`stelaxis.trainer-studio` 3 步向导、全屏专注监控台、运行态干预、安全预览与历史续训重构，详见 §3.3 第 2、3、7 项）、Phase 10（`stelaxis.workload-comfyui`）、Phase 11–12（`stelaxis.storage-cloud`，详见 §3.5）、Phase 13（`stelaxis.workflow-automation` 及 `TrainingWorkloadPort` / 统一启动与保卡守卫，详见 §3.3 第 5 项）与 Phase 14（训练前免费预检、云端底模直下/缓存命中/降级与可选 1 步冒烟闭环，详见 §3.6）均已合入当前主线基线**，8 个官方内置插件已齐备。

1. **声明式模型画像（`ModelProfileSchema`）与显存估算**
   - `ModelProfileSchema`（`schemaVersion: 2`）用于以声明式结构描述模型资产与默认训练配置：要求至少包含 1 项 `assets`（支持 `sourceType`: `'huggingface' | 'modelscope' | 'civitai' | 'direct_url' | 'local_path'`，可选 64 位十六进制 `sha256`）、正数显存规则 `vram`（`VramRuleSchema`），以及**必填对象** `capabilities`（`ModelProfileCapabilitiesSchema`）与 `defaults`（`ModelProfileDefaultsSchema`）。需要沿用内部默认值时须显式传入 `{ capabilities: {}, defaults: {} }`（内部子字段自动回填默认值，且 `tags` / `quantizeModes` / `supportedResolutions` / `advancedFields` / `conflictRules` 等数组均为独立新实例）；缺任一项或缺两项均会被 `ModelProfileSchema` 校验拒绝。
   - **60 字冲突提示上限**：`ParamConflictRuleSchema.message` 在 Zod 层强制上限 **60 字符**（`PARAM_CONFLICT_MESSAGE_MAX_LENGTH = 60`），可选提供 `autoFixPatch` 供前端一键修复，避免冗长报错文案。
   - **纯函数保守显存估算**：`@stelaxis/plugin-sdk` 导出 `estimateVramFromRule(input)` 与 `estimateModelProfileVram(profile, config?)`（默认 CUDA 基线 `VRAM_CUDA_BASELINE_GB = 1.2` GB），按 `modelGb - teOffloadSavingGb + batchActivationGb + loraOverheadGb + cudaBaselineGb` 计算 `VramEstimateBreakdown`。`estimateModelProfileVram` 采用严格保守估算语义：仅当 `config.quantize !== false`、`profile.capabilities.supportsQuantize === true`，且有效量化模式（`config.quantizeMode ?? profile.defaults.quantizeMode` 去除首尾空白后）非空、大小写无关不等于 `'none'` 并命中 `profile.capabilities.quantizeModes` 时，才计入 `quantizedModelGb`，否则一律保守计入 `baseModelGb`；仅当 `profile.capabilities.supportsTeCache === true` 且开启文本缓存（`config.cacheTextEmbeddings ?? profile.defaults.cacheTextEmbeddings` 为真）时，才扣减 `teOffloadSavingGb`（否则扣减 `0`），绝不给能力禁用、`'none'` 或未知模式虚减显存。

2. **全站联动事件总线（`StelaxisEvent` v2）**
   - `StelaxisEvent = StelaxisEventV1 | StelaxisEventV2Additions`，在保留既有 7 个 v1 事件（`plugin.changed`、`run.updated`、`run.log`、`compute.changed`、`dataset.changed`、`settings.changed`、`notification`）的基础上，增量新增 8 个跨插件联动事件：
     - 存储与缓存：`storage.download.progress`（携带 `runId?` 与 `progress: CloudDownloadProgress`）、`storage.cache.changed`
     - 数据集联动：`dataset.ready_for_train`（`datasetId`、`datasetName`）
     - 训练里程碑：`train.checkpoint.saved`（`runId`、`step`、`remotePath`、`syncedLocalPath?`）、`train.sample.ready`（`runId`、`step`、`previewUrl`）、`train.artifact.delivered`（`runId`、`jobName`、`loraFiles`、`comfyImported`）
     - 创作与自动化：`comfyui.ready`（`runId`、`localUrl`、`sessionName`）、`workflow.queue.updated`（`activeCount`、`queuedCount`）
   - 服务端 `ctx.events.emit` / `ctx.events.on` 与前端 `host.subscribe` 均享受判别联合类型收窄；仅订阅 v1 事件的旧插件无需改动。

3. **`ctx.registry` 缺席返回 `null` / `[]` 降级规范**
   - 六类能力槽位查询统一遵循缺席零异常约定：`getComputeProvider` / `getTrainingEngine` / `getDatasetProvider` / `getStorageProvider` / `getWorkflowPort` / `getTrainingWorkload` 未命中时返回 `null`；对应 `list*()` 返回 `[]`。
   - 调用方必须在 TypeScript 严格模式下显式处理缺席分支：例如无 `StorageCloudProvider` 时退回引擎内置下载与本地输出目录；无 `WorkflowAutomationPort` 时隐藏排队/批量入口仅保留单次即时运行，绝不假设目标插件已安装或启用。

4. **配置 Schema 原子迁移钩子（`onMigrateSettings` 与 `_schemaVersion` 语义）**
   - 在 `stelaxis.plugin.json` 中声明正整数 `settingsSchemaVersion`（例如 `2`），并在服务端入口按需导出可选钩子 `onMigrateSettings(fromVersion, toVersion, currentValues, ctx?)`：

     ```ts
     import { defineServerPlugin, type PluginManifest } from '@stelaxis/plugin-sdk';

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
     - **同键写入密级单调规则、双重遮罩与防占位符写回**：`packages/core/src/db/settingsStore.ts` 导出单源写入函数 `writeScopeSetting(db, scope, key, value, isSecret = false)`（抽取无嵌套事务内层辅助函数 `upsertSettingRowInTx`），供 `StelaxisDatabase.setSetting`（插件 `ctx.settings.set`）与 `applyScopeSettingsPatch`（HTTP `PUT /api/core/settings/:scope`，单笔 `BEGIN IMMEDIATE` 事务，`null`/`undefined` 删除键）共用。写入 SQL 执行原子单调规则 `is_secret = MAX(settings.is_secret, excluded.is_secret)`：无论是插件 `ctx.settings.set`、HTTP `PUT`、`db.setSetting` 还是跨重启同键更新（含改值与清单从 `password` 改为 `text`），**普通更新绝不将已有 `is_secret = 1` 降为 `0`**。当 `value === REDACTED_SECRET_PLACEHOLDER`（`'__REDACTED__'`）且有效密级为 `1` 时，**绝不把 `'__REDACTED__'` 写入 `value_json`**（`commitMigratedSettings` 亦同步执行该防覆写兜底；若既有 `is_secret === 0` 且此次声明为密键，则原地 `UPDATE settings SET is_secret = 1` 保留原值升密）。`GET /api/core/settings`（覆盖 `core` 与全部含设置项插件，不限状态）与 `PUT` 回包均按“清单声明 + 存储 `is_secret = 1`”双重遮罩；内部插件 `ctx.settings.get` / `ctx.settings.getAll` 与 `db.getScopeSettings(scope, false)` 始终取未脱敏真值。`serializeSettingValue` 与 `settingsStore.ts` 抛出的全部 `Error` 均不回显原始设置值或 `JSON.stringify` 原文，仅报告键名与安全类别。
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
   - 官方 8 个内置插件均声明 `contributes.group`：`provider-colab` → `'compute'`，`storage-cloud` → `'storage'`，`dataset-studio` / `trainer-studio` / `engine-headless-lora` / `engine-custom-script` → `'training'`，`workload-comfyui` → `'comfyui'`，`workflow-automation` → `'automation'`（无需硬编码插件 ID 即可准确区分同属 `category: 'workload'` 的两条主线，老 v1 插件保持 `apiVersion: "1"` 零破坏兼容）。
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

### 3.5 官方插件 `stelaxis.storage-cloud`（Phase 11–12 多源云端直下、持久化缓存复用与产物多目标归档）

- **清单契约**：`id: "stelaxis.storage-cloud"`、`apiVersion: "2"`、`category: "storage"`、`contributes.group: "storage"`、`navItems: [{ id: "storage-cloud", label: "模型与存储", path: "/p/stelaxis.storage-cloud", icon: "HardDrive", order: 25, section: "assets" }]`（P02 `PluginNavItemSchema.section` 不含 `'storage'`，统一归入 `'assets'`）、`permissions: ["network.remote", "fs.output"]`。设置项包括：
  - Phase 11 下载设置：`hfEndpoint`（默认 `https://huggingface.co`，可选 `https://hf-mirror.com`）、`civitaiToken` / `modelscopeToken`（`password` + `secret: true`）与 `downloadConcurrency`（默认 `8`，夹紧 `1..16`）；HF Token 通过 `ctx.settings.getCore('hfToken')` 按需读取。
  - Phase 12 缓存与归档设置（默认全安全关闭，绝不自动挂载 Google Drive，绝不读写 `Comfy Desktop\installations.json`）：`remoteCacheEnabled`（`boolean`，默认 `false`）、`remoteCacheDir`（`text`，默认 `'/content/drive/MyDrive/StelaxisCache'`）、`remoteCacheWriteBack`（`boolean`，默认 `false`，显式开启才写回）、`localCacheVolumeDir`（`path`，选填，本机/模拟持久化卷路径供离线管理展示）、`cloudArchiveRootDir`（`path`，选填，模拟/已挂载云盘归档根目录）、`comfyLoraDir`（`path`，选填，用户显式指定的 ComfyUI LoRA 目录，按任务隔离至 `stelaxis/<jobName>/`）。
- **源站校验、重定向与凭据隔离**：`src/urlGuard.ts` 与 `src/sources.ts` 对 `huggingface` / `modelscope` / `civitai` / `direct_url` 执行严格校验（拒绝 shell 元字符、路径穿越 `..`、非 `http/https` 协议、内嵌凭据 URL 与内网/回环/元数据 SSRF 地址，仅在查询串 `?…` 区间放行合法多参数 `&`；保留对 Civitai URL `?token=` 的拒绝）；`checkSourceAccess` 默认执行单跳 `redirect: 'manual'` `HEAD` 探测（3xx 经 `validateRedirectLocation` 校验并拦截协议相对 `//` 后直接脱敏返回，绝不跨域转发凭据），传入 `followRedirects: true` 时按严格 `visited` 防环跟踪最多 5 跳（绝不放行自循环）并在跨域时永久剥离 `Authorization`，同时脱敏 `Signature`/`X-Amz-*`/`X-Goog-*`/`Policy`/`Key-Pair-Id`/`AWSAccessKeyId`/`GoogleAccessId` 等参数。凭据仅发往对应源站，云端脚本一律经 `/tmp/.stelaxis_dl_secrets_<id>`（`chmod 0600`）注入并设置 `trap 'rm -f ...' EXIT INT TERM`；无论 `cancel`、`exec` 抛错或非零拒启动（且上传失败时同样触发），`remoteDownloader.ts` 一律以 `ignoreCancel: true` 调用远端清理（`buildCleanupScript` 不吞错）并核验 `ok && exitCode === 0`，清理失败或抛错时如实回报「清理失败 / 未确认清除」，绝不谎报已清理。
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
  - **三目标按任务隔离、写前清单归属与全量磁盘核实**：`sanitizeJobName` 规范化 `jobName`（防 `..`/非法字符/保留名并附确定性短哈希）；支持 `localOutputDir`（`<localOutputDir>/<safeJobName>`）、`comfyLoraDir`（`<comfyLoraDir>/stelaxis/<safeJobName>`，配置项 `comfyLoraDir` 仅在请求未传且显式设 `useDefaultComfyLoraDir: true` 时生效，绝不读写 `Comfy Desktop\installations.json`）与 `cloudDriveSubdir`（结合 `cloudArchiveRootDir` 落至 `<cloudArchiveRootDir>/<safeSubdir>/<safeJobName>`，未配置或未挂载直接返 `unconfigured` 绝不自动挂载）。写前先对全部声明目标执行只读预检：任一目标隔离目录已存在时，`archiveManifest.ts` 使用严格 UTF-8 `TextDecoder('utf-8', { fatal: true })` 解析 `.archive-manifest.json`（防缺失、软链、非文件、损坏 JSON、Schema 缺字段/非法类型与统计错配），核实归属（`version === 1`、`runId`、`jobName` 原值防清洗后重名碰撞、`safeJobName`、`target`）、清单文件集合与本次源产物完全一致，并递归遍历目标磁盘核对全量文件字节数与 SHA-256、禁止软链/非常规对象/缺失文件/清单外多余文件或子目录；仅 100% 一致时进入幂等跳过（`skippedTargets`），任一不符立即写前返 `conflict_preserved`（REST `409`）保旧且中止向其余空目标写入防跨目标分裂。新建目标先写同父目录 `.stelaxis-archive-stage-*` 逐文件复制校验字节与 SHA-256 及 `.archive-manifest.json` 再原子移入；多目标中途非冲突失败（如云盘未挂载 `unconfigured`）保持已成目标独立落盘、清净暂存，故障恢复后同请求重试时已成目标经完整清单与磁盘核实进入 `skippedTargets` 并原子补齐未成目标。
- **REST 路由、诊断与单 SSE 推送**：挂载于 `/api/plugins/stelaxis.storage-cloud` 的 8 条路由为 `GET /sources`、`POST /sources`、`DELETE /sources/:id`、`POST /check-access`、`POST /download-to-session`（兼容可选 `useRemoteCache` 并返回真实 `cacheHits`）、`GET /cache`（返回 `{ ok: true, enabled, mounted, cacheDir, writeBack, totalBytes, entryCount, invalidCount, lastHitAt, entries }`）、`DELETE /cache/:key`（非法/穿越 key 返 `400`、未挂载/不存在返 `404`、成功返 `200` 并发射 `storage.cache.changed`）与 `POST /archive`（Zod 强校验 `ArchiveArtifactRequest`，成功 `200`、纯冲突保旧 `409`、其余失败 `400`）。诊断项新增 `stelaxis.storage-cloud:cache` 汇报开关、挂载、条目数与占用体积。`src/modelLibrary.ts` 在 `dataDir/sources.json` 原子持久化收藏清单；云端下载解析 `__STELAXIS_DL__` 推送 `storage.download.progress`，缓存变更推送 `storage.cache.changed`（全程单 SSE，零 `setInterval`）。
- **P02 前端兼容边界**：`src/client.tsx` 与 `src/CacheTab.tsx`（展示缓存总占用、启用/挂载/写回状态徽章、最近命中时间、逐项二次确认「清理缓存」及下载 `缓存命中` 绿色徽章）仅从 `@stelaxis/plugin-sdk` 与 `./types.js` 做 `import type`（避免把 `zod` 或 `node:*` 打入浏览器包 `dist/client.mjs`），且仅使用 P02 `scripts/build-plugins.mjs` 公开导出的 22 个 `@stelaxis/ui` 组件与 59 个 `lucide-react` 图标（在 Phase 03 扩展至 26 项 `@stelaxis/ui` 公开导出后仍 100% 向后兼容）。

### 3.6 Phase 14 云端模型下载、训练前预检与 1 步冒烟流水线（`trainer-studio` ↔ `storage-cloud` ↔ 双训练引擎）

Phase 14 在零改动 `@stelaxis/plugin-sdk` / `@stelaxis/core` / `apps/server` 的前提下，完全通过 `ctx.registry`、`ctx.events` 与 `ctx.runs` 将 `stelaxis.trainer-studio`、`stelaxis.storage-cloud` 与双训练引擎（`stelaxis.engine-headless-lora` / `stelaxis.engine-custom-script`）串联为生产级训练启动闭环：

1. **共享类型契约（`plugins/trainer-studio/src/preflightTypes.ts`，纯 `import type` 与纯常量，前后端共用）**：
   - 导出 0033 完成记录常量 `SMOKE_RESULT_PREFIX = '__STELAXIS_SMOKE_RESULT__'` 与内部探测 ID 键 `INTERNAL_SMOKE_PROBE_ID_KEY = '__stelaxisSmokeProbeId'`；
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
   - **`POST /api/plugins/stelaxis.trainer-studio/preflight`**：零费用预检路由，聚合 `token` + `dataset` + `vram(预估)` + `local disk` + 非显存参数冲突 + 冒烟能力校验（通过只读无副作用 `resolveEngineSmokeSupport(engine, opts?)` 探测，零硬编码插件 ID；当 `enableSmokeTest === true` 且目标引擎/模板不支持受控 1 步冒烟时直接产出 `id: 'smoke', phase: 'pre_acquire', ok: false, severity: 'error', code: 'SMOKE_UNSUPPORTED'` + `{ kind: 'disable_smoke', label: '关闭冒烟并重试' }`，0 CU 浪费提前告知；非布尔 `enableSmokeTest` 返回 `400`），返回 `{ ok: true, report, estimate }`（含 `blockingCheck` 与 `autoFixPatch`），**绝不调用 `provider.acquire`**。
   - **防重入、三态冒烟开关解析与状态顺序**：`POST /start` 入口剥离调用方注入的 `__stelaxisSmokeProbeId`（同步覆盖 `mergeStartConfigForEstimate` 与 `STRIPPED_EXTRA_KEYS`）并执行并发重入锁（并发请求或活跃任务中返回 `409`）；对 `enableSmokeTest` 执行严格三态解析——显式 `true` 必入冒烟校验（不支持引擎在抢卡前即返 `400` + `SMOKE_UNSUPPORTED` + `disable_smoke`，不静默跳过）、显式 `false` 平滑跳过冒烟直走原训练路径、未传时支持受控 1 步冒烟的引擎按 `smokeSeenProfileIds` 首次默认 `true` / 不支持引擎默认 `false`；随后在 `acquireGlobalGrabLock` / `provider.acquire` 前强制执行免费 `runPreAcquirePreflight`（阻断即返 `400` 并附 `preflightReport`/`action`/`autoFixPatch`，`acquireCalls === 0`）；初始入库 `status: 'preflight'`，随后严格按序推进 `preflight` → `grabbing` → `mounting`（仅 `useDrive && mountStorage`）→ 开卡后云端 `preflight`（实测 `vram` + `/content` `disk`，不足时零下载/上传/安装/冒烟/启动）→ `downloading` → `uploading` → `installing` → 可选 1 步 `smoke`（`trainLaunch.ts` 传入 `formalOutputDir: remoteOutputDir`、`driveOutputDir` 与隔离 `smoke_secrets.env`，以 `if (!smokeRes.ok)` 统一阻断全部失败与 `executed: false, unsupported: true` 态，绝不启动正式训练，且仅在 `smokeRes.executed && smokeRes.ok && smokeRes.executedSteps === 1` 时调用 `markProfileSmokeSeen`）→ `running` → `finishing`。每阶段入口与异步返回后严格复查 `ctrl.cancelled || ctrl.abort.signal.aborted`，取消后零后续执行且不落 `smokeSeen`；完整保留 P09 交付校验、Drive 刷新失败拦截、G4/`RTX PRO 6000`/复用卡绝对零释放（同步核验 `session?.reused || body.reuseSession` 与 `isProtectedGpu`）及 `kill -TERM` `ignoreCancel: true`。
4. **底模并发下载、缓存命中、缺席降级与双引擎真实消费（`assetPrep.ts` + `assetDownloadProgress.ts`）**：
   - **`stelaxis.storage-cloud` 启用时**：过滤 `local_path` 后调用 `storage.ensureAssetsOnSession({ session, assets, remoteTargetDir: '/content/models/' + sanitizeProfileId(profile.id), preferMirror, useRemoteCache, hfToken, civitaiToken, signal, onProgress })`；`createAssetDownloadTracker` 按 200ms 尾沿节流聚合多资产并发字节、速率与缓存命中状态，更新 `ctx.runs.updateRun`（`downloadProgress`、`downloadSummary`、`message`）并发射带 `runId` 的 `storage.download.progress` SSE 事件，文案严格遵循卷 6 §5：`底模下载 · 14.2 / 23.8 GB · 385 MB/s` 或 `底模缓存命中 · 0.8s 就绪`。严格校验 `resolvedPaths`（以 `/` 开头、禁止 `..`/`.` 段/`\\`/盘符/控制字符/Shell 元字符/`%2e%2e`/原型键/缺失角色），损坏缓存或非法路径即报错阻断；合法路径写入 `spec.extraConfig.resolvedAssetPaths` 供双引擎真实消费（`engine-headless-lora/src/configCompiler.ts` 全 5 套画像与 8 角色 YAML 落盘；`engine-custom-script/src/envBuilder.ts` 导出 `STELAXIS_MODELS_DIR`/`STELAXIS_MODEL_PATH`/`STELAXIS_ASSET_<ROLE>`）。
   - **`stelaxis.storage-cloud` 缺席或无远端资产时**：`ensureTrainingAssets` 返回 `{ ok: true, skipped: true, skippedReason, resolvedPaths: {}, cacheHits: 0, ... }`，不切 `downloading`、不发假进度事件、零报错平滑进入 `installing`，由训练引擎按原始模型源拉取。
5. **1 步冒烟隔离目录/标识、实证步数取证、续训语义与可验证 `__STELAXIS_SMOKE_RESULT__` 契约（0033–0034 升级）**：
   - **可验证完成记录协议与 10 项强判定铁律（`smokeRecordParser.ts` + `smokeTest.ts`）**：每次启用冒烟时，`executeCloudSmokeTest` 生成唯一 `probeId`（`smoke-<12hex>`）并仅写入克隆副本 `smokeSpec.extraConfig.__stelaxisSmokeProbeId`（严禁污染调用方 `remoteSpec`）；执行完成后由 `parseAndVerifySmokeCompletion` 扫描 `stdout`/`stderr` 中全部 `__STELAXIS_SMOKE_RESULT__ {...}` 行，全引擎统一要求 `kind === 'one_step_train'` 且 `status === 'ok'` 时 `executedSteps === 1`（严禁 `0`/非整数/`>= 2` 放行），严格执行 10 项 fail-closed 判定码：
     - `SMOKE_RECORD_MISSING`：空日志、仅含旧版 `[+] STELAXIS_SMOKE_TEST_OK` 标记或仅 stderr 出现而 stdout 缺失有效记录，严禁仅凭进程 `exitCode === 0` 放行；
     - `SMOKE_RECORD_TRUNCATED`：截断/损坏 JSON、同行拼接多记录或缺少必填信封字段（如 `engine`）；
     - `SMOKE_RECORD_CONTRADICTORY`：多条记录任意字段冲突，或 `status === 'ok'` 与 OOM/ImportError/Traceback/失败标记/`missingModule`/步数倒挂（`endStep < startStep` 或 `endStep - startStep !== 1`）/`totalSteps` 非法或与 `endStep`/`startStep + executedSteps` 冲突/阶段计数非非负整数矛盾，或 `status !== 'ok'` 却输出 `STELAXIS_SMOKE_TEST_OK`；
     - `SMOKE_UNSUPPORTED`：`kind === 'unsupported'` 或 `status === 'unsupported'`（涵盖默认引擎运行期缺 PyTorch 挂钩能力 `exitCode: 3` 与不支持 1 步的自定义脚本），或引擎缺 `buildSmokeTestScript`/返回空脚本，一律返回 `{ ok: false, executed: false, unsupported: true, executedSteps: 0, probeId, code: 'SMOKE_UNSUPPORTED', detail, action: { kind: 'disable_smoke', label: '关闭冒烟并重试' } }`，绝不静默放行；
     - `SMOKE_EXTRA_STEPS`：全引擎检测到 `executedSteps >= 2`、`optimizerSteps >= 2` 或运行期第 2 步在执行前被拦截（`exitCode: 4`），严格返回 `ok: false, executed: true, code: 'SMOKE_EXTRA_STEPS'`，绝不标 `smokeSeen`、绝不启动正式训练；
     - `SMOKE_ENV_OR_ZERO_STEP`：`kind === 'env_check'`、`cuda !== true`、`executedSteps` 非整数 `1`（`< 1` 或非整数）、`stepEvidenceSource` 为禁用/非法来源（拒绝 `planned_steps`/`exit_code`/`vram_only`/`wrapper_assumed`/`filename_hint`/`unknown` 等）、阶段计数未达标（`forwardSteps < 1`/`backwardSteps < 1`/`optimizerSteps !== 1`），以及**默认引擎（`stelaxis.engine-headless-lora`）在 `status === 'ok'` 时缺失真实钩子证据**（强制要求 `stepEvidenceSource ∈ {'pytorch_hooks', 'ai_toolkit_hooks', 'ai_toolkit_and_pytorch_hooks'}` 且 `forwardSteps >= 1 && backwardSteps >= 1 && optimizerSteps === 1`，拒绝缺省或 `controlled_script`）；
     - `SMOKE_REPORTED_ERROR`：记录显式上报 `status: 'error'`；
     - `SMOKE_RECORD_EXPIRED`：`runId !== expectedRunId` 或 `probeId !== expectedProbeId`，阻断过期/串任务/伪造记录（且不向返回对象泄露任何伪造元数据）；
     - `SMOKE_METRICS_INVALID`：`peakVramSource === 'total_memory'`、非法来源、未知来源撞当前 `gpuTotalVramGb`（`<= 0.05 GB` 容差）、`peakVramGb <= 0` 或超合理上限、`stepDurationSec <= 0`；
     - `SMOKE_ISOLATION_VIOLATION`：`savedCheckpoints !== 0`（冒烟禁止落盘正式权重）或 `isolatedOutputDir` 规范化后与 `formalOutputDir`/`driveOutputDir` 相等或互含。
     - `smokeTest.ts` 在通过与非过期失败分支透传 `startStep`/`endStep`/`totalSteps`/`stepEvidenceSource`，在 `smokeResultToCheckItem` `metrics` 中同步支持 `totalSteps`，保留 OOM 低显存自洽 `buildLowVramSmokeAutoFix`（`apply_autofix`/`switch_gpu`）、`ImportError` 缺失模块提取、`> 2.5×` 慢步警告、取消中断检查与全链路 `redactSmokeText` 脱敏（零密钥/零 Traceback 泄露）。
   - **默认引擎实证步数取证、续训语义与隔离保护（`engine-headless-lora/src/{smokeScriptBuilder.ts,smokeStepHooksPy.ts}`）**：
     - 隔离目录 `SMOKE_DIR="${remoteRunDir}/.stelaxis_smoke_${probeId}"`（`output`/`smoke_config.yaml`/`smoke_result.json`）、配置名 `__stelaxis_smoke__<safe_job>__<probeId>`、`training_folder = SMOKE_OUT`、清空 Drive/Hub/自动恢复字段（`auto_resume=False`、`resume_from_checkpoint=None`），禁用采样与保存（`save_every=1000000`、`max_step_saves_to_keep=0`、`save_final=False`、`save_on_exit=False`、`disable_sampling=True`、`sample_every=999999999`、`prompts=[]`）；
     - **实证取证与防伪造**：执行 `run.py` 前通过 `smokeStepHooksPy.ts` 安装并验证三相 PyTorch 钩子（`nn.Module` 仅 `is_grad_enabled()` 为真的可训练前向 + `Tensor.backward`/`autograd.backward` 反向 + `Optimizer` step 钩子）并挂接 `ai-toolkit` `BaseSDTrainProcess`/`SDTrainer` 活体回调；**严禁以配置计划步数、退出码、显存占用或 `__stelaxis_smoke_executed_steps__` 假变量替代实际训练**（`__stelaxis_smoke_executed_steps__` 仅作冲突检测、不可充当通过凭据）；缺少任一挂钩能力时直接输出 `kind: 'unsupported', status: 'unsupported'` 并 `sys.exit(3)`（绝不执行未受保护 `run.py`），编排层返回 `SMOKE_UNSUPPORTED` + `disable_smoke`；
     - **续训语义与执行前第 2 步拦截**：`smoke_config.yaml` 在禁用自动恢复与空隔离目录时**恒定 `steps = 1`**（绝不采信文件名或外部提示设为 `S + 1`，确保从零初始化的训练器无论原任务续训起点为 `8`、`50000` 或不可靠文件名 `fake_step_99999.safetensors` 均最多仅跑 `1` 步）；仅当活体内核 `BaseSDTrainProcess`/`SDTrainer` 在初始化/加载权重后、首步执行前确认真实整数 `self.step_num == S` 时，才将活体 `train_config.steps` 动态设为 `S + 1`（同步锁定 `save_config`/`sample_config`）并在结束后核验 `step_num == S + 1`；清晰区分 `totalSteps`（训练总步数 `S + 1`，无续训为 `1`）与 `executedSteps`（本次新增步数，恒须为 `1`）；第 2 步在反向传播、优化器更新或单步入口执行前抛出 `_SmokeExtraStepError` 硬拦截并 `sys.exit(4)`（映射 `SMOKE_EXTRA_STEPS`）；
     - 实测 `cuda_max_memory` 峰值 `peakVramGb > 0`（严禁用 `total_memory` 冒充）、`stepDurationSec > 0`、零权重落盘并通过 `test -s "$SMOKE_RESULT"` 校验后输出 `[+] STELAXIS_SMOKE_TEST_OK`；`trap cleanup EXIT INT TERM` 仅删 `${SMOKE_DIR}` 与非主密钥 `smoke_secrets.env`（词法 + `-ef` 双重保护主 `secrets.env`、正式输出、Drive 与续训输入），确保成功/失败/取消均不污染正式产物与 P09 历史/交付。
   - **自定义脚本三态契约（`engine-custom-script/src/customSmokeBuilder.ts`）**：① **受控 1 步**：显式声明 `supportsOneStepSmoke: true` + `smokeCommand`（或 `extraConfig.controlledSmokeTemplate: true`），隔离目录 `${remoteRunDir}/.stelaxis_smoke_${probeId}/output` 严检 `torch` 与 `torch.cuda.is_available()` 零吞错，仅实跑 1 步（`executedSteps === 1`）且采集真实 `peakVramGb > 0` 与 `stepDurationSec > 0`、零权重落盘后输出合法 `__STELAXIS_SMOKE_RESULT__`；② **不支持显式阻断**：默认/内置模板、模拟模板与任意 `customLaunchTemplate` 绝不当 1 步任务执行，显式输出 `kind: 'unsupported', status: 'unsupported'` 并 `sys.exit(3)`，开启冒烟时由 `/preflight` 与运行期双层以 `SMOKE_UNSUPPORTED` + `disable_smoke` 阻断；③ **关闭走原路径**：用户明确设 `enableSmokeTest: false` 后跳过冒烟，完整执行 `buildLaunchScript` 原训练路径。
   - **默认首跑策略、前端极简交互与单 SSE 恢复（`Step3ComputeLaunch.tsx` + `PreflightDownloadBanner.tsx` + `FocusMonitor.tsx` + `useTrainerWizard.ts` + `useTrainerMonitor.ts` + `client.tsx`）**：`preflight.ts` 在 `${ctx.dataDir}/smoke-seen-profiles.json` 原子持久化已核验通过 1 步冒烟的 Profile ID 并由 `GET /catalog` 返回 `smokeSeenProfileIds` 与引擎/画像 `supportsOneStepSmoke`；前端仅在目标引擎/画像支持受控 1 步且未测过时默认开启 `enableSmokeTest: true`，不支持或已测过默认 `false`，且冒烟失败/多步违规/不支持绝不误标已测，页面刷新重载 `/catalog` 后准确保持待重试状态。Step 3 在不支持受控 1 步的引擎/模板旁清晰展示「不支持 1 步冒烟」提示胶囊，并保留「启动前免费预检」按钮与紧凑预检清单；预检失败弹窗（`preflight-error-modal`）与专注监控台 `PreflightDownloadBanner.tsx`（`hasPreflightOrSmokeFailure` 覆盖所有 `!smoke.ok` 含 `executed: false, unsupported: true` 与 `SMOKE_EXTRA_STEPS`，缺省不支持兜底文案泛化为「当前引擎或脚本不支持受控 1 步冒烟，请关闭冒烟探测后重试」）仅展示 1 句脱敏中文原因 + 1 个直达修复按钮（`去填写 HF_TOKEN` / `去填写 Civitai Token` / `前往检查数据集` / `自动开启低显存策略` / `切换更高显存显卡` / `关闭冒烟并重试`；点击 `disable_smoke` 立即切关 `enableSmokeTest`、清错并回到 Step 3 供重试）；监控台 `isVerifiedSmokePass` 严格收紧为 `smoke.executed && smoke.ok && !smoke.unsupported && smoke.code !== 'SMOKE_EXTRA_STEPS' && steps === 1`（绝不对 0 步或 `>= 2` 步渲染 `1步冒烟通过`），仅在合法 1 步通过后渲染 `1步冒烟通过` 与实测峰值显存/步耗时胶囊，并在 `downloading` 阶段仅渲染 1 条组合进度条（`role="progressbar"`）与绿色 `缓存命中` 徽章（缺 `storage-cloud` 跳过时平滑隐藏）；`useTrainerMonitor.ts` 订阅单条 SSE `storage.download.progress`（按 `ev.runId` 过滤与二次脱敏），刷新/断线重连后从 `run.metrics` 与 `/logs` 无缝恢复，前端保持 `0 zod`、`0 setInterval` 与 100% `HOST_ICONS` 白名单。

---

## 4. 前端插件开发

### 4.1 入口与示例

```tsx
import React, { useEffect, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from '@stelaxis/ui';

const Page: React.FC<{ host: PluginClientHost; pluginId: string; subPath?: string }> = ({
  host,
  pluginId,
  subPath,
}) => {
  const [status, setStatus] = useState('加载中...');

  const load = async () => {
    const res = await host.fetchJson<{ ok: boolean }>(`/api/plugins/${pluginId}/hello`);
    setStatus(res.ok ? '已连接' : '异常');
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
    <div style={{ maxWidth: 1024, margin: '0 auto', padding: 28 }}>
      <Card elevated>
        <CardHeader>
          <CardTitle>示例插件（{subPath || '/'}）</CardTitle>
          <Button variant="primary" size="sm" onClick={() => void load()}>
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </Button>
        </CardHeader>
        <CardContent>
          <Badge tone="accent">
            <Sparkles className="w-3 h-3" />
            状态：{status}
          </Badge>
        </CardContent>
      </Card>
    </div>
  );
};

export default { Page };
```

### 4.2 宿主共享依赖（`globalThis.__STELAXIS_HOST__`）

**严禁把 `react`、`react-dom` 或 `@stelaxis/ui` 打包进 `client.mjs`**，否则会导致双份 React 上下文崩溃。请通过打包映射复用宿主提供的以下模块：

- **`react`**：`default` 及常用 Hooks / 组件原语
- **`react/jsx-runtime`**：`jsx`、`jsxs`、`Fragment`、`jsxDEV`
- **`react-dom`**：`createPortal`、`flushSync`
- **`@stelaxis/ui` 常用公开组件与浮层工具**：
  `Button`, `Card`, `CardHeader`, `CardTitle`, `CardContent`, `Badge`, `StatusDot`, `Input`, `PathPickerInput`, `Textarea`, `Select`, `Switch`, `SegmentedControl`, `Tabs`, `InspectorDrawer`, `Modal`, `EmptyState`, `Skeleton`, `ErrorState`, `useOverlayLayer`, `hasActiveOverlay`, `hasLockedOverlay`, `isTopOverlay`, `renderOverlayPortal`, `TerminalLog`, `MetricCard`, `SchemaForm`, `ProgressBar`, `cn`, `MetricSparkline`, `VramBudgetBar`, `StepWizard`, `InfoTooltip`
- **`lucide-react`（共 59 个受支持图标）**：
  `Cpu`, `Cloud`, `Play`, `Square`, `RefreshCw`, `Plus`, `Trash2`, `FolderOpen`, `FolderPlus`, `Upload`, `UploadCloud`, `Download`, `Check`, `X`, `AlertTriangle`, `Settings`, `Terminal`, `ExternalLink`, `Sparkles`, `Database`, `Layers`, `Sliders`, `Puzzle`, `Search`, `ChevronLeft`, `ChevronRight`, `ChevronDown`, `Clock`, `HardDrive`, `Shield`, `ShieldCheck`, `Zap`, `Copy`, `RotateCcw`, `RotateCw`, `Eye`, `FileCode`, `Image`, `Images`, `Pause`, `ArrowRight`, `ArrowLeft`, `Info`, `Key`, `Link2`, `CheckCircle2`, `XCircle`, `Loader2`, `Activity`, `Globe`, `Wrench`, `Monitor`, `Flame`, `LayoutGrid`, `Save`, `Sun`, `Moon`, `Server`, `Package`

如需其他图标，请直接内联 SVG 组件。

### 4.3 样式与双主题适配

外部插件请不要依赖宿主未扫描的生僻 Tailwind 工具类。请优先使用 `@stelaxis/ui` 组件，并使用宿主 CSS 变量以自动适配浅色/深色主题：

- 背景：`var(--stelaxis-bg)`、`var(--stelaxis-surface)`、`var(--stelaxis-surface-elevated)`、`var(--stelaxis-surface-hover)`、`var(--stelaxis-surface-active)`
- 边框与阴影：`var(--stelaxis-border)`、`var(--stelaxis-border-strong)`、`var(--stelaxis-shadow-sm)`、`var(--stelaxis-shadow-md)`
- 文字与语义色：`var(--stelaxis-text)`、`var(--stelaxis-text-secondary)`、`var(--stelaxis-text-muted)`、`var(--stelaxis-accent)`、`var(--stelaxis-accent-soft)`、`var(--stelaxis-green)`、`var(--stelaxis-amber)`、`var(--stelaxis-red)`

---

## 5. 从脚手架到热安装

先从干净的 Stelaxis 源码根目录准备宿主工具链。使用已预置当前锁定依赖的 pnpm 缓存。若缓存位于独立目录，可在安装命令中指定 `--store-dir <缓存根目录>`。

```powershell
pnpm install --offline --frozen-lockfile
pnpm build:packages
```

`build:packages` 生成 `packages/core/dist`、`packages/plugin-sdk/dist` 与 `packages/ui/dist`，供 `plugin:verify` 和 `plugin:pack` 使用。若要验证八个官方插件共存，再从同一 Stelaxis 根目录运行 `pnpm build:plugins` 并传 `--official all`。默认 `--official none` 不需要官方插件产物。

以下命令仍从 Stelaxis 源码根目录执行。示例在工作区外生成插件，`--out` 指定父目录。脚手架在其下创建名为插件 ID 的子目录，已有目录或文件会被拒绝。

```powershell
$out = Join-Path (Split-Path -Parent (Get-Location).Path) 'stelaxis-plugin-example'
pnpm create-plugin --id ext.my-tool --category utility --out $out
$plugin = Join-Path $out 'ext.my-tool'
$zip = Join-Path $out 'ext.my-tool.zip'
node (Join-Path $plugin 'esbuild.config.mjs')
node (Join-Path $plugin 'test-template.mjs')
pnpm plugin:verify $plugin
pnpm plugin:pack --dir $plugin --out $zip
pnpm plugin:verify $zip
```

`pnpm plugin:create` 与 `pnpm create-plugin` 使用同一脚手架。省略参数时可在终端交互填写。自动化可传 `--id`、`--category`、`--out` 和 `--yes`，还可指定 `--name` 与 `--group`。默认输出父目录为 `external-plugins`。外部 ID 采用 `<发布者>.<名称>`，`stelaxis.*` 保留给官方插件。

模板含清单、服务端、前端和 Vitest 测试。服务端提供 `GET /status`，模板测试加载构建产物，实际调用路由并检查注册资源可清理。服务端和客户端各构建为单文件 ESM。前端使用与内置插件同一份共享依赖映射，复用宿主的 React、React DOM、lucide-react 和 `@stelaxis/ui`。也可将环境变量 `STELAXIS_DEV_ROOT` 指向已备好离线依赖的 Stelaxis 源码目录，再从插件目录运行 `pnpm build` 与 `pnpm test`。

### 选择 SDK v2 契约

脚手架默认使用 `apiVersion: "2"`，按 `category` 选择初始分组。扩展服务端时按提供的能力实现对应接口。

| 契约 | 用途 |
| --- | --- |
| `ModelProfile` | 使用 `ModelProfileSchema` 校验外部模型画像。训练引擎可用 `listModelProfiles`、`importModelProfile`、`deleteModelProfile` 管理画像。 |
| `StorageCloudProvider` | 通过 `ctx.registry.registerStorageProvider(provider)` 注册会话资产准备、缓存管理、归档和来源检查。消费者可通过 `getStorageProvider` 查询可用提供者。 |
| `WorkflowAutomationPort` | 通过 `ctx.registry.registerWorkflowPort(port)` 注册，提供 `enqueue` 和 `listQueue`。消费者用 `getWorkflowPort` 查询，缺少该能力时保留单次运行。 |
| `contributes.group` | 显式归入 `compute`、`storage`、`training`、`comfyui`、`automation` 或 `system`。导航路径属于本插件的 `/p/<id>`。 |

插件间依赖通过注册表和事件总线发现。能力缺失时按调用场景降级，避免直接导入其他插件的代码。[完整 SDK 契约](./roadmap/01-CONTRACTS-AND-UX-SPEC.md) · [能力注册示例](#33-能力注册接口ctxregistry)

### 安装与调试

- 在插件中心选择「导入 .zip 插件」，再按卡片状态启用并验证页面和服务端路由。外部插件运行在宿主进程内，权限列表用于披露。自检通过后仍需确认来源可信。
- 自检会校验清单、构建产物、共享依赖和热启停清理，并在隔离的离线 Node 进程执行前后端入口，适用于自制或可信插件。构建八个官方插件后，可使用 `--official all` 按共存模式验证。默认只启用待检插件。
- 打包执行静态验证和归档。包内保留清单和单文件运行入口。`.js` 入口还会携带声明 `type: module` 的最小元数据。源码、源码地图、`node_modules` 和调试产物均不入包。
- 通过集合分发时用 `pnpm plugin:pack --group system --root $out --out '<集合包>.zip'`。可用 `pnpm plugin:verify -- '<集合包>.zip'` 检查各子包。集合包内各插件独立安装，先解出所需的插件 ZIP。
- 更新时导入同一 ID 的较新 ZIP。使用 `settingsSchemaVersion` 和 `onMigrateSettings` 保存设置语义。迁移应返回完整的新配置对象，省略需要删除的旧键。需要移除所有设置时应避开会触发空对象安全检查的设计。
- 本机调试也可从插件中心选择「从文件夹安装」，指向包含清单和构建产物的目录。修改已安装的副本后可用卡片的「重载」。关闭的插件重载后仍保持关闭。

---

## 6. 隐私、安全与发布前自检

向社区公开发布插件前，请确认：

- [ ] 清单 ID 使用反向域名且未占用 `stelaxis.*` 或保留词。
- [ ] `dist/client.mjs` 未重复打包 `react`、`react-dom` 或 `@stelaxis/ui`。
- [ ] **隐私洁净**：包内与示例代码不含任何真实 Token、Cookie、邮箱、个人盘符路径、用户名或软链接。
- [ ] **安全边界**：所有外部输入与文件路径均经过边界校验，远端命令参数经过严格转义，出站 URL 校验防止 SSRF。
- [ ] **独立运行与降级**：停用其他插件时无报错崩溃，缺失协同能力时展示清晰引导；监听 `compute.changed` / `settings.changed` 时核对所属 ID，避免串扰。
- [ ] **热重载安全**：重复启用/热重载无残留定时器或监听，且不破坏运行中任务。
- [ ] **主题兼容**：在浅色与深色模式下均清晰可读，主要数字使用 `tabular-nums`。
- [ ] **开源许可与文档**：建议在独立插件仓库中附带 `LICENSE`、`README.md` 与截图说明，注明兼容的Stelaxis `apiVersion` 与权限用途。

> **免责提示**：服务端插件运行于用户本机 Node.js 进程内（非系统级沙箱），清单 `permissions` 仅作信息披露。请插件作者确保代码安全、透明且不收集/上传用户隐私或密钥，并在分发页提醒用户谨慎评估来源；使用与分发风险请同时参阅 [`DISCLAIMER.md`](../DISCLAIMER.md)。

### 相关文档与演进规划

- **双语项目说明**：[`README.md`](../README.md)（简体中文）· [`README_EN.md`](../README_EN.md)（English）
- **架构、协作与合规**：[`ARCHITECTURE.md`](../ARCHITECTURE.md) · [`CONTRIBUTING.md`](../CONTRIBUTING.md) · [`DISCLAIMER.md`](../DISCLAIMER.md) · [`LICENSE`](../LICENSE)
- **2.x 路线图与 3.x 演进规划**：[`docs/roadmap/README.md`](./roadmap/README.md) · [`docs/stelaxis-3x/README.md`](./stelaxis-3x/README.md)（含矢量图标母版 [`docs/stelaxis-3x/assets/stelaxis_icon_master.svg`](./stelaxis-3x/assets/stelaxis_icon_master.svg)、[`stelaxis_icon_small.svg`](./stelaxis-3x/assets/stelaxis_icon_small.svg)、[`stelaxis_icon_tray.svg`](./stelaxis-3x/assets/stelaxis_icon_tray.svg)；当前 2.x 基线继续使用 **Stelaxis** 品牌与既有图标，不提前改名或换图标）

> **验证范围口径**：`pnpm verify` 当前覆盖 `13/14` 个工作区子包的 `typecheck`（含 `@stelaxis/plugin-storage-cloud` 与 `@stelaxis/plugin-workflow-automation`，`@stelaxis/desktop` 无该脚本）；WSL2、真实桌面端与云端实机链路待实测。
