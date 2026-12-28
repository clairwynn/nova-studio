# 卷 7：战役 V — Apple 级极致打磨、插件生态与生产级交付（Phase 18–20）

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本卷完成产品从「功能完备」到「长期可演进的 Apple 级桌面标杆软件」的最后三公里：全站细节打磨与冗余文案终审、插件集合化打包与开发者生态工具化、以及生产级压测与 3.0 发布基线。

---

## Phase 18：全站 Apple 级交互细节打磨与冗余文案终审

### 1. 阶段目标与边界
- **目标**：对宿主与全部 8 个插件开展像素级交互细节统一与**自动化冗余文案巡检清洗**，确保每个页面的标题、间距、键盘快捷键、加载骨架、空态、错误态与动效达到统一 Apple macOS HIG 水准。
- **不做**：不改动核心后端业务与数据协议。
- **前置依赖**：Phase 17。

### 2. 涉及文件与插件清单
- `[NEW]` `scripts/audit-ui-copy.mjs`（自动化文案与 UI 纪律巡检脚本：扫描所有 `apps/web/src` 与 `plugins/*/src` 的主标题长度、违禁冗余词列表、`setInterval` 轮询 `/api/`、内联硬编码色值）
- `[MODIFY]` `apps/web/src/components/SpotlightModal.tsx`（扩展 `Ctrl+K` 全局命令面板：支持搜索并直达任意数据集、模型 Profile、炼丹历史、ComfyUI 启动与算力切号）
- `[MODIFY]` `packages/ui/src/components.tsx` & `apps/web/src/index.css`（统一焦点环、微动效时长 `150ms cubic-bezier(0.2, 0, 0, 1)`、统一表格与卡片圆角/内边距标尺、浅色与深色对比度满足 WCAG AA）
- `[MODIFY]` 全部 8 个插件的 `client.tsx` 与 `ui/*.tsx`（逐页清理剩余啰嗦描述、补齐加载骨架与失败重试卡、统一所有表单项括号说明迁移至 `InfoTooltip`）

### 3. 数据模型与接口契约
- `scripts/audit-ui-copy.mjs` 强制扫描规则：
  1. 页面 `<h1>` 文案长度 ≤ 12 字符；
  2. 禁止页面顶部出现含 `·` 拼接 3 项以上技术特性的长副标题；
  3. 禁止按钮文本长度 > 10 字符（含动态变量除外）；
  4. 零 `setInterval` 轮询 `/api/`、零 `any`、零裸硬编码 `#hex` 背景色（必须走 `--nova-*` CSS 变量）。

### 4. 核心流程与状态机
- 全局快捷键矩阵：
  - `Ctrl+K`：打开 Spotlight 全局命令面板
  - `Ctrl+1` ~ `Ctrl+6`：快速切换侧边栏主模块（总控台 / 炼丹 / 数据集 / ComfyUI / 模型与存储 / 算力与任务）
  - `Esc`：关闭当前最顶层弹窗或 Inspector 抽屉
  - `Ctrl+,`：直达系统设置

### 5. 交互与极简 UI 规范
- 所有页面加载态统一采用平滑骨架块（禁止文字闪烁或纯白空屏）；所有错误态统一提供「1 句人话原因 + 1 个重试按钮」；所有删除/停卡/强停高危操作统一走二次确认弹窗且默认焦点落在「取消」。

### 6. 跨插件联动与降级行为
- `SpotlightModal` 动态读取已启用插件注册的快捷动作，停用某插件后其命令项即时消失。

### 7. 硬验收门禁
- 运行 `node scripts/audit-ui-copy.mjs` 退出码 0（0 处冗余文案或样式违规）。
- 浏览器在 `1280×800` 与 `1920×1080`、浅色与深色模式下走查全部 8 插件页面，0 横向溢出、0 截断重叠、0 控制台错误；`pnpm verify` 全绿。

---

## Phase 19：插件集合化打包、配置迁移与 SDK v2 开发者生态

