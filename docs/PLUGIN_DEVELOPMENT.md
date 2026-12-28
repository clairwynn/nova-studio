# 开发一个 Stelaxis 3 插件

本指南配合[可运行示例](../examples/hello-plugin/README.md)使用。对外稳定接口位于 [@stelaxis/plugin-sdk](../packages/plugin-sdk/src/index.ts) 和 [@stelaxis/ui](../packages/ui/src/index.ts) 的顶层导出。业务代码不要引用宿主内部文件、另一个插件源码或其构建产物。

## 运行本机示例

准备仓库锁定的 pnpm、Node 24 和工作区依赖。在仓库根目录执行以下 PowerShell 命令。示例没有外部服务和账号依赖。

```powershell
pnpm build:packages
if ($LASTEXITCODE -ne 0) { throw '共享包构建失败' }
pnpm build:plugins
if ($LASTEXITCODE -ne 0) { throw '官方插件构建失败' }
node examples/hello-plugin/esbuild.config.mjs
if ($LASTEXITCODE -ne 0) { throw '示例构建失败' }
node examples/hello-plugin/test-template.mjs
if ($LASTEXITCODE -ne 0) { throw '示例测试失败' }
pnpm plugin:verify examples/hello-plugin --official all
if ($LASTEXITCODE -ne 0) { throw '宿主检查失败' }
$archive = Join-Path $env:TEMP ('hello-' + [guid]::NewGuid().ToString('N') + '.zip')
pnpm plugin:pack --dir examples/hello-plugin --out $archive
if ($LASTEXITCODE -ne 0) { throw '打包失败' }
pnpm plugin:verify $archive --official none
if ($LASTEXITCODE -ne 0) { throw '独立检查失败' }
Write-Output $archive
```

在测试实例的 **插件** 页选择 ZIP，核对 `example.hello-plugin` 与空权限清单。启用后打开 **本机示例**，按 **检查状态**。页面应显示 **服务可用 · 0.1.0**。停用后入口消失，重新启用后状态仍可读取。移除示例不影响内置插件，正式桌面包也不包含示例。

新建独立插件使用 `pnpm plugin:create --id example.my-tool --category utility --name 本机工具 --yes`。`pnpm create-plugin` 是同一脚手架。默认输出到 `external-plugins/<id>`，`--out` 接收父目录。已有目标不会被覆盖。在仓库外运行构建脚本时，将 `STELAXIS_DEV_ROOT` 指向已构建的工作区。

## 清单与加载

[示例清单](../examples/hello-plugin/stelaxis.plugin.json)和[清单校验器](../packages/plugin-sdk/src/manifest.ts)给出全部字段。新插件显式填写 `apiVersion: "3"`。宿主仍识别 `"1"` 与 `"2"`，省略版本按 `"1"` 解析。旧清单可以被读取不表示具备新版能力。

| 字段 | 使用方式 |
| --- | --- |
| `id` | 脚手架使用 `发布者.名称`，每段只含小写英文字母、数字和段内连字符。`stelaxis.*` 由内置插件使用。 |
| `name`、`version`、`description` | 用实际显示名和版本号描述这一份插件。升级沿用相同 ID。 |
| `entry` | `server`、`client` 指向目录内的相对模块路径，如 `./dist/server.mjs`。分发时包含所有运行资源。 |
| `category` | `compute-provider`、`training-engine`、`workload`、`dataset`、`storage`、`automation` 或 `utility`。 |
| `contributes.group` | 宿主中的分组，可选 `compute`、`storage`、`training`、`comfyui`、`automation`、`system`。 |
| `contributes.navItems` | 路径为 `/p/<id>` 或其子路径。导航 ID 与路径各自唯一。附属页可设 `hiddenInSidebar`。 |
| `contributes.settings` | 声明设置字段。凭据使用 `secret: true` 并通过设置接口保存。公开接口的掩码不是凭据值。 |
| `settingsSchemaVersion` | 配合 `onMigrateSettings` 做版本化迁移。不要把旧值迁移到日志或默认值。 |
| `permissions` | 标明进程、WSL、网络和文件访问用途。插件运行在本机 Node 进程内，权限声明不提供操作系统隔离。 |

## 服务端

[示例服务端](../examples/hello-plugin/src/server.ts)默认导出满足 `PluginServerModule` 的对象。`activate(ctx)` 注册路由、诊断与能力。激活限时 15 秒，`deactivate()` 限时 5 秒。需要等待第三方服务的操作放到明确触发的请求中。超时不能阻止已交给系统的副作用，插件必须自行处理取消与清理。

```ts
import type { PluginServerModule } from '@stelaxis/plugin-sdk'

export default {
  activate(ctx) {
    ctx.registerRoute({
      method: 'GET',
      path: '/status',
      handler: () => ({ body: { ok: true, version: ctx.manifest.version } }),
    })
  },
} satisfies PluginServerModule
```

