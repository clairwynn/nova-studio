<div align="center">

<img src="./docs/stelaxis-3x/assets/stelaxis_icon_master.svg" width="96" alt="Stelaxis">

<h1>Stelaxis</h1>

<p>插件化 Windows x64 云端 AI 算力、模型训练与 ComfyUI 桌面工作台</p>

<p>
  <a href="https://github.com/clairwynn/stelaxis/releases/tag/v3.1.0"><img src="https://img.shields.io/badge/release-v3.1.0-3B82F6" alt="Release v3.1.0"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0F172A" alt="Windows x64">
  <img src="https://img.shields.io/badge/plugins-9%20official%20(API%20v3)-0EA5E9" alt="9 Official Plugins">
  <img src="https://img.shields.io/badge/license-MIT-10B981" alt="MIT License">
</p>

<p>
  <a href="./README_EN.md">English</a> ·
  <a href="https://github.com/clairwynn/stelaxis/releases/latest">下载安装包</a> ·
  <a href="./ARCHITECTURE.md">系统架构</a> ·
  <a href="./docs/PLUGIN_DEVELOPMENT.md">插件开发</a> ·
  <a href="./CHANGELOG.md">版本记录</a>
</p>

</div>

---

Stelaxis 是基于 **Tauri 2 + Node.js 24 + React** 的微内核桌面工作台。核心负责插件生命周期、SQLite 本地存储、能力注册表与单条 SSE 事件通道；全部业务功能由 9 个可独立启停的 `stelaxis.*` 官方插件实现。

此分支提供 **Stelaxis 3.1.0 Windows x64 独立候选版**。它与已有正式版分开安装，使用独立的程序名、快捷方式、卸载项、WebView2 配置及本机数据库。手动检查更新只查询正式发布记录。

随包提供 Node.js `24.21.0` Windows x64、网页前端、9 个官方插件、Python 训练内核源码与 3 组内置模型包。权重、第三方账号和远端训练环境需要另备。本机文件检查使用 Python `3.10+`。[候选版使用说明](./docs/CANDIDATE_31.md)

## 下载与校验

- 本分支的安装包为 `Stelaxis 3.1 Candidate_3.1.0_x64-setup.exe`，使用同一构建生成的 `SHA256SUMS.txt` 核对。页首链接指向正式版，与独立候选包分开。
- 运行前提：Windows 10/11 x64（系统已安装 WebView2 Runtime）。
- 完整性核对（PowerShell）：

```powershell
Get-FileHash -LiteralPath '.\Stelaxis 3.1 Candidate_3.1.0_x64-setup.exe' -Algorithm SHA256
```

> 本安装包未进行代码签名。真实权重、WSL2、云端账号、GPU 加速及安装后的 Windows 实机行为需独立验收。

## 官方插件（9 个 · SDK API v3）

| 插件 ID | 名称 | 分类 | 职责 |
| :--- | :--- | :--- | :--- |
| `stelaxis.trainer-studio` | 训练 | `workload` | 4 步训练配置、监控曲线、显存/梯度记录、断点续训与历史查看 |
| `stelaxis.training-engine` | 训练引擎 | `training-engine` | 内置模型包管理、自定义脚本模式、钩子与运行环境检查 |
| `stelaxis.dataset-studio` | 数据集 | `dataset` | 本机图片、视频与配对素材管理，标注编辑与质量体检 |
| `stelaxis.dataset-tagger` | 打标 | `dataset` | 本机或已确认的 OpenAI 兼容视觉接口反推标注 |
| `stelaxis.dataset-collector` | 采集 | `dataset` | 双语标签词典与 Danbooru 素材筛选采集 |
| `stelaxis.workload-comfyui` | ComfyUI | `workload` | 云端 ComfyUI 启动、本机端口转发、环境预设与只读工作流/LoRA 热同步 |
| `stelaxis.storage-cloud` | 模型与存储 | `storage` | 模型来源管理、传输队列、本机缓存与产物库（支持无云盘模式） |
| `stelaxis.workflow-automation` | 任务队列 | `automation` | 串行排队、多阶段衔接、参数对比与失败记录 |
| `stelaxis.provider-colab` | 云端算力 | `compute-provider` | Colab 账号、会话独占锁、预算核算与计费保护 |