### 1. 阶段目标与边界
- **目标**：为团队多人协作与外部开发者提供**开箱即用的插件工程化工具链**——包括自动化插件脚手架 CLI、插件契约合规自检工具、插件版本兼容/配置自动迁移验证，以及按集合分组的 `.zip` 插件包构建脚本，让接手者与外部贡献者 5 分钟就能创建并发布合规插件。
- **不做**：不搭建云端中心化在线插件商店服务器（坚持本地隐私优先、离线可热装）。
- **前置依赖**：Phase 18。

### 2. 涉及文件与插件清单
- `[NEW]` `scripts/create-plugin.mjs`（交互式/参数化插件脚手架：`pnpm create-plugin --id ext.my-tool --category utility` 自动生成标准 `nova.plugin.json`、`package.json`、`src/server.ts`、`src/client.tsx`、`esbuild.config.mjs` 与 Vitest 测试模板）
- `[NEW]` `scripts/verify-plugin-contract.mjs`（自动化插件合规检测器：校验 `nova.plugin.json` Schema、产物存在性、零跨插件 import、零宿主内部依赖、无符号链接、压缩包体积上限、热启停资源无泄漏）
- `[NEW]` `scripts/pack-plugin-zip.mjs`（一键将任意插件打成可分发 `.zip` 包，自动过滤 `.map` 与 `node_modules`）
- `[MODIFY]` `packages/core/src/plugins/pluginManager.ts`（增加插件升级前自动备份旧版配置与版本兼容性语义化提示）
- `[MODIFY]` `docs/PLUGIN_DEVELOPMENT.md`（同步更新至 SDK v2 完整契约：`ModelProfile`、`StorageCloudProvider`、`WorkflowAutomationPort`、集合化 `contributes.group` 与脚手架用法）
- `[MODIFY]` `package.json`（新增 `plugin:create`、`plugin:verify`、`plugin:pack` 标准脚本）

### 3. 数据模型与接口契约
- 脚手架生成插件的硬性合规约束：
  - `id` 严禁以 `nova.` 开头（保留给官方内置插件），必须采用 `<vendor>.<name>`；
  - `esbuild.config.mjs` 自动将 `react`、`react-dom`、`lucide-react`、`@nova/ui` 重定向至 `globalThis.__NOVA_HOST__`；
  - 默认内置 `tests/*.test.ts` 验证插件加载、路由响应与 `dispose()` 清理。

### 4. 核心流程与状态机
- 外部插件升级流：上传新版 `.zip` → 校验 `apiVersion` 兼容与 `id` 一致 → 解压至临时目录并运行 Manifest 校验 → 备份旧版本与 Settings → 停用旧版并回收全部 `Disposable` → 原子替换目录 → 执行 `onMigrateSettings` → 激活新版（任一步失败自动原子回滚旧版）。

### 5. 交互与极简 UI 规范
- 插件中心 `PluginsPage` 在每个外部插件卡片补充「导出诊断信息」与清晰的版本兼容徽章（无冗长文案）。

### 6. 跨插件联动与降级行为
- 使用 `scripts/create-plugin.mjs` 生成的外部示例插件可在 0 官方插件与 8 官方插件全开两种模式下均通过 `verify-plugin-contract.mjs` 与热安装测试。

### 7. 硬验收门禁
- 端到端工具链验收：运行 `pnpm plugin:create` 生成临时外部插件 → 编译 → `pnpm plugin:verify` 退出码 0 → `pnpm plugin:pack` 打成 `.zip` → 通过 `/api/core/plugins/install-zip` 热安装、启用、重载、卸载全程 0 报错（测试后清理临时目录）。
- 运行 `pnpm verify` 全绿。

---

## Phase 20：生产级稳定性压测、性能基线与 3.0 发布交付

### 1. 阶段目标与边界
- **目标**：建立面向长期生产使用的**性能指标、长时稳定性压测与可重复发布流水线**，完成 20 阶段全量终验并产出星枢 Nova Studio 3.0 正式发布基线。
- **不做**：不在本阶段引入破坏性新功能；仅做性能优化、内存/句柄泄漏清零、打包验证与发布文档收口。
- **前置依赖**：Phase 19。

