# 卷 2：战役 I — 底座、集合化治理与 Apple 设计系统 v2（Phase 01–03）

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本卷为全部后续 17 个阶段奠定统一契约、微内核能力注册、插件集合化治理与极简 UI 基础组件。必须按 **P01 → P02 → P03** 严格顺序落地。

---

## Phase 01：SDK v2 能力契约与全站联动事件总线升级

### 1. 阶段目标与边界
- **目标**：在 `@nova/plugin-sdk` 中以向后兼容方式新增 `ModelProfile`、`StorageCloudProvider`、`WorkflowAutomationPort`、`TrainingEngine` v2 扩展方法及 `NovaEvent` v2 联动事件，使所有官方与第三方插件拥有零 `any` 强类型契约。
- **不做**：不修改任何现有插件业务逻辑，不破坏现有 `apiVersion: "1"` 插件的编译与运行。
- **前置依赖**：无（基于当前 `main` 基线）。

### 2. 涉及文件与插件清单
- `[NEW]` `packages/plugin-sdk/src/modelProfile.ts`（`ModelProfileSchema`、`VramRuleSchema`、`ParamConflictRuleSchema`、显存估算纯函数接口）
- `[NEW]` `packages/plugin-sdk/src/storage.ts`（`StorageCloudProvider`、`EnsureAssetsRequest/Result`、`ArchiveArtifactRequest`、`CloudDownloadProgress`）
- `[NEW]` `packages/plugin-sdk/src/workflow.ts`（`WorkflowAutomationPort`、`AutomationJobEnqueueRequest`）
- `[MODIFY]` `packages/plugin-sdk/src/manifest.ts`（新增 `category` 值 `'storage'`、`'automation'`；新增 `contributes.group` 与 `contributes.navItems[].hiddenInSidebar` 可选字段；新增 `settingsSchemaVersion` 可选字段）
- `[MODIFY]` `packages/plugin-sdk/src/training.ts`（增量扩展 `PreflightReport`、`SampleImageEvent` 与 `TrainingEngine` 可选 v2 方法）
- `[MODIFY]` `packages/plugin-sdk/src/plugin.ts`（扩展 `NovaEvent` 联合类型与 `CapabilityRegistry` 新槽位方法）
- `[MODIFY]` `packages/plugin-sdk/src/index.ts`（导出全部新增类型与 Schema）
- `[NEW]` `packages/plugin-sdk/tests/sdk.test.ts`（Schema 边界单测）

### 3. 数据模型与接口契约
- 精确遵循 [`01-CONTRACTS-AND-UX-SPEC.md`](./01-CONTRACTS-AND-UX-SPEC.md) 第 2 节全部 TypeScript & Zod 定义。
- `PluginManifestSchema` 增量扩展：
  ```ts
  category: z.enum(['compute-provider', 'training-engine', 'workload', 'dataset', 'storage', 'automation', 'utility']),
  contributes: z.object({
    group: z.enum(['compute', 'storage', 'training', 'comfyui', 'automation', 'system']).optional(),
    // 其余字段保持兼容，navItems[] 增加 hiddenInSidebar?: boolean
  })
  ```
- `CapabilityRegistry` 增量方法：
  ```ts
  registerStorageProvider(provider: StorageCloudProvider): Disposable;
  getStorageProvider(id?: string): StorageCloudProvider | null;
  listStorageProviders(): StorageCloudProvider[];

  registerWorkflowPort(port: WorkflowAutomationPort): Disposable;
  getWorkflowPort(id?: string): WorkflowAutomationPort | null;
  listWorkflowPorts(): WorkflowAutomationPort[];
  ```

### 4. 核心流程与状态机
- 版本兼容流：插件清单 `apiVersion` 放宽为 `z.enum(['1', '2']).default('1')`；旧插件无需改动任何代码即可零警告加载，新能力方法全部以可选属性（`?`）或独立注册槽位暴露。
- `RunStatus` 补充可选精细阶段字段（保持原有终态与活跃态集合不变，新增 `'preflight'`、`'downloading'` 纳入活跃运行集合，确保退出守卫与插件停用 409 锁同步识别）。

### 5. 交互与极简 UI 规范
- 本阶段无前端页面改动；`ModelProfile.conflictRules[].message` 在 Zod 层面强制 `.max(60)`，从契约层杜绝冗长提示文案。

### 6. 跨插件联动与降级行为
- 所有新增 `CapabilityRegistry.get*` 返回 `T | null`，`list*` 返回 `T[]`，强制调用方在 TypeScript 严格模式下显式处理缺席降级分支。