## 快速上手

1. **数据集**：导入图片、视频或配对素材，检查缺失标注与重复文件。单次训练也可在训练页直填本机目录；排队任务需先登记为相册。
2. **训练 → 训练参数**：选择内置或导入的模型包，填写模型目录或组件路径，点击 **检查文件** 核对权重版本与来源关系。文件变更后需重新核对。
3. **显卡选择与启动**：核对账号、设备与会话占用，在 **启动** 页查看硬性错误、风险项与费用估算（估算不构成实测账单或计费上限）。
4. **监控与交付**：通过 **查看监控** 查看曲线、显存、梯度、样图与日志；暂停保留状态，恢复前核对断点，完成后核对各目标落盘与校验结果。

## 内置模型家族

| 模型家族 | 可声明基础版本 |
| :--- | :--- |
| Krea 2 | `RAW` |
| MOSS Image | `Base`、`SFT`、`FP16 Healed` |
| Anima | `Base`、`Aesthetic`、`Preview` |

各家族支持登记原版、同架构特调或同架构合并，版本声明与文件检查均需通过。仅凭文件名、独立 LoRA、残缺分片或缺少配套组件的文件无法启动训练，布局说明见 [模型识别与调试](./docs/MODEL_PROFILE_DEBUGGING.md)。

## 离线与联网边界

- **可离线使用**：浏览本机数据集、编辑标注与训练参数、离线检查文件（需 Python `3.10+`）、查看本机历史与日志。
- **需联网并可能产生费用**：采集素材、拉取远端模型、连接 Colab、启动云端训练或 ComfyUI、上传或同步产物。
- **模块独立启停**：**数据集 / 打标 / 采集** 可分开启停；**训练 / 训练引擎 / 任务队列** 共用同一份经核对的配置；**云端算力 / 模型与存储 / ComfyUI** 管理会话、传输与工作流连接。无云盘模式下先核对本机落盘，再处理远端副本。

## 数据目录与回退

- 本分支桌面端数据位于 `%LOCALAPPDATA%\app.stelaxis.desktop.candidate31\data`，运行日志位于相邻 `logs` 目录。
- 候选版首次启动使用空白配置。它不会自动导入旧数据库、账号、历史或预设。
- 升级或回退前先退出程序，完整备份数据目录并另存外部相册、脚本与权重。回退时恢复与原版本匹配的备份，并保留新数据备查。

## 从源码运行

需要 Node.js `24+`、仓库锁定的 `pnpm@11.25.0` 及已填充的依赖缓存（完整桌面端构建工具链说明见 [ARCHITECTURE.md](./ARCHITECTURE.md)）：

```powershell
pnpm install --offline --frozen-lockfile
pnpm build
pnpm dev
```

提交代码前运行全量门禁：

```powershell
pnpm verify
pnpm audit:copy
```

## 许可、安全与说明

- 第三方插件、钩子、自定义脚本与外部模型包可执行代码，导入前需核对来源与变更。
- 提交 Issue 时需移除密钥、个人路径、账号标识与私人素材。
- 项目代码采用 [MIT License](./LICENSE)。两张侧栏贴纸仅限非商业使用，字体另有许可，详见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
- 计费、合规与数据责任详见 [免责声明](./DISCLAIMER.md)。

<p align="center">
  <a href="./CONTRIBUTING.md">贡献指南</a> ·
  <a href="./docs/stelaxis-3x/README.md">3.x 规格文档</a> ·
  <a href="./docs/roadmap/README.md">历史路线图</a>
</p>