### 2. 涉及文件与插件清单
- `[NEW]` `scripts/bench-runtime.mjs`（自动化性能与稳定性压测脚本：测量冷启动至 `/api/core/health` 200 耗时、活跃 SSE 下 10,000 条模拟训练日志持续推送后的 Node RSS 内存变化、频繁热启停/热重载 20 轮后的监听器/定时器泄漏检查、活跃 SSE 下 `stdin` EOF 优雅退出耗时）
- `[MODIFY]` `scripts/stage-desktop-resources.mjs`（确保 8 个官方插件的 `dist/*.mjs`、`scripts/*.py` 与内置 `profiles/*.json` 全部完整打包进 `resources/runtime/`，并在缺失任一核心脚本时 fail-fast）
- `[MODIFY]` `apps/desktop/src-tauri/tauri.conf.json` & `package.json`（版本号统一升至 `3.0.0`，验证严格 CSP 覆盖所有新插件静态资源与样本图预览）
- `[MODIFY]` `README.md`、`ARCHITECTURE.md`、`CHANGELOG.md`（更新至 3.0 双主线 8 插件完整架构说明与 20 阶段交付清单）

### 3. 生产级硬性性能与稳定性指标

| 指标项 | 生产基线门槛 |
| :--- | :--- |
| 微内核冷启动至 `/api/core/health` 200 | **< 1,500 ms** |
| 活跃 SSE 连接下 `stdin` EOF 优雅退出 | **< 200 ms**（退出码 0 且自动清理 `control-token.json`） |
| 模拟 10,000 条训练日志 + 200 点 Loss 曲线后内存增量 | **< 40 MB**（无监听器/Buffer 泄漏） |
| 插件连续热启停 / 热重载 20 轮后残留句柄/事件监听 | **0 增量** |
| Web 主包 gzip 体积 | **< 150 KB** |
| 全仓静态红线扫描 | `ANY_HITS=0`, `CROSS_PLUGIN=0`, `API_POLL_INTERVAL=0`, `HOST_PLUGIN_ID_HARDCODES=0`, `UI_COPY_VIOLATIONS=0` |

### 4. 核心流程与发布清单
1. 运行 `pnpm verify`（全仓 `typecheck` + 全部 Vitest 套件 + 全量构建）；
2. 运行 `node scripts/audit-ui-copy.mjs` 与 `node scripts/bench-runtime.mjs` 全部达标；
3. 运行 `pnpm stage:desktop` 与 Tauri 2 NSIS Release 构建（Windows PowerShell 5.1 下过滤 `w64devkit` 并前置 `%LOCALAPPDATA%\tauri\NSIS`）；
4. 在脱离源码目录的独立路径下启动打包后安装程序，核验：
   - Tauri WebView2 跨站写操作（插件启停/设置保存/炼丹/ComfyUI）0 个 403；
   - 本机 Windows + WSL2 NAT 代理自动桥接连通 Google；
   - 炼丹主线（3 步向导 → 预检 → 监控 → 交付）与 ComfyUI 独立主线全通；
   - 本机 `Comfy Desktop\installations.json` 时间戳与内容 100% 未触碰；
5. 打 Git Release Tag `v3.0.0` 并同步推送远端仓库。

### 5. 交互与极简 UI 规范
- 终验所有 8 插件在安装版客户端内的真实视觉呈现、托盘最小化/退出守卫弹窗与系统通知链路。

### 6. 跨插件联动与降级行为
- 终验 0 插件、仅 ComfyUI 线、仅炼丹线、8 插件全开四种模式的打包客户端冷启动与热切换。

### 7. 硬验收门禁
- 全部 20 阶段交付物、单测、压测、文案巡检、打包产物与真机端到端验收 100% 通过，仓库无未跟踪垃圾文件与密钥残留，正式达成 **Nova Studio 3.0** 里程碑。