- 路由前缀由宿主补为 `/api/plugins/<id>`。将 `req.body` 当作未知值，校验字段、路径和大小后再写入。请求中断时观察 `req.signal`。返回对象可含 `status`、`headers` 与 `body`。错误正文使用 `ok: false`、`code` 和可显示的 `message`，不带堆栈、凭据与私人路径。
- 用 `ctx.registerDiagnostic` 提供能定位问题的状态，用 `ctx.registerInterval` 托管必要的服务端定时任务。订阅与自建资源应有 `dispose()` 并加入 `ctx.subscriptions`。重载前停止旧任务和子进程，避免延迟回调重新注册。
- `ctx.rootDir` 放插件资源，`ctx.dataDir` 放本插件数据。通过 `ctx.settings` 持久化设置。只在合适的场景使用 `ctx.logger.info/warn/error`，输出固定事件与必要的去标识信息。
- 更新设置结构时提高版本并提供可重复、可测试的迁移。验证迁移失败、停用和恢复旧版本后原数据仍可使用。导入前备份现有插件与数据，应用升级后再检查版本、诊断和功能。

## 能力与降级

通过 [CapabilityRegistry](../packages/plugin-sdk/src/plugin.ts) 查找和注册服务。可选方法先判断是否存在。每次操作前重新获取当前实例，处理服务已经停用、能力缺失与请求取消。

| 能力 | 入口与参考 |
| --- | --- |
| 算力 | `registerComputeProvider`、[账号、会话、传输与命令](../packages/plugin-sdk/src/compute.ts) |
| 训练引擎 | `registerTrainingEngine`、[基础契约](../packages/plugin-sdk/src/training.ts)、[V3 扩展](../packages/plugin-sdk/src/trainingV3.ts)、[遥测和控制](../packages/plugin-sdk/src/trainProtocol.ts) |
| 训练工作台 | `registerTrainingWorkload`，入口缺引擎或算力时仍能编辑草稿，阻止提交 |
| 数据集 | `registerDatasetProvider`、`registerDatasetTaggerProvider`、`registerDatasetCollectorProvider`，见[数据接口](../packages/plugin-sdk/src/dataset.ts) |
| 存储 | `registerStorageProvider`、[存储接口](../packages/plugin-sdk/src/storage.ts)、[交付清单](../packages/plugin-sdk/src/artifactManifest.ts) |
| 队列 | `registerWorkflowPort`、[任务与流水线](../packages/plugin-sdk/src/workflow.ts) |
| ComfyUI 与引用 | `registerComfyWorkload`、`registerResourceRefProvider`、[热装与引用](../packages/plugin-sdk/src/resources.ts) |

会话使用 `ctx.runs.acquireSessionLock` 原子获取独占权。锁已存在时报告占用任务，不发起第二次分配。无论成功、失败或取消都需清理本次持有的锁。暂停保留任务与恢复依据。保留 G4 和复用会话，停卡前重新核对授权、实际实例和交付状态。

删除相册、模型源、模型包、产物或断点前检查 `listResourceRefs`。存在引用时列出涉及任务。查询失效时不做破坏性操作。临时传输完成后核对 SHA-256，再发布文件。没有其他已验证副本时保留原件。无云盘时按本地交付状态处理。

## 网页入口

[示例网页](../examples/hello-plugin/src/client.tsx)以 `PluginClientModule` 导出 `Page`。使用 `host.fetchJson` 调用接口，`host.navigate` 切换页面，`host.subscribe` 订阅单条 SSE 并在卸载时取消订阅。不要定时请求接口来刷新页面。实时变更参见[事件类型](../packages/plugin-sdk/src/events.ts)。

文件选择使用 `host.pickFile` 和 `host.pickDirectory`。取消时保留已有输入。组件通过 `host.isPluginActive` 与 `host.renderPluginSlot` 嵌入可选插件，缺席时保留主功能。页面间短期传参需要消费后清除，避免刷新后重复执行。

示例构建工具复用宿主提供的 React、JSX 运行时、React DOM、UI 和图标。主题用 `--stelaxis-*` 变量。检查浅色、深色、减少动效、键盘焦点、窄窗口和弹窗关闭。长列表只渲染可见范围。

## 发布前复核

1. 在仅启用目标插件及装有官方插件的两种测试环境里检查激活、停用、重载、异常与回滚。`plugin:verify` 会执行插件代码，验证第三方包前须核对来源和内容。
2. 复核 ZIP 的清单、入口、脚本和许可。排除凭据、本机设置、用户文件、训练产物、数据库与依赖缓存。检查错误消息和诊断包，清除敏感信息。
3. 对仓库改动运行 `pnpm audit:copy` 和 `pnpm verify`。实际操作关键使用路径，覆盖停用可选依赖和取消请求。桌面端另按[构建与验收说明](../ARCHITECTURE.md)核对安装包内容。

[中文说明](../README.md) · [English](../README_EN.md) · [贡献指南](../CONTRIBUTING.md) · [第三方许可](../THIRD-PARTY-NOTICES.md)