### 7. 硬验收门禁
- 新增 `packages/plugin-sdk/tests/sdk.test.ts`：覆盖 `ModelProfileSchema` 合法/非法解析、Manifest v1/v2 向后兼容、`conflictRules` 超长拦截、`storage`/`automation` 分类校验。
- 执行 `pnpm verify`：12/12 `typecheck` 0 错，现有 42 条 + 新增 SDK 单测 100% 通过。

---

## Phase 02：核心微内核与插件集合化治理

### 1. 阶段目标与边界
- **目标**：在 `@nova/core` 与 `@nova/server` 中落地 SDK v2 注册槽位、插件集合化分组聚合接口、Settings Schema 版本迁移钩子与更健壮的跨插件能力发现。
- **不做**：不在此阶段编写 `storage-cloud` / `workflow-automation` 具体实现，不改动 Tauri Rust 壳。
- **前置依赖**：Phase 01。

### 2. 涉及文件与插件清单
- `[MODIFY]` `packages/core/src/registry/capabilityRegistry.ts`（实现 `storageProviders` 与 `workflowPorts` 多槽位 `Map` 注册与冲突拦截）
- `[MODIFY]` `packages/core/src/plugins/pluginManager.ts`（支持 `onMigrateSettings` 生命周期钩子；完善 `isActiveRunStatus` 覆盖 `preflight`/`downloading`；暴露按 `group` 分组的插件视图）
- `[MODIFY]` `packages/core/src/runs/runOrchestrator.ts`（扩展 `metrics` 持久化字段：`lossHistory` 采样点上限 200 点、`samples[]`、`preflightOk`、`downloadProgress`）
- `[MODIFY]` `apps/server/src/app.ts`（扩展 `GET /api/core/capabilities` 返回 `storageProviders` 与 `workflowPorts`；扩展 `GET /api/core/plugins` 返回集合分组摘要；扩展 `GET /api/core/diagnostics` 纳入存储与自动化诊断）
- `[MODIFY]` `packages/core/tests/core.test.ts` & `apps/server/tests/control.test.ts`

### 3. 数据模型与接口契约
- `GET /api/core/capabilities` 响应增量字段：
  ```ts
  {
    computeProviders: { id: string; displayName: string; supportsStorageMount: boolean; supportsDirTransfer: boolean }[];
    trainingEngines: { id: string; displayName: string; description: string; supportsModelProfiles: boolean; versionInfo: ... }[];
    datasetProviders: { id: string }[];
    storageProviders: { id: string; displayName: string }[];
    workflowPorts: { id: string }[];
    hasDatasetProvider: boolean;
    hasStorageProvider: boolean;
    hasWorkflowPort: boolean;
  }
  ```
- SQLite `settings` 表无需破坏性迁移：每个作用域写入 `_schemaVersion` 内部键，插件激活前若 `stored < manifest.settingsSchemaVersion` 自动调用可选迁移函数并原子落盘。

### 4. 核心流程与状态机
- **插件集合化导航输出**：微内核按 `navItems` 生成侧边栏数据时自动剔除 `hiddenInSidebar === true` 的条目，并在插件中心按集合分组（算力池 / 模型与存储 / 炼丹主线 / ComfyUI 主线 / 自动化）展示，支持按组一键查看依赖关系。
- **活跃任务防误停保护**：`PluginInUseError (HTTP 409)` 同时检测 `preflight`、`downloading`、`grabbing`、`mounting`、`awaiting_auth`、`uploading`、`installing`、`running`、`finishing`、`cancelling` 全活跃态。

### 5. 交互与极简 UI 规范
- 本阶段仅更新后端聚合载荷，确保前端零硬编码插件 ID（继续保持 `HOST_PLUGIN_ID_HARDCODES=0`）。

### 6. 跨插件联动与降级行为
- `storageProviders` 或 `workflowPorts` 为空时，`/api/core/capabilities` 与 `/api/core/diagnostics` 返回 `200 OK` 与空数组/info 项，绝不产生 404/500。

### 7. 硬验收门禁
- `packages/core/tests/core.test.ts` 补测：`StorageCloudProvider` & `WorkflowAutomationPort` 注册/冲突/热卸载回收、Settings 迁移幂等性、`preflight`/`downloading` 态 409 停用拦截。
- `apps/server/tests/control.test.ts` 补测：0 插件与多插件下 `/api/core/capabilities` 新字段断言。
- 运行 `pnpm verify` 全绿。

