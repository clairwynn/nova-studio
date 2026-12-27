# 08 · 品牌图标、开屏、细节、性能、维护与第三方开发

本文档覆盖 `Stelaxis` 的最终图标与开屏规范、日常使用细节、已知大文件拆分与 Bug 清理、性能目标、长期维护规则与第三方插件开发体验。

## 1. 应用图标（G1 无背景 · 光学质感定稿）

三份已定稿的纯矢量 SVG 原稿位于 [`./assets/`](./assets/)：

| 文件 | 尺寸与用途 | 关键特征 |
| :--- | :--- | :--- |
| [`stelaxis_icon_master.svg`](./assets/stelaxis_icon_master.svg) | `1024×1024` 透明底主稿（桌面图标、安装包、开屏、文档头图） | 无底框；内凹弧边蓝青靛渐变四角星；透视近粗远细连续玻璃轨道环；星体下方蓝青焦散阴影；方向性菲涅尔高光边；微颗粒滤镜去色带 |
| [`stelaxis_icon_small.svg`](./assets/stelaxis_icon_small.svg) | `16 / 24 / 32px` 光学修正版（任务栏、窗口标题栏、favicon） | 加粗轨道环与星体腰部，去掉微颗粒与复杂模糊，小尺寸轮廓锐利 |
| [`stelaxis_icon_tray.svg`](./assets/stelaxis_icon_tray.svg) | 系统托盘单色版 | True Alpha Mask 镂空轨道环，深浅任务栏自动反色清晰可见 |

- 构建脚本 `scripts/build-icons.mjs` 使用纯开发期 SVG 光栅化依赖（如置于 `devDependencies` 的 `@resvg/resvg-js`，零桌面端运行时体积增量）统一从上述 SVG 生成 Tauri 所需的 `.ico`、`.icns` 与多档 `.png`（含 `16/24/32/48/64/128/256/512/1024`）。
- 禁止用位图手工二次涂抹覆盖矢量原稿；后续微调直接改源 SVG 并重跑脚本。

## 2. 品牌开屏动画（1.0–1.5s）

- **背景适配**：随系统浅/深色切换（浅色 `#F5F7FA`，深色 `#0D1117`），窗口无边框居中显示。
- **直接复用 SVG 矢量原稿**（不引入视频或 Lottie 等重依赖）：
  - `0–350ms`：轨道环路径沿 `stroke-dashoffset` 柔和描边显现；
  - `250–850ms`：主星体自 `scale(0.92)` 平滑淡入至 `1.0`（`cubic-bezier(0.22, 1, 0.36, 1)`），伴随一次柔和上左至下右的透明度光带扫过；
  - `700–1100ms`：星标下方浮现 `Stelaxis` 字母标（无衬线中等字重，微宽字距）；
  - `1100–1450ms`：微内核 `/api/core/health` 返回 `200` 后立即交叉淡出进入主窗口，上限 `1450ms`（若启动耗时超过上限，则保持微弱呼吸等待就绪后立即进入）。
- **无障碍**：检测 `prefers-reduced-motion: reduce` 时跳过位移、描边与光带，仅做静止淡入与淡出。

## 3. 日常使用细节与状态统一

1. **窗口与视图记忆**：持久化主窗口大小、位置（启动时校验仍在当前可见屏幕范围内）、最大化状态与上次访问路由。
2. **主题切换**：支持 `跟随系统 / 浅色 / 深色` 三档，启动首帧即写入根主题属性，禁止白闪。
3. **统一操作体验**：
   - 全局快捷键：`Ctrl+K` 命令面板、`Ctrl+1..6` 切换主侧栏、`Ctrl+,` 打开设置、`Esc` 关闭顶层弹窗/抽屉；
   - 路径、哈希、日志行、ID 统一支持右键/点击复制并弹出短反馈；
   - 存在未保存编辑时离开当前表单/抽屉，弹确认框（默认焦点 `取消`）；
   - 长中文路径、带空格路径统一支持省略显示与悬浮查看完整路径，卡片不溢出撑破布局。
