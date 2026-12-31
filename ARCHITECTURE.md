# Stelaxis 3 的架构与构建

本分支面向 Windows x64 的离线候选。使用场景和验证范围见[中文说明](./README.md)。当前契约以 [SDK 顶层导出](./packages/plugin-sdk/src/index.ts)、插件清单和测试为准。[3.x 设计参考](./docs/stelaxis-3x/README.md)保留原规划，包含本分支范围之外的模型与预留功能。

## 请求与事件

```mermaid
flowchart LR
    Desktop["Tauri 2"] --> UI["React 工作台"]
    Desktop --> Node["Node 24 本机进程"]
    UI <-->|"HTTP 与单条 SSE"| Node
    Node --> Core["Fastify 与微内核"]
    Core --> DB[("SQLite")]
    Core <-->|"能力注册与事件"| Plugins["九个插件"]
    SDK["SDK v3"] -.-> Core
    SDK -.-> Plugins
```

- `apps/desktop` 使用 Tauri 2 管理窗口、托盘、原生文件选择、通知和自有后端。正常窗口位置与最大化状态分开保存，工作区发生改变时按当前显示器可见范围恢复。
- `apps/server` 仅监听环回地址。桌面端固定 `127.0.0.1:8675`，开发服务可以另选端口。桌面壳核对进程管道中的启动标识、PID 和健康响应。端口已占用时中止启动，不连接该监听程序。
- `packages/core` 管理插件发现、设置、能力表、事件、任务、会话独占锁和资源引用。`packages/plugin-sdk` 公开跨插件契约，`packages/ui` 提供共享控件。插件通过顶层导出与宿主协作，禁止读取另一插件内部实现。
- `apps/web` 承载导航、插件管理、设置和动态页面。页面共享 `GET /api/core/events`，按 `plugin.changed` 等事件刷新能力。离开编辑页时处理未保存改动。只记住正常页面位置，避免重复执行跳转参数。
- 浏览器资源、服务与插件产物都来自本次构建。客户端模块使用宿主提供的 React 和 UI，重载时按版本更新。桌面运行时无需源码树和工作区 `node_modules`。

## 九个内置插件

清单使用 `apiVersion: "3"`。下表省略 ID 前缀 `stelaxis.`。训练引擎、打标和采集作为附属能力，可单独启停。

| 插件 | 主要职责 | 依赖缺席时 |
| --- | --- | --- |
| trainer-studio | 数据集、训练参数、显卡选择、启动、监控和只读历史 | 支持直填本地目录，缺引擎或算力时阻止启动 |
| training-engine | 配置校验与预设、模型包、脚本、控制命令和遥测 | 本机检查可独立进行，训练需对应环境 |
| dataset-studio | 相册、视频与配对图、标注、移除和恢复 | 保留手动编辑 |
| dataset-tagger | 批量打标与标注改写 | 停用后隐藏相关操作 |
| dataset-collector | 素材采集和标签字典 | 停用后使用普通文本输入 |
| provider-colab | 账号与会话、预算、文件传输、WSL 和端口转发 | 不可用时停止分配，未知余额与真实零余额分开 |
| storage-cloud | 模型源、下载与缓存、产物清单、归档 | 缺 ComfyUI 时隐藏推送 |
| workload-comfyui | 环境管理、工作流体检、隧道、文件热装 | 无存储插件时仍可使用本机文件 |
| workflow-automation | 队列、流水线、对比实验、通知 | 停用后保留单次训练 |

云端应用只保留设计记录。已退役的两个引擎只在历史兼容测试中保留夹具，无法从正式插件目录启动。三种模型包的边界见[模型检查指南](./docs/MODEL_PROFILE_DEBUGGING.md)。

## 持久化与退出

3.1 候选的桌面数据目录为 `%LOCALAPPDATA%\app.stelaxis.desktop.candidate31\data`，SQLite 使用 WAL。壳层、窗口位置、日志和本机控制端共同使用候选标识。壳层启动后端时移除继承的旧库路径，阻止自动读取旧版安装的数据。独立服务端仍保留显式导入历史任务和事件的能力。停机备份时复制完整目录并单独备份外部素材。密钥经设置存储的受保护接口读写，诊断包排除配置正文、命令、凭据、文件路径和日志原文。

`logs` 下的内核日志和桌面故障日志分别按 10 MiB 轮换，含当前文件各保留五份。内核日志只记时间、级别与事件类别。运行任务的业务日志单独通过任务历史查看。

退出前核对活跃任务、算力会话与尚未保存的修改。保留云端会话退出时，程序只关闭自有后端。自动停卡须同时满足用户启用、非复用、非 G4、交付校验成功及全部必需目标归档完成。暂停保留恢复信息。计费状态不确定时需核实服务端状态。

## 从缓存构建 Windows 未签名候选

准备 Node 24、仓库锁定的 pnpm、可用的 Python 和 Git Bash、锁文件依赖缓存、Rust 目标工具链和已缓存的 Tauri 与 NSIS 工具。运行机器须已有 WebView2 Runtime。`STELAXIS_NODE_RUNTIME_DIR` 指向含 `node.exe` 与 `LICENSE` 的官方 Node 24.21.0 Windows x64 分发目录。脚本核对两者的摘要。Windows 构建还需将锁定版 `webview2-com-sys` 的 x64 `WebView2Loader.dll` 置于 `apps/desktop/src-tauri/resources/loader/`。

在已配置上述工具的 PowerShell 会话中，从仓库根目录执行以下命令。

```powershell
$env:CARGO_NET_OFFLINE = 'true'
$env:pnpm_config_offline = 'true'
pnpm install --offline --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw '依赖缓存不完整' }
pnpm build
if ($LASTEXITCODE -ne 0) { throw '初始构建失败' }
pnpm release
if ($LASTEXITCODE -ne 0) { throw '候选构建失败' }
```

`pnpm release` 生成图标和共享包，执行 `pnpm verify` 与 `pnpm audit:copy`，组装临时桌面资源并压测，再按文件摘要逐项对照正式资源，最后离线生成本地未签名 NSIS 包和校验清单。该命令不安装、不上传。`CARGO_TARGET_DIR` 决定构建根目录，未设置时使用 `apps/desktop/src-tauri/target`。安装包位于 `release/bundle/nsis`，报告位于 `candidates` 子目录，也可由 `STELAXIS_CANDIDATE_DIR` 指定。

### 性能与复核

- 使用随包 Node 至少采样五次。从进程启动到健康响应的目标为 1,500 ms 以内，活跃 SSE 下 EOF 退出须低于 200 ms。`STELAXIS_CANDIDATE_DEFER_COLD=1` 只允许冷启动一项超标时生成候选，报告仍标记该项未通过。
- 10,000 条日志与 200 个曲线点完成后，RSS 增量须低于 40 MiB。连续 20 轮启停和重载检查监听与句柄。另测端口冲突、重启归属、网络隔离与资源清理。
- Web 入口脚本 gzip 须低于 150 KiB。报告单列所有 HTML、JS、CSS 的压缩量。插件按需加载，首页网络传输量和主入口文件大小是两个指标。梯度采集开销低于 2% 需在训练环境单测。
- `STELAXIS_SKIP_TOOL_PROBE=1` 跳过环境卡片的 WSL 与 CLI 探测，状态保持未知。它只影响探测，不提供网络隔离。离线复核需配合隔离账户目录、受控本机服务和网络限制。
- 分发前核对安装包解压后的 EXE、图标、加载器、Node、第三方许可和所有运行资源。桌面候选不附带模型权重、完整训练 Python 环境或云服务身份。真实安装、签名、实卡和第三方连接需要单独验证。
