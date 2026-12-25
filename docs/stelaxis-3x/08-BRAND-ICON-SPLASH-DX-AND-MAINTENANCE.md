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

## 4. 已知大文件拆分清单（严守 `< 300` 行）

当前仓库共有 **16 个业务源码文件超过 300 行**（含 `plugins/` 10 个、`packages/` 3 个、`apps/` 3 个），重构过程中必须全部拆解完毕：

### `plugins/provider-colab/src/`（7 个）

| 原文件 | 当前行数 | 拆分方案 |
| :--- | :---: | :--- |
| `accountStore.ts` | 739 | 拆为 `accountStore.ts`（索引读写）、`accountKeyring.ts`（凭据隔离）、`accountValidation.ts`（结构与字段校验） |
| `usageTracker.ts` | 517 | 拆为 `usageTracker.ts`（状态缓存与过期判定）、`usageParser.ts`（输出解析）、`usagePoller.ts`（定时刷新与退避） |
| `execRunner.ts` | 498 | 拆为 `execRunner.ts`（调度与取消）、`execScriptWrap.ts`（脚本封装）、`execResultParse.ts`（退出码与输出解析） |
| `wslHost.ts` | 429 | 拆为 `wslHost.ts`（WSL 探测与分发版）、`wslPaths.ts`（路径与状态表达）、`wslCliProbe.ts`（`colab` CLI 探测） |
| `tunnelManager.ts` | 421 | 拆为 `tunnelManager.ts`（会话与端口台账）、`tunnelProcess.ts`（SSH 子进程与保活重连）、`tunnelHealth.ts`（本地探活） |
| `costGuard.ts` | 329 | 拆为 `costGuardEval.ts`（纯函数评估与续期计算）、`costGuard.ts`（执行停卡与通知） |
| `wslTransfer.ts` | 321 | 拆为 `wslTransfer.ts`（分片调度）、`wslChunkHash.ts`（SHA-256 核验与临时清理） |

### `plugins/trainer-studio/src/`（3 个）

| 原文件 | 当前行数 | 拆分方案 |
| :--- | :---: | :--- |
| `trainRunner.ts` | 440 | 拆为 `trainRunner.ts`（主状态机）、`trainStagePrep.ts`（预检/传数据/拉模型）、`trainStageExec.ts`（安装/启动/监控衔接） |
| `trainLaunch.ts` | 331 | 拆为 `trainLaunch.ts`（请求受理与锁）、`trainSpecBuild.ts`（构造 `StelaxisTrainConfig` 与运行上下文） |
| `runIntervention.ts` | 315 | 拆为 `runIntervention.ts`（控制指令下发）、`runResume.ts`（断点核验与续训重构） |

### `packages/` 与 `apps/`（6 个）

| 原文件 | 当前行数 | 拆分方案 |
| :--- | :---: | :--- |
| `packages/core/src/plugins/pluginManager.ts` | 774 | 拆为 `pluginManager.ts`（生命周期调度）、`pluginLoader.ts`（清单校验与模块加载）、`pluginInstall.ts`（热装/卸载/回滚） |
| `packages/core/src/registry/capabilityRegistry.ts` | 358 | 拆为 `capabilityRegistry.ts`（能力注册表）、`resourceRefGuard.ts`（资源引用保护聚合） |
| `packages/ui/src/components.tsx` | 482 | 拆为 `components/Button.tsx`、`components/Card.tsx`、`components/Dialog.tsx`、`components/Feedback.tsx` 与 `components/index.ts` |
| `apps/server/src/app.ts` | 441 | 拆为 `app.ts`（Fastify 实例与插件挂载）、`sseHub.ts`（单条 SSE 连接池与事件广播）、`staticWeb.ts`（静态资源与响应头） |
| `apps/server/src/controlApi.ts` | 332 | 拆为 `controlApi.ts`（核心与健康路由）、`pluginApi.ts`（插件生命周期与能力路由） |
| `apps/desktop/src-tauri/src/main.rs` | 347 | 维持极薄壳（严禁业务逻辑），拆为 `main.rs`（入口与窗口事件）、`tray.rs`（托盘菜单与图标）、`sidecar.rs`（Node 子进程守护与健康探测） |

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
3. **开发工具链**（在根 `package.json` 现有脚本之外新增 7 个 `pnpm` 脚本）：
   - `pnpm build:icons`（`node scripts/build-icons.mjs`）：从 `docs/stelaxis-3x/assets/` SVG 原稿生成全尺寸桌面图标与托盘图标。
   - `pnpm plugin:create --id <vendor>.<name> --category <cat>`：生成标准 `stelaxis.plugin.json`、前后端入口、`esbuild.config.mjs`（自动将宿主共享库映射至 `globalThis.__STELAXIS_HOST__`）与 Vitest 测试模板。
   - `pnpm plugin:verify <dir>`：离线检查清单 Schema、禁止 `stelaxis.*` 前缀、禁止跨插件或 `@stelaxis/core` 导入、禁止重复打包 `react/@stelaxis/ui`、禁止符号链接、包体上限、热启停泄漏。
   - `pnpm plugin:pack <dir>`：打成可分发 `.zip` 包（过滤 `.map` 与 `node_modules`）。
   - `pnpm audit:copy`（`node scripts/audit-ui-copy.mjs`）：执行文案、禁用词与静态约束扫描。
   - `pnpm bench`（`node scripts/bench-runtime.mjs`）：运行冷启动、EOF 退出、RSS 与热重载泄漏基准。
   - `pnpm release`：按顺序执行 `build:icons` → `verify` → `audit:copy` → `bench` → `stage:desktop` → NSIS Release 构建与校验和生成。
   - **脚本 Shell 约束**：新增脚本优先写成跨平台 `.mjs`；Windows PowerShell 5.1 终端命令与 `.ps1` 脚本严禁使用 `&&` 或 `||`（多步改用 `;` 并检查 `$LASTEXITCODE`）。
4. **清晰报错**：所有插件加载、清单校验与配置解析错误必须输出中文客观定位（包含具体文件名、字段路径、行号或期望类型）。
5. **最小示例插件**：随仓库提供 1 个可直接运行与热装的外部示例插件目录（位于 `examples/hello-plugin/`），不混入正式打包产物。
6. **后续扩展接口**：`ComputeProvider`（可接 SSH/其他云平台）、`TrainingEngine`（可接第三方训练框架）与 `workload-workspace` 预留槽位均通过 `ctx.registry` 独立扩展。