4. **首次启动环境检测**：安静列出实际运行环境状态（Node 版本、WSL2 与 `google-colab-cli` 可用性、本机数据目录可写、磁盘余量），只显示客观检测项，缺项附明确安装/配置入口。
5. **一键导出脱敏诊断包**：在「设置 → 关于 / 诊断」提供 `导出诊断包`，打包版本信息、OS/Node 信息、插件清单状态、最近脱敏日志与环境检测结果（`.zip`），打包前强制剥离 Token、Cookie、邮箱、个人用户名与完整盘符路径。
6. **更新检查与回退**：检查发布页新版本与校验和；安装包保留独立安装路径与数据目录隔离；引擎与外部插件升级失败自动回滚至上一可用版本。
7. **全站状态组件一致**：所有异步页统一使用骨架块加载态、简短客观空态、带 `重试` 按钮的错误态，以及断线/离线顶部细状态条（SSE 断连期间自动显示，重连成功后消除）。

## 4. 已知大文件拆分清单（严守 `< 300` 行 · 基于 P20 `ba1c6f5`）

P20 完成后 `apps/desktop/src-tauri/src/`（`main.rs` 297、`sidecar.rs` 294、`quit_authorization.rs` 85）与 `packages/ui/src/components.tsx` 已在 300 行内；当前仓库实测共有 **36 个业务源码文件超过 300 行**（`plugins/` 28 个、`packages/` 4 个、`apps/` 4 个），重构过程中必须全部拆解至 `< 300` 行：

### `plugins/`（28 个）

| 目录 | 超限文件（当前行数） | 拆分方向 |
| :--- | :--- | :--- |
| `provider-colab/src/`（9） | `accountStore.ts`（757）、`usageTracker.ts`（535）、`execRunner.ts`（498）、`wslHost.ts`（429）、`tunnelManager.ts`（421）、`costGuard.ts`（387）、`wslTransfer.ts`（321）、`driver.ts`（311）、`server.ts`（302） | 按凭据/校验、解析/轮询、脚本封装/结果解析、WSL 探测/路径、SSH 保活/探活、纯函数评估/执行、分片/哈希、路由/驱动拆分 |
| `trainer-studio/src/`（7） | `client.tsx`（331）、`runIntervention.ts`（322）、`delivery.ts`（321）、`ui/useTrainerWizard.ts`（309）、`trainRunner.ts`（308）、`preflight.ts`（307）、`deliveryChunked.ts`（303） | 随 4 步页重构拆离 UI 与 Hook；拆出 `trainStagePrep` / `trainStageExec`、`runResume`、分片传输与清单构建子模块 |
| `workload-comfyui/src/`（5） | `ui/useComfyState.ts`（334）、`comfyRunner.ts`（318）、`ui/ComfyRunningPanel.tsx`（317）、`comfyScripts.ts`（301）、`ui/comfyActions.ts`（301） | 按会话状态、启动/备份脚本、运行面板视图、动作派发拆分 |
| `workflow-automation/src/`（4） | `scheduler.ts`（341）、`server.ts`（337）、`runLifecycle.ts`（323）、`client.tsx`（301） | 按队列调度、熔断接力、路由注册与 3 标签 UI 拆分 |
| `dataset-studio/src/`（2） | `client.tsx`（342）、`CaptionBatchModal.tsx`（304） | 随数据集 3 插件拆分与两级相册重写下沉子组件与批量操作模块 |
| `storage-cloud/src/`（1） | `sources.ts`（301） | 拆出源站 URL 规范化/SSRF 校验辅助模块 |

### `packages/` 与 `apps/`（8 个）

| 原文件 | 当前行数 | 拆分方案 |
| :--- | :---: | :--- |
| `packages/core/src/plugins/pluginManager.ts` | 989 | 拆为 `pluginManager.ts`（生命周期调度）、`pluginLoader.ts`（清单校验与模块加载）、`pluginInstall.ts`（热装/卸载/回滚） |
| `packages/core/src/registry/capabilityRegistry.ts` | 371 | 拆为 `capabilityRegistry.ts`（能力注册表）、`resourceRefGuard.ts`（资源引用保护聚合） |
| `packages/core/src/db/database.ts` | 327 | 拆出建表/迁移 SQL 定义至 `schema.ts` |
| `packages/core/src/db/settingsStore.ts` | 316 | 拆出脱敏与版本冲突校验至 `settingsGuard.ts` |
| `apps/server/src/app.ts` | 361 | 拆出静态资源响应与 SSE 广播辅助模块 |
| `apps/server/src/controlApi.ts` | 355 | 拆为 `controlApi.ts`（核心与健康路由）、`pluginApi.ts`（插件生命周期与能力路由） |
| `apps/web/src/components/QuitGuardModal.tsx` | 314 | 拆出活跃任务/会话列表渲染子组件 |
| `apps/web/src/pages/PluginsPage.tsx` | 301 | 拆出插件详情/诊断操作区子组件 |