---

## Phase 03：Apple 级设计系统 v2 与宿主页面文案大清洗

### 1. 阶段目标与边界
- **目标**：在 `@nova/ui` 新增 5 个 Apple 极简数据可视化与交互组件，并对 Web 宿主全部内置页面（`AppShell`、`DashboardPage`、`PluginsPage`、`SettingsPage`、`SpotlightModal`、`QuitGuardModal`）完成冗余文案清洗与视觉细节统一。
- **不做**：不修改 6 个业务插件内部 UI（留待 Phase 04–10 逐一独立改造）。
- **前置依赖**：Phase 02。

### 2. 涉及文件与插件清单
- `[NEW]` `packages/ui/src/MetricSparkline.tsx`（纯 SVG 轻量 Loss / 速率平滑折线图，零重图表库依赖，支持悬停读数）
- `[NEW]` `packages/ui/src/VramBudgetBar.tsx`（分段显存预算条：底模 + 量化偏移 + 批次开销 vs 可用显存，超限自动转琥珀/红色）
- `[NEW]` `packages/ui/src/StepWizard.tsx`（Apple 风格极简横向 3 步导航条，支持已完成回点与状态校验徽章）
- `[NEW]` `packages/ui/src/InfoTooltip.tsx`（紧凑 `?` 悬浮说明气泡，承接所有被移除的内联长说明）
- `[MODIFY]` `packages/ui/src/index.ts` & `packages/ui/src/components.tsx`（导出新组件；统一 `EmptyState` 副文单行限制与 `Modal` `Esc` 快捷键一致性）
- `[MODIFY]` `apps/web/src/lib/pluginHost.tsx`（确保新 `@nova/ui` 组件通过 `globalThis.__NOVA_HOST__.ui` 透传给全部插件前端）
- `[MODIFY]` `apps/web/src/components/AppShell.tsx`（侧边栏严格按 6 组极简收拢，尊重 `hiddenInSidebar`）
- `[MODIFY]` `apps/web/src/pages/DashboardPage.tsx`、`PluginsPage.tsx`、`SettingsPage.tsx`（清除全部冗长副标题与装饰句；总控台改为双主线快捷卡片 + 活跃任务/算力摘要）

### 3. 数据模型与接口契约
- `MetricSparklineProps`：
  ```ts
  export interface MetricSparklineProps {
    points: { x: number; y: number }[];
    height?: number;
    accentColor?: string;
    valueFormatter?: (y: number) => string;
    emptyText?: string;
  }
  ```
- `VramBudgetBarProps`：
  ```ts
  export interface VramBudgetBarProps {
    estimatedGb: number;
    capacityGb: number;
    segments?: { label: string; gb: number; tone: 'accent' | 'neutral' | 'warning' }[];
  }
  ```

### 4. 核心流程与状态机
- 宿主插件中心 `PluginsPage`：展示集合分组筛选器（`全部 / 炼丹 / ComfyUI / 算力 / 存储 / 自动化`），隐藏技术自夸副标题，每张卡片仅保留「名称 + 版本 + 状态点 + 开关 + 1 行 ≤18字描述 + 必要操作按钮」。
- `DashboardPage`：展示清晰的双主线入口卡片（**主线 A：云端炼丹** / **主线 B：云端 ComfyUI**，均按已启用插件动态发现，未启用则显示引导至插件中心），底部聚合进行中任务与算力池状态。

### 5. 交互与极简 UI 规范
- 严格执行 [`01-CONTRACTS-AND-UX-SPEC.md`](./01-CONTRACTS-AND-UX-SPEC.md) 第 4 节：
  - 页面顶栏去除所有 20 字以上长副标题；
  - 所有设置字段描述改由 `InfoTooltip` 承接，保持表单垂直呼吸感；
  - `MetricSparkline` 与 `VramBudgetBar` 遵循浅色/深色双主题 CSS 变量（`--nova-*`）。

### 6. 跨插件联动与降级行为
- `globalThis.__NOVA_HOST__.ui` 向后兼容旧组件，新增组件对全部内置及外部热装插件立即可用。

### 7. 硬验收门禁
- `pnpm verify` 全通过，确认 Web 主包 gzip 体积增幅 < 8 KB（纯 SVG，零第三方图表依赖）。
- 浏览器 E2E 验证浅色 & 深色双主题下总控台、插件中心、设置页 0 控制台报错、0 溢出排版、所有冗余副标题已清除。
