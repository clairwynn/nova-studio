# 星枢（Nova Studio）插件开发指南

本文档面向希望为 **星枢（Nova Studio）** 开发内置插件或独立社区插件的创作者与开发者，涵盖架构边界、清单规范、前后端接口、打包分发、隐私安全与发布自检。

---

## 1. 架构模型与基本原则

星枢采用 **微内核 + 动态热插拔插件** 架构：

- **微内核**（`packages/core`、`apps/server`、`apps/web`）负责插件生命周期管理、SQLite 配置与任务持久化、单条 SSE 事件总线、能力注册中心、动态 HTTP 路由与宿主界面渲染。
- **插件** 仅通过 `@nova/plugin-sdk`（服务端契约）与 `@nova/ui` / `globalThis.__NOVA_HOST__`（前端宿主共享模块）与内核协作。

### 开发必须遵守的 5 条原则
1. **严格隔离**：禁止跨插件直接 `import` 内部源码，也禁止在插件源码或测试中导入 `@nova/core` 或 `packages/core`。跨插件能力一律通过 `ctx.registry`、`ctx.events` 与 `ctx.runs` 交互。
2. **动态发现与缺席降级**：不要假设任何其他插件必定安装或启用。调用 `ctx.registry.get*()`（缺席返回 `null`）或 `list*()`（缺席返回 `[]`）时，需平滑降级并给出清晰引导。
3. **单条 SSE 驱动更新**：前端禁止使用 `setInterval` 轮询后端接口。状态变化通过服务端 `ctx.events.emit(...)` 推送，前端用 `host.subscribe(...)` 响应。
4. **强类型与运行时校验**：所有外部输入、HTTP 请求体与持久化 JSON 都必须做严格校验（如 Zod），防止畸形数据与原型污染。
5. **信任与安全模型**：`nova.plugin.json` 中的 `permissions` 仅用于向用户披露所需权限。服务端插件运行于宿主 Node.js 进程内，并非系统级沙箱——请务必自行防范路径穿越、命令注入、SSRF 与密钥泄露。

---

## 2. 目录结构与 `nova.plugin.json` 清单

### 2.1 标准目录结构