## 5. 已知问题清理与性能目标

- **清单与文档同步**：全部 9 个实装插件清单统一 `apiVersion: "3"`（修复此前 6 个仍为 `"1"` 的不一致）；同步更新 `ARCHITECTURE.md`（修正过时的“6 个插件”描述）与根目录双语文档。
- **渲染性能**：数据集画廊（千级图片）与训练监控台终端日志（万行级）统一使用虚拟列表，确保滚动帧率稳定、DOM 节点恒定。
- **日志与错误规范**：
  - 统一错误响应结构：`{ ok: false, code: string, message: string, detail?: string }`；
  - 服务端日志分级（`info / warn / error`）并按单文件 `10 MB` / 最多 `5` 份自动滚动清理；
- **硬性能指标**：
  - 微内核冷启动至 `/api/core/health` 200：`< 1,500 ms`
  - 活跃 SSE 下 `stdin` EOF 优雅退出：`< 200 ms`（退出码 `0` 并清理控制令牌文件）
  - 推送 `10,000` 条模拟训练日志与 `200` 点曲线后 Node RSS 增量：`< 40 MB`
  - 插件连续热启停 / 热重载 `20` 轮后残留监听器与定时器：`0` 增量
  - Web 主包 gzip 体积：`< 150 KB`
  - `stelaxis_train` 梯度健康度采集额外步耗时：`< 2%`

## 6. 第三方开发体验与扩展维护

1. **SDK v3 稳定承诺**：公开 API 只限 `@stelaxis/plugin-sdk` 与 `@stelaxis/ui` 顶层导出；主版本不删除稳定接口，废弃字段至少保留 1 个次版本周期并给出迁移说明。
2. **崩溃隔离与资源回收**：插件激活、路由handler、定时器与事件监听统一经 `PluginContext` 托管并设超时（激活 15s、停用 5s）；单个插件抛错仅将该插件标为 `error`，不影响宿主与其他插件运行；停用或热重载时自动释放全部路由、监听、定时器与注册能力。
3. **开发工具链**：
   - P19–P20 已在根 `package.json` 内置：`pnpm plugin:create`（含兼容别名 `create-plugin`）、`pnpm plugin:verify`、`pnpm plugin:pack`；`scripts/` 已有 `audit-ui-copy.mjs`、`audit-ui-source.mjs`、`bench-runtime.mjs`。
   - 3.x 需在根 `package.json` 补齐 4 个脚本，并将 `audit-ui-copy.mjs` 扩充 `09` 号文档规则 6–7：
     - `pnpm build:icons`（`node scripts/build-icons.mjs`）：从 `docs/stelaxis-3x/assets/` SVG 原稿生成全尺寸桌面图标与托盘图标。
     - `pnpm audit:copy`（`node scripts/audit-ui-copy.mjs`）：执行文案、禁用词与静态约束扫描。
     - `pnpm bench`（`node scripts/bench-runtime.mjs`）：运行冷启动、EOF 退出、RSS 与热重载泄漏基准。
     - `pnpm release`：按顺序执行 `build:icons` → `verify` → `audit:copy` → `bench` → `stage:desktop` → NSIS Release 构建与校验和生成。
   - **脚本 Shell 约束**：新增脚本优先写成跨平台 `.mjs`；Windows PowerShell 5.1 终端命令与 `.ps1` 脚本严禁使用 `&&` 或 `||`（多步改用 `;` 并检查 `$LASTEXITCODE`）。
4. **清晰报错**：所有插件加载、清单校验与配置解析错误必须输出中文客观定位（包含具体文件名、字段路径、行号或期望类型）。
5. **最小示例插件**：随仓库提供 1 个可直接运行与热装的外部示例插件目录（位于 `examples/hello-plugin/`），不混入正式打包产物。
6. **后续扩展接口**：`ComputeProvider`（可接 SSH/其他云平台）、`TrainingEngine`（可接第三方训练框架）与 `workload-workspace` 预留槽位均通过 `ctx.registry` 独立扩展。
