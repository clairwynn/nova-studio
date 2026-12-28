# 系统架构说明（ARCHITECTURE）

## 1. 总体分层架构

Stelaxis 3.0.0 离线候选由微内核、热插拔插件和 Tauri 原生桌面壳组成。训练与 ComfyUI 两条主线各自发现所需能力，共享宿主和算力能力。

```mermaid
flowchart TD
    DESKTOP["apps/desktop (Tauri 2 Rust 壳)<br/>无边框窗口 · 系统托盘 · 原生对话框 · Node Sidecar 守护"]
    WEB["apps/web (React 19 + Vite + @stelaxis/ui)<br/>Apple 浅色极简 HIG · 单条 SSE · 动态 ESM 插件宿主"]
    SERVER["apps/server + packages/core (Node 24 + Fastify)<br/>PluginManager · EventBus · RunOrchestrator · node:sqlite"]
    SDK["packages/plugin-sdk<br/>Zod Manifest · ComputeProvider · TrainingEngine · DatasetProvider"]
    PLUGINS["plugins/ & data/user-plugins/<br/>运行时扫描 · 本地目录/.zip 热装 · 启停/重载 · 崩溃隔离"]

    DESKTOP --> WEB
    DESKTOP --> SERVER
    WEB <-->|"HTTP REST + 单条 /api/core/events SSE"| SERVER
    SDK -.-> SERVER
    SDK -.-> PLUGINS
    SERVER <-->|"动态 import() + Disposable 回收"| PLUGINS
```

## 2. 目录职责边界

| 目录 | 职责 | 约束 |
| :--- | :--- | :--- |
| `packages/plugin-sdk` | 所有跨边界接口与 Zod Schema 的单一真相源 | 零业务实现，仅依赖 `zod` |
| `packages/ui` | Apple 浅色优先双主题原子组件库与 `SchemaForm` | 零业务逻辑，供主壳与插件共享 |
| `packages/core` | `StelaxisDatabase` (`node:sqlite` WAL)、`EventBus`、`CapabilityRegistry`、`RunOrchestrator`、`PluginManager` | 不直接依赖任何具体插件 |
| `apps/server` | Fastify 单端口本地网关（默认 `127.0.0.1:8675`）、SSE 推流、插件路由转发、静态前端托管 | 极薄适配层 |
| `apps/web` | 桌面主壳、`Ctrl+K` Spotlight、插件管理中心、系统设置、动态 ESM 宿主 | 绝不硬编码特定插件业务 |
| `apps/desktop` | Tauri 2 Rust 原生壳 | 只做原生窗口、托盘、对话框、通知与 Sidecar 拉起 |
| `plugins/*` | 8 个官方插件（均按第三方插件同等规范动态加载） | 禁止插件间互相 `import` 源码，一律经 `CapabilityRegistry` 通信 |

## 3. 八个官方插件

1. `stelaxis.provider-colab`（`plugins/provider-colab`）：Colab Playground IPC（2s 合并缓存）+ WSL2 纯 ASCII Base64 / stdin 传输 + 12 MiB 分片传收与 SHA-256 + `setsid -w` Drive 挂载 + 3 项原子热补丁。
2. `stelaxis.dataset-studio`（`plugins/dataset-studio`）：NTFS Junction 零拷贝联接与安全解绑、纯 Node GB18030 `.zip` 安全解压（防 Zip-Slip / Windows 保留名 / zip-bomb）、图文标注工作台。
3. `stelaxis.engine-headless-lora`（`plugins/engine-headless-lora`）：云端无头 LoRA 训练器适配器，内置 Anima / MOSS-Image / FLUX 配方，支持 Git Commit 锁版、一键检查上游更新与外部 JSON 配方热导入。
4. `stelaxis.engine-custom-script`（`plugins/engine-custom-script`）：零代码万能脚本训练器引擎，通过安装脚本、启动命令模板与正则即可接入任意新训练器。
5. `stelaxis.trainer-studio`（`plugins/trainer-studio`）：通用炼丹编排插件，独立 `/content/runs/<runId>` 隔离、CU/时长预估、断点续训、服务重启自动重附着、零丢数据自动停卡守卫。
6. `stelaxis.workload-comfyui`（`plugins/workload-comfyui`）：轻量 ComfyUI 云显卡隧道（外部浏览器或拉起本机 Comfy Desktop、不改 `installations.json`、工作流与按子目录防覆盖 LoRA 同步、重启验活续期）。

7. `stelaxis.storage-cloud`（`plugins/storage-cloud`）负责多源模型下载、持久缓存和训练产物多目标归档。
8. `stelaxis.workflow-automation`（`plugins/workflow-automation`）负责队列、网格实验、异常熔断和脱敏通知。

## 4. 数据持久化与实时通信

