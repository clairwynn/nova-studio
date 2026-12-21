# 星枢 · Nova Studio 2.0

**原生轻盈、动态热插拔插件化的云端 AI 算力、LoRA 炼丹与 ComfyUI 隧道桌面客户端。**

采用 **Tauri 2（极薄 Rust 原生桌面壳）+ Node 24 纯 TypeScript 插件微内核 + React 19 Apple 浅色极简设计语言（macOS HIG）** 全新从零构建，零第三方遗留包袱，天然适配 AI 辅助开发与多人团队长期演进。

---

## 核心特性

- **原生苹果极简桌面体验**：Apple 浅色极简优先（磨砂浅灰侧栏 + 纯白高留白画布 + 一键深暗黑切换）、无边框一体化标题栏、系统托盘最小化后台守护、原生文件/目录对话框、右侧 Inspector 渐进披露抽屉与 `Ctrl+K` Spotlight 全局命令面板。
- **完整运行时动态热插拔插件体系**：支持目录扫描、本地文件夹与 `.zip` 压缩包热安装、运行时启用/停用/热重载/卸载、`Disposable` 全自动资源回收与前后端崩溃隔离；`@nova/plugin-sdk` 已提供向后兼容的 SDK v1/v2（Phase 01）契约与全站联动事件类型。
- **可替换、可独立更新的训练器三层架构**：编排层 ↔ `TrainingEngine` 插件 ↔ JSON 配方清单完全解耦。内置 **通用无头 LoRA 引擎**（Anima / MOSS-Image / FLUX 预设 + Git 版本锁/上游检查 + 外部 JSON 配方热导入）与 **万能自定义脚本引擎**（零代码接入任意新框架）。
- **生产级云端可靠性**：Node 24 原生 `node:sqlite` 持久化运行态（客户端重启自动重附着云端 `train.pid` 与 15m 续期看门狗）、12 MiB 分片传收 + SHA-256 校验、WSL 3 项原子热补丁、零丢数据自动停卡守卫、单一 SSE 事件总线（0 轮询风暴）。
- **轻量 ComfyUI 云显卡隧道**：极速部署、端口转发打开外部浏览器或一键拉起本机 Comfy Desktop（绝不修改 `installations.json`）、同步工作流与按任务子目录防重名 LoRA。

---

## 环境要求（Windows）

- **Node.js `>= 24.0.0`**（原生内置 `node:sqlite`，零 C++ / `node-gyp` 编译依赖）
- **`pnpm >= 10.0.0`**
- **WSL2 (`Ubuntu-24.04`)** + `google-colab-cli >= 0.8.1`（内置一键环境引导与原生多账号管理，**已完全独立，无需任何外部客户端**）
- *（仅运行或打包桌面壳时需要）* **Rust (`cargo` / `rustc`)**；纯前端与插件开发无需 Rust

---

## 3 分钟快速启动（PowerShell 5.1）

```powershell
# 1. 克隆并安装依赖
git clone https://github.com/clairwynn/nova-studio.git
cd nova-studio
pnpm install

# 2. 构建核心包、全部官方插件与前后端
pnpm build

# 3a. 纯 Web 开发调试模式（无需 Rust，打开 http://localhost:5173）
pnpm dev

# 3b. 原生 Tauri 2 桌面客户端开发模式（先开终端运行 pnpm dev:server，再运行）
pnpm dev:desktop

# 4. 一键打包 Windows 原生客户端与 NSIS 安装包
pnpm build:desktop

# 5. 运行全量类型检查、单元测试与构建门禁
pnpm verify
```

---

## 工程文档索引

- [`docs/roadmap/README.md`](./docs/roadmap/README.md) — **20 阶段远景开发路线图与全插件工程规格书（8 卷体系，覆盖 SDK v2、6 插件独立重构与集合化、2 新插件、双主线全链路闭环与 3.0 交付）**
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — 系统微内核、Tauri 2 桌面壳、SQLite 6 表与 SSE 事件流架构详解
- [`docs/PLUGIN_DEVELOPMENT.md`](./docs/PLUGIN_DEVELOPMENT.md) — 星枢 Nova Studio 2.0 权威插件开发规范、SDK v1/v2（Phase 01）契约、向后兼容、独立打包与零/多插件降级指南
- [`AGENTS.md`](./AGENTS.md) — AI 编程助手协作红线与工程纪律
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — 团队协作、测试门禁与密钥零泄露规范
