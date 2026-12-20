# 星枢 Nova Studio 2.0 插件开发规范与实战指南

本文档是 **星枢 Nova Studio 2.0**（`apiVersion: "1"`）官方与第三方插件开发的权威工程规范。无论是内置插件还是独立仓库开发的外部热插拔插件（本地文件夹导入 / `.zip` 压缩包热装），均须遵循本文档约定的清单格式、能力契约、安全红线与零依赖耦合原则。

> **中长期演进规划**：SDK v2 能力契约（`ModelProfile`、`StorageCloudProvider`、`WorkflowAutomationPort`）、8 插件集合化版图与 20 阶段完整开发规范见 [`docs/roadmap/README.md`](./roadmap/README.md)。

---

## 1. 架构模型与工程红线

Nova Studio 2.0 采用 **微内核 + 动态热插拔插件（Microkernel + Hot-Pluggable Plugins）** 架构：

- **微内核（`packages/core` + `apps/server` + `apps/web`）** 负责：插件发现/安装/启停/热重载、SQLite 配置与任务状态持久化、全局单条 SSE 事件总线（`/api/core/events`）、能力注册中心（`CoreCapabilityRegistry`）、动态 HTTP 路由分发与 React 宿主渲染。
- **插件（`plugins/*` 或用户目录 `data/user-plugins/*`）** 仅通过 `@nova/plugin-sdk`（后端类型与契约）和 `@nova/ui` / `globalThis.__NOVA_HOST__`（前端宿主共享模块）与内核交互。

### 强制工程红线
1. **绝对插件隔离**：严禁跨插件直接 `import` 内部源码，也严禁侵入 `packages/core` 内部实现。跨插件能力一律通过 `ctx.registry`、`ctx.events` 与 `ctx.runs` 交互。
2. **零硬编码耦合**：插件不得假设另一个插件（如 `nova.provider-colab` 或 `nova.dataset-studio`）必定存在或启用。必须通过 `ctx.registry.list*()` / `get*()` 动态发现能力，并在缺失依赖时给出清晰的 UI 引导或错误提示。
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
| `apiVersion` | `"1"` | 是 | 宿主插件协议版本，当前固定为 `"1"`。 |
| `category` | 枚举 | 是 | 决定启动激活优先级与插件中心分类：<br>1. `compute-provider`（最先激活，优先级 10）<br>2. `dataset`（优先级 20）<br>3. `training-engine`（优先级 30）<br>4. `workload`（优先级 40）<br>5. `utility`（优先级 50） |
| `description` | `string` | 否 | 插件简介（≤ 400 字符），展示于插件中心与总控台卡片。 |
| `author` | `string` | 否 | 作者或组织名称（≤ 80 字符）。 |
| `entry.server` | `string` | 否 | 服务端入口相对路径（如 `"./dist/server.mjs"`）。禁止绝对路径、`..` 与空字节；安装与扫描时强制校验文件真实存在于插件目录内。 |
| `entry.client` | `string` | 否 | 前端入口相对路径（如 `"./dist/client.mjs"`）。若声明了 `navItems` 或 `topbarWidget: true`，则**必须**提供 `entry.client`。 |
| `contributes.navItems` | `PluginNavItem[]` | 否 | 侧边栏与总控台快捷入口：<br>- `id`：插件内唯一，禁止重复。<br>- `label`：导航标题。<br>- `path`：**必须**等于 `/p/<id>` 或以 `/p/<id>/` 开头，禁止重复。<br>- `icon`：见下方 **59 个受支持 Lucide 图标表**。<br>- `order`：整数排序值（默认 `50`，越小越靠前）。<br>- `section`：侧边栏分组，可选 `'workspace'`（工作台）、`'compute'`（云端算力）、`'assets'`（数据与资产）、`'system'`（系统）。 |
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
>   - `ctx.registry.registerComputeProvider(...)` / `registerTrainingEngine(...)` / `registerDatasetProvider(...)`
>   - `ctx.runs.acquireGlobalGrabLock(...)` / `registerReattachHandler(...)`

### 3.2 HTTP 路由契约与注意事项
- 插件路由统一挂载于 `/api/plugins/<pluginId><route.path>`。
- **支持方法**：`'GET' | 'POST' | 'PUT' | 'DELETE'`（不支持 `PATCH`）。
- **路径匹配规则**：按注册顺序**先匹配先胜出**、严格按段数匹配（支持 `:param` 参数，不支持 `*` 通配）。因此静态路由（如 `/list`）必须注册在动态参数路由（如 `/:name`）之前！
- **请求体 Content-Type**：宿主自动解析 `application/json`（对象）、`application/octet-stream`（`Buffer`）与 `application/zip`（`Buffer`，单次上限 512 MiB）；其他 `Content-Type` 将返回 `HTTP 415`。
- **请求取消传播**：`req.signal` 在客户端断开连接时自动触发 `abort`，长耗时操作应透传 `req.signal`。
- **配置读取优先级**：`ctx.settings.get(key, fallback)` 在数据库中无值时，优先使用传入的 `fallback`（当 `fallback !== undefined`），其次回退到 `nova.plugin.json` 中 `contributes.settings` 声明的 `defaultValue`。