```text
my-plugin/
├── nova.plugin.json       # 必需：插件清单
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
| `id` | `string` | 是 | 小写字母/数字/点/短横线，3~64 位。禁止保留词（`core`、`system`、`plugins`、`runs`、`events`、`health`、`capabilities`）；**外部插件禁止使用 `nova.*` 前缀**，推荐反向域名如 `acme.provider-runpod`。 |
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
import { defineServerPlugin, type PluginContext } from '@nova/plugin-sdk';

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
- **训练引擎**（`registerTrainingEngine` / `getTrainingEngine` / `listTrainingEngines`）—— 支持声明式 `ModelProfileSchema`、优雅早停脚本、按需采样脚本与结构化遥测解析
- **训练工作负载端口**（`registerTrainingWorkload` / `getTrainingWorkload` / `listTrainingWorkloads`）—— 供自动化插件发起/取消训练与幂等查重
- **云端存储与归档**（`registerStorageProvider` / `getStorageProvider` / `listStorageProviders`）
- **自动化调度端口**（`registerWorkflowPort` / `getWorkflowPort` / `listWorkflowPorts`）

### 3.4 配置迁移与安全边界

- 声明 `settingsSchemaVersion` 后，可实现可选的 `onMigrateSettings(fromVersion, currentSettings)`；微内核会在 SQLite 事务内完成原子升级与并发保护。
- 敏感键（`secret: true` 或 `type: 'password'`）在接口响应与日志中一律自动脱敏；同键更新不会降低既有密级，写入 `'__REDACTED__'` 不会覆盖已有密值。
- 诊断信息与异常消息会自动剥离 URL 凭据、Authorization/Cookie 头与常见 Token 前缀后再展示，但插件仍应尽量在源头避免打印敏感内容。

---

## 4. 前端插件开发

### 4.1 入口与示例

```tsx
import React, { useEffect, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import type { PluginClientHost } from '@nova/plugin-sdk';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from '@nova/ui';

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

### 4.2 宿主共享依赖（`globalThis.__NOVA_HOST__`）

**严禁把 `react`、`react-dom` 或 `@nova/ui` 打包进 `client.mjs`**，否则会导致双份 React 上下文崩溃。请通过打包映射复用宿主提供的以下模块：

- **`react`**：`default` 及常用 Hooks / 组件原语
- **`react/jsx-runtime`**：`jsx`、`jsxs`、`Fragment`、`jsxDEV`
- **`react-dom`**：`createPortal`、`flushSync`
- **`@nova/ui`（共 26 项公开导出）**：
  `Button`, `Card`, `CardHeader`, `CardTitle`, `CardContent`, `Badge`, `StatusDot`, `Input`, `PathPickerInput`, `Textarea`, `Select`, `Switch`, `SegmentedControl`, `Tabs`, `InspectorDrawer`, `Modal`, `EmptyState`, `TerminalLog`, `MetricCard`, `SchemaForm`, `ProgressBar`, `cn`, `MetricSparkline`, `VramBudgetBar`, `StepWizard`, `InfoTooltip`
- **`lucide-react`（共 59 个受支持图标）**：
  `Cpu`, `Cloud`, `Play`, `Square`, `RefreshCw`, `Plus`, `Trash2`, `FolderOpen`, `FolderPlus`, `Upload`, `UploadCloud`, `Download`, `Check`, `X`, `AlertTriangle`, `Settings`, `Terminal`, `ExternalLink`, `Sparkles`, `Database`, `Layers`, `Sliders`, `Puzzle`, `Search`, `ChevronLeft`, `ChevronRight`, `ChevronDown`, `Clock`, `HardDrive`, `Shield`, `ShieldCheck`, `Zap`, `Copy`, `RotateCcw`, `RotateCw`, `Eye`, `FileCode`, `Image`, `Images`, `Pause`, `ArrowRight`, `ArrowLeft`, `Info`, `Key`, `Link2`, `CheckCircle2`, `XCircle`, `Loader2`, `Activity`, `Globe`, `Wrench`, `Monitor`, `Flame`, `LayoutGrid`, `Save`, `Sun`, `Moon`, `Server`, `Package`

如需其他图标，请直接内联 SVG 组件。

### 4.3 样式与双主题适配

外部插件请不要依赖宿主未扫描的生僻 Tailwind 工具类。请优先使用 `@nova/ui` 组件，并使用宿主 CSS 变量以自动适配浅色/深色主题：

- 背景：`var(--nova-bg)`、`var(--nova-surface)`、`var(--nova-surface-elevated)`、`var(--nova-surface-hover)`、`var(--nova-surface-active)`
- 边框与阴影：`var(--nova-border)`、`var(--nova-border-strong)`、`var(--nova-shadow-sm)`、`var(--nova-shadow-md)`
- 文字与语义色：`var(--nova-text)`、`var(--nova-text-secondary)`、`var(--nova-text-muted)`、`var(--nova-accent)`、`var(--nova-accent-soft)`、`var(--nova-green)`、`var(--nova-amber)`、`var(--nova-red)`

---

## 5. 独立打包与热安装

独立插件仓库可使用以下 `esbuild.config.mjs` 一键构建 `dist/server.mjs` 与 `dist/client.mjs`：

```js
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

### 安装与调试
- **从文件夹安装**：在客户端「插件中心 → 从文件夹安装」选择包含 `nova.plugin.json` 与 `dist/` 的目录即可立即加载。
- **从 `.zip` 安装**：将 `nova.plugin.json` 与 `dist/` 打入压缩包（禁止符号链接与 `..`，上限 100 MiB / 2000 文件），通过「导入 .zip 插件」安装或升级。
- **热重载**：修改并重新构建后点击插件卡片上的「热重载」，无需重启客户端。

---

## 6. 隐私、安全与发布前自检

向社区公开发布插件前，请确认：

- [ ] 清单 ID 使用反向域名且未占用 `nova.*` 或保留词。
- [ ] `dist/client.mjs` 未重复打包 `react`、`react-dom` 或 `@nova/ui`。
- [ ] **隐私洁净**：包内与示例代码不含任何真实 Token、Cookie、邮箱、个人盘符路径、用户名或软链接。
- [ ] **安全边界**：所有外部输入与文件路径均经过边界校验，远端命令参数经过严格转义，出站 URL 校验防止 SSRF。
- [ ] **独立运行与降级**：停用其他插件时无报错崩溃，缺失协同能力时展示清晰引导；监听 `compute.changed` / `settings.changed` 时核对所属 ID，避免串扰。
- [ ] **热重载安全**：重复启用/热重载无残留定时器或监听，且不破坏运行中任务。
- [ ] **主题兼容**：在浅色与深色模式下均清晰可读，主要数字使用 `tabular-nums`。
- [ ] **开源许可与文档**：建议在独立插件仓库中附带 `LICENSE`、`README.md` 与截图说明，注明兼容的星枢 `apiVersion` 与权限用途。

> **免责提示**：服务端插件运行于用户本机 Node.js 进程内（非系统级沙箱），清单 `permissions` 仅作信息披露。请插件作者确保代码安全、透明且不收集/上传用户隐私或密钥，并在分发页提醒用户谨慎评估来源；使用与分发风险请同时参阅 [`DISCLAIMER.md`](../DISCLAIMER.md)。