- **本地 SQLite（`data/stelaxis.db`）**：6 张表（`settings`、`plugins`、`datasets`、`recipes`、`runs`、`run_events`），开启 WAL 模式；密钥字段写入 `is_secret=1`，所有设置查询接口自动返回 `__REDACTED__`。
- **统一 SSE 事件总线（`GET /api/core/events`）**：前端全站共享 1 条长连接接收 `plugin.changed`、`run.updated`、`run.log`、`compute.changed`、`dataset.changed`、`settings.changed`、`notification` 事件，彻底消除轮询风暴。

## 5. 桌面运行时与发布验证

`pnpm stage:desktop` 从实际构建复制 Web、微内核、官方插件清单与入口、Colab Python 脚本和模型画像。Windows x64 桌面候选随包携带 Node 24.21.0 Windows x64 及许可证，GNU 构建将对应架构的 `WebView2Loader.dll` 放在应用程序同级。WebView2 Runtime 需预先存在。部署运行时不依赖源码树或 `node_modules`。

桌面壳只管理自身启动的 Node 子进程。子进程完成绑定和插件发现后通过进程管道报告实例身份，桌面壳再核对环回健康响应。端口冲突时不接入原监听者。退出请求经过任务与会话保护。批量停止前逐个复查授权和剩余会话，提供器在释放前再次核对账号和实际云端实例。旧缓存或实时结果不完整只用于展示，退出时可以保留会话。桌面壳随后以 stdin EOF 关停自身子进程。SSE 活跃时也应关停并清除本次控制令牌。

候选需要通过全量 `pnpm verify`、文案扫描、真实构建入口压测、桌面资源检查和未签名 NSIS 产物逐文件核验。离线运行场景包括零插件、仅训练线、仅 ComfyUI 线和全开，配合本机替身行使跨域写入、热切换和两个工作流。真实安装、签名、真实 WSL/云端及 GPU 另验。

压测以带齐八个插件的隔离打包运行时计时，从 spawn 到首次真实 health 200 小于 1,500 ms，活跃 SSE 下 stdin EOF 到进程退出小于 200 ms。10,000 条日志和 200 点 Loss 排空后 RSS 增量须小于 40 MiB。20 轮停用、启用、重载后监听与句柄零增量，Web 入口 gzip 小于 150 KB。参见[路线图与门槛](./docs/roadmap/07-PHASES-18-TO-20-POLISH-AND-RELEASE.md#phase-20生产级稳定性压测性能基线与-30-发布交付)。

### 从缓存构建 Windows 未签名候选

从 Stelaxis 源码根开始。先准备已核验的 Node 24.21.0 Windows x64 分发目录（含 `node.exe` 和 `LICENSE`）、锁文件所需的 pnpm 与 Cargo 缓存、目标工具链和 NSIS 缓存。在隔离构建会话中设置 `STELAXIS_NODE_RUNTIME_DIR`、`CARGO_NET_OFFLINE=true` 和实际工具链路径。Windows GNU 构建还需将锁定 `webview2-com-sys` 依赖提供的 x64 `WebView2Loader.dll` 放入 `apps/desktop/src-tauri/resources/loader/`。该文件由 Windows 配置映射到应用 EXE 同级。使用该 Windows 配置的 Tauri 开发和发布构建都需要先准备 Loader 并完成 staging。纯 Web 开发只需要 Web 构建和本机服务。

```powershell
pnpm install --offline --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Offline dependency install failed' }
pnpm build
if ($LASTEXITCODE -ne 0) { throw 'Initial packages and plugin build failed' }
pnpm verify
if ($LASTEXITCODE -ne 0) { throw 'Stelaxis verification failed' }
pnpm stage:desktop -- --node-dir $env:STELAXIS_NODE_RUNTIME_DIR
if ($LASTEXITCODE -ne 0) { throw 'Desktop resource staging failed' }
$stelaxisBenchReport = Join-Path $env:TEMP ('stelaxis-p20-' + [guid]::NewGuid().ToString('N') + '.json')
node scripts/bench-runtime.mjs --out $stelaxisBenchReport
if ($LASTEXITCODE -ne 0) { throw 'Runtime performance gate failed' }

Push-Location apps/desktop
try {
    node ./node_modules/@tauri-apps/cli/tauri.js build --ci --no-sign --bundles nsis -- --locked --offline
    if ($LASTEXITCODE -ne 0) { throw 'Offline Tauri build failed' }
} finally {
    Pop-Location
}
```

干净检出时，首次 `pnpm build` 会生成插件工具测试使用的共享包和官方插件产物。工作区可将本机的附加 Tauri 合并配置通过 `--config` 传入。正式封包使用已离线准备的 NSIS 和 Cargo 缓存。执行后检查安装包、应用 EXE、Loader、Node 及运行时资源清单和哈希。