### 3.3 四大扩展能力注册规范

1. **算力提供器（`ctx.registry.registerComputeProvider(provider)`）**
   - 必须保证 `provider.id` 全局唯一（通常等于 `ctx.pluginId`），同 ID 冲突会被注册中心拒绝。
   - 实现核心接口：`getOverview`、`acquire`、`release`、`extend`、`exec`、`uploadFile`、`downloadFile`、`openPortForward`、`closePortForward`。
   - **可选能力方法**：`checkHealth?`（自动接入 `/api/core/diagnostics`）、`packAndUploadDir?`、`downloadAndExtractDir?`、`mountStorage?`、`switchAccount?`。工作负载插件会依据这些方法是否定义自动门控 UI 开关与上传能力。
   - **多算力事件规范**：触发算力状态刷新事件时务必携带自身 ID：`ctx.events.emit({ type: 'compute.changed', providerId: ctx.pluginId })`。
   - **退出防烧卡自动接管**：只要正确实现 `getOverview({ bypassCache: true })` 与 `release(session)`，桌面端退出防烧卡守卫（`QuitGuardModal`）与 `/api/control/*` 控制面即可自动接管你的算力插件，**零需改动主程序**。

2. **训练器引擎（`ctx.registry.registerTrainingEngine(engine)`）**
   - 实现 `getVersionInfo`、`listRecipes`、`importRecipe`、`deleteRecipe`、`buildInstallScript`、`buildJobFiles`、`buildLaunchScript`、`parseLogLine`，可选 `checkUpstreamUpdate`、`setPinnedRef`、`resolveCheckpointRemoteDir`。
   - 严禁在 `buildJobFiles` 输出的文件中包含本机绝对路径或明文密钥；密钥（如 `HF_TOKEN`）应由工作负载插件通过 `0600` 临时 `secrets.env` 注入，并在启动脚本 `source` 后立即 `rm -f` 销毁。

3. **数据集提供器（`ctx.registry.registerDatasetProvider(provider)`）**
   - 注册中心支持**多槽位并存**，多个数据集插件互不覆盖、各自独立启停。
   - 任何涉及文件名的路由均须校验单段文件名与 `fs.realpathSync` 目录边界，禁止穿越或暴露非媒体文件。

4. **长生命周期任务与热重载保护（`ctx.runs`）**
   - 启动云端任务前，需通过 `ctx.runs.acquireGlobalGrabLock(runId)` 获取全局抢卡锁，防止多工作负载并发抢卡冲突。
   - **热重载不误杀原则**：当插件被热重载或停用时，在 `ctx.subscriptions` 的 `dispose()` 中应设置 `pluginDisposing = true` 再 `abort()` 轮询循环，**切勿**把仍在云端运行的任务标记为 `failed` 或释放云卡。
   - 注册幂等的 `ctx.runs.registerReattachHandler(ctx.pluginId, async (run) => ...)`：服务重启或插件热重载完成后，微内核会自动回调该函数无缝恢复监控与 15m 续期看门狗。
   - 当插件拥有活跃任务（或正被其他插件的活跃任务依赖）时，微内核会以 `HTTP 409 (PLUGIN_IN_USE)` 保护该插件不被误停用或误卸载。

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
- **防止多插件事件串扰**：
  - 监听 `compute.changed` 时必须核对 `ev.providerId === pluginId`；
  - 监听 `settings.changed` 时必须核对 `ev.scope === pluginId`（或 `'core'`）；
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
- [ ] **双插件并存测试**：若实现了 `ComputeProvider` / `DatasetProvider` / `TrainingEngine`，与另一同类插件同时启用时无 ID 冲突、无 SSE 串扰、停用其中之一不影响另一方。
- [ ] **热重载测试**：修改配置并点击「热重载」后无重复定时器、无残留监听、运行中云端任务不被误标 `failed`。
- [ ] **安全核验**：包内无符号链接、无硬编码密钥、所有用户输入路径均经过边界校验。
- [ ] **主题适配**：在 Apple 浅色与深空暗黑两种主题下可读性良好，未使用未扫描的生僻 Tailwind 类。
