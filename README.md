<div align="center">

# Stelaxis

**轻量、原生、动态插件化的云端 AI 算力、LoRA 训练与 ComfyUI 隧道桌面客户端**

*A lightweight, plugin-driven desktop workspace for cloud GPU compute, LoRA training, and ComfyUI tunneling.*

[![Release](https://img.shields.io/github/v/release/clairwynn/nova-studio?label=release&color=0071e3)](https://github.com/clairwynn/nova-studio/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078d4.svg)](https://github.com/clairwynn/nova-studio/releases/latest)
[![Tauri 2](https://img.shields.io/badge/Tauri-2-24c8db.svg)](https://v2.tauri.app/)

**简体中文** · [English](./README_EN.md) · [已发布版本](https://github.com/clairwynn/nova-studio/releases/latest) · [插件开发指南](./docs/PLUGIN_DEVELOPMENT.md) · [贡献指南](./CONTRIBUTING.md)

</div>

---

## 简介

**3.0.0 离线发布候选。** 本候选面向 Windows 10/11 x64，交付未签名的 NSIS 安装包和可独立核验的运行时。正式发布、安装验收与真实云端验收另行进行。[版本记录](./CHANGELOG.md)

**Stelaxis** 是一款面向个人创作者与 AI 开发者的桌面工作台。它采用 **Tauri 2（极薄 Rust 原生壳）+ Node.js TypeScript 插件微内核 + React 极简界面** 架构，将云端 GPU 管理、数据集准备、LoRA 训练监控、ComfyUI 远程跑图与模型资产管理收拢到一个清爽的客户端中。

- **上手即用**：提供 Windows 安装包，无需折腾复杂的本地训练环境
- **清晰克制**：浅色极简优先（支持一键深色模式），核心状态一目了然，高阶参数按需展开
- **灵活扩展**：核心与业务完全解耦，所有主要功能均以热插拔插件形式运行，支持第三方开发者独立开发、打包与分发

---

## 核心功能

| 模块 | 说明 |
| --- | --- |
| **原生桌面体验** | 磨砂侧栏、一体化标题栏、系统托盘后台运行、原生文件选择器与 `Ctrl+K` 全局命令面板 |
| **极简 3 步炼丹** | 数据与模型 → 参数（支持实时显存/耗时估算）→ 算力与启动，配合全屏监控台、实时 Loss 曲线与采样图预览 |
| **免费预检、底模装配与 1 步冒烟（P14）** | `POST /preflight` 与抢卡前免费预检（Token 401/403、数据集健康度、显存与本地磁盘，阻断时 0 CU 浪费）；开卡后实卡显存/磁盘核验、`stelaxis.storage-cloud` 并发直下或秒级缓存复用并自动注入双引擎底模路径（缺存储插件平滑跳过）；可选 1 步云端冒烟探测（0033–0034 物理隔离 `.stelaxis_smoke_<probeId>`、默认引擎 PyTorch 前向/反向/优化器三相钩子与活体回调实证 `executedSteps === 1`、续训首步前确认真实步数再动态 `S + 1` 并硬拦截第 2 步 `SMOKE_EXTRA_STEPS`、真实 CUDA `max_memory` 峰值显存与 `__STELAXIS_SMOKE_RESULT__` 强校验、自定义脚本受控 1 步/不支持显式阻断 `SMOKE_UNSUPPORTED` + `disable_smoke`/关闭直走训练三态，且任意失败/取消严保正式产物、主密钥与 G4/复用卡零释放） |
| **安全可靠的训练保护** | 优雅早停保存权重、产物完整性校验、按任务隔离输出目录、断点续训与防误停卡保护 |
| **云端 ComfyUI 隧道** | 一键部署环境预设、本地端口安全转发、工作流与 LoRA 热同步，只读参考本地模型而不修改本机配置 |
| **云端模型与缓存管理** | 支持 HuggingFace / 镜像、ModelScope、Civitai 与直链下载，可选持久化缓存复用与多目标原子归档 |
| **自动化与对比实验** | 支持任务排队、多参数网格实验（最多 12 组）、掉卡自动接力与脱敏通知 |
| **动态热插拔插件** | 支持本地文件夹与 `.zip` 安装、启停、热重载与崩溃隔离，无需重启主程序 |

---

## 内置官方插件

| 插件 | ID | 作用 |
| --- | --- | --- |
| 云端算力池 | `stelaxis.provider-colab` | 多账号 Google Colab 会话管理、智能路由与代理桥接 |
| 数据集工作台 | `stelaxis.dataset-studio` | 图片宽高与健康体检、安全标注编辑、去重与撤销 |
| 通用无头 LoRA 引擎 | `stelaxis.engine-headless-lora` | 内置多套声明式模型画像、显存估算与配置编译 |
| 自定义脚本引擎 | `stelaxis.engine-custom-script` | 通过标准 JSONL 遥测协议接入任意自定义训练脚本 |
| 云端炼丹工坊 | `stelaxis.trainer-studio` | 3 步训练向导、免费预检与 1 步冒烟、监控台、采样预览与历史续训 |
| ComfyUI 云显卡 | `stelaxis.workload-comfyui` | 独立远程 ComfyUI 工作流与 LoRA 热同步 |
| 模型与云端存储 | `stelaxis.storage-cloud` | 多源模型直下、缓存复用与产物多目标归档 |
| 工作流自动化 | `stelaxis.workflow-automation` | 队列调度、网格实验、异常熔断与通知 |

---

## 快速使用

### 桌面发行版与 3.0.0 候选

[GitHub Releases](https://github.com/clairwynn/nova-studio/releases/latest) 提供已发布的版本。3.0.0 候选由本地构建产生，可用交付中的 SHA-256 核对文件。

- Windows 10/11 x64，需预装 Microsoft Edge WebView2 Runtime。候选安装包不会下载 WebView2。
- 候选已携带 Node.js 24.21.0 Windows x64 及其许可证，桌面版使用随包运行时。无需安装全局 Node、Python 或编辑器即可启动本地界面。
- 连接 Google Colab 云 GPU 另需 WSL2（`Ubuntu-24.04`）、`google-colab-cli >= 0.8.1` 和用户授权的账号。

### 方式二：从源码启动（开发者）

使用交付中的 3.0.0 源码快照或匹配提交。阶段分支同步后，可检出 `stelaxis-p20-0042` 取得同一候选。

```powershell
# 1. 克隆仓库并安装依赖
git clone --branch stelaxis-p20-0042 https://github.com/clairwynn/nova-studio.git
cd nova-studio
pnpm install

# 2. 构建核心包、全部官方插件与前后端
pnpm build

# 3a. 纯 Web 开发模式（无需 Rust，访问 http://localhost:5173）
pnpm dev

# 3b. Tauri 2 开发模式，两种启动方式择一
# 先将已核验的 x64 WebView2Loader.dll 放入 apps/desktop/src-tauri/resources/loader/
# 将 STELAXIS_NODE_RUNTIME_DIR 指向含 node.exe 和 LICENSE 的 Node 24.21.0 Windows x64 目录
pnpm stage:desktop -- --node-dir $env:STELAXIS_NODE_RUNTIME_DIR
# 桌面壳启动自己的微内核。先退出纯 Web 开发进程，释放 8675 端口
pnpm dev:desktop

# 4. 运行类型检查、单元测试与构建验证
pnpm verify
```

Windows 离线构建还需备好与锁文件一致的 Cargo 缓存、NSIS 工具和对应目标的 WebView2 Loader。运行 `pnpm verify` 和 `node scripts/bench-runtime.mjs` 核验候选再封包。锁定离线构建命令、WebView2Loader.dll 的位置和验收边界见[系统架构说明](./ARCHITECTURE.md#5-桌面运行时与发布验证)。

---

## 隐私与安全声明

- 本项目**不会**收集、上传或遥测你的任何账号、数据集、训练日志或模型文件。
- 所有敏感凭据（如 API Token、代理配置、会话信息）均仅保存在你本机数据库与受保护的凭据存储中，界面与诊断日志会自动脱敏。
- 本项目绝不修改你本机的 `Comfy Desktop\installations.json` 或其他第三方软件配置。
- 请勿在 Issue、PR 或第三方插件包中附带真实密钥、Cookie、个人路径或私有数据集。

---

## 文档与社区协作

从干净的 Stelaxis 源码根目录开始，先用已准备的 pnpm 缓存运行 `pnpm install --offline --frozen-lockfile`，再执行 `pnpm build:packages`，为 `plugin:verify` 和 `plugin:pack` 生成 Core、SDK 与 UI 产物。运行 `pnpm create-plugin --id ext.my-tool --category utility` 生成外部插件。使用 `plugin:verify --official all` 前，还需在 Stelaxis 根目录运行 `pnpm build:plugins`，构建八个官方插件。[脚手架与 SDK v2 契约](./docs/PLUGIN_DEVELOPMENT.md#5-从脚手架到热安装)

- [插件开发指南](./docs/PLUGIN_DEVELOPMENT.md) — 清单规范、SDK 接口、前端共享组件、独立打包与热安装教程，以及 Phase 14（0033–0034）免费预检、底模自动装配与 1 步云端冒烟实步数核验契约
- [系统架构说明](./ARCHITECTURE.md) — 微内核、桌面壳、数据表与事件总线设计
- [二十阶段路线图](./docs/roadmap/README.md) — 20 阶段远景开发路线图与全插件工程规格书（8 卷体系）
- [Stelaxis 3.x 工程交接文档](./docs/stelaxis-3x/README.md) — 3.0 基线之上的下一阶段整体重构方案（9 份工程规格）与矢量图标 SVG 母版原稿（[`docs/stelaxis-3x/assets/`](./docs/stelaxis-3x/assets/)：`stelaxis_icon_master.svg` 1024×1024 透明底主稿、`stelaxis_icon_small.svg` 16/24/32px 光学修正版、`stelaxis_icon_tray.svg` 单色镂空托盘版；当前 3.0.0 候选仍保持「Stelaxis」命名与现有图标，不提前改名或换图标）
- [AI 编程助手规范](./AGENTS.md) — 协作红线、插件边界、安全守卫与提交前 `pnpm verify` 门禁
- [贡献与协作指南](./CONTRIBUTING.md) — Fork / PR 流程、插件协作规范与安全检查

欢迎提交 Issue 反馈问题、分享自制插件或发起 Pull Request 共同完善生态！

---

## 开源许可与免责声明

- 本项目基于 [MIT License](./LICENSE) 开源（Copyright (c) 2026 clairwynn）。
- 软件**按“现状”提供，不作任何担保**。使用云端算力可能产生费用且无硬封顶，请自行遵守各第三方平台（Google Colab、HuggingFace、ModelScope、Civitai 等）的服务条款并确保模型、数据集与生成内容合法合规；第三方插件运行于本机进程内（非沙箱），请仅安装受信任来源的插件；本项目与上述第三方平台均无官方隶属关系。
- 完整条款请阅读 **[免责声明（DISCLAIMER.md）](./DISCLAIMER.md)**。
