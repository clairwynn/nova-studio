# 系统架构说明（ARCHITECTURE）

## 1. 总体分层架构

Nova Studio 2.0 采用 **微内核 + 动态热插拔插件 + 极薄原生桌面壳** 三层解耦架构：

```mermaid
flowchart TD
    DESKTOP["apps/desktop (Tauri 2 极薄 Rust 壳, ~150 行)<br/>无边框窗口 · 系统托盘 · 原生对话框 · Node Sidecar 守护"]
    WEB["apps/web (React 19 + Vite + @nova/ui)<br/>Apple 浅色极简 HIG · 单条 SSE · 动态 ESM 插件宿主"]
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
| `packages/core` | `NovaDatabase` (`node:sqlite` WAL)、`EventBus`、`CapabilityRegistry`、`RunOrchestrator`、`PluginManager` | 不直接依赖任何具体插件 |
| `apps/server` | Fastify 单端口本地网关（默认 `127.0.0.1:8675`）、SSE 推流、插件路由转发、静态前端托管 | 极薄适配层 |
| `apps/web` | 桌面主壳、`Ctrl+K` Spotlight、插件管理中心、系统设置、动态 ESM 宿主 | 绝不硬编码特定插件业务 |
| `apps/desktop` | 约 150 行封板 Tauri 2 Rust 原生壳 | 只做原生窗口、托盘、对话框、通知与 Sidecar 拉起 |
| `plugins/*` | 6 个官方一等插件（均按第三方插件同等规范动态加载） | 禁止插件间互相 `import` 源码，一律经 `CapabilityRegistry` 通信 |

## 3. 官方 6 大一等插件映射

1. `nova.provider-colab`（`plugins/provider-colab`）：Colab Playground IPC（2s 合并缓存）+ WSL2 纯 ASCII Base64 / stdin 传输 + 12 MiB 分片传收与 SHA-256 + `setsid -w` Drive 挂载 + 3 项原子热补丁。
2. `nova.dataset-studio`（`plugins/dataset-studio`）：NTFS Junction 零拷贝联接与安全解绑、纯 Node GB18030 `.zip` 安全解压（防 Zip-Slip / Windows 保留名 / zip-bomb）、图文标注工作台。
3. `nova.engine-headless-lora`（`plugins/engine-headless-lora`）：云端无头 LoRA 训练器适配器，内置 Anima / MOSS-Image / FLUX 配方，支持 Git Commit 锁版、一键检查上游更新与外部 JSON 配方热导入。
4. `nova.engine-custom-script`（`plugins/engine-custom-script`）：零代码万能脚本训练器引擎，通过安装脚本、启动命令模板与正则即可接入任意新训练器。
5. `nova.trainer-studio`（`plugins/trainer-studio`）：通用炼丹编排插件，独立 `/content/runs/<runId>` 隔离、CU/时长预估、断点续训、服务重启自动重附着、零丢数据自动停卡守卫。
6. `nova.workload-comfyui`（`plugins/workload-comfyui`）：轻量 ComfyUI 云显卡隧道（外部浏览器或拉起本机 Comfy Desktop、不改 `installations.json`、工作流与按子目录防覆盖 LoRA 同步、重启验活续期）。

## 4. 数据持久化与实时通信

- **本地 SQLite（`data/nova.db`）**：6 张表（`settings`、`plugins`、`datasets`、`recipes`、`runs`、`run_events`），开启 WAL 模式；密钥字段写入 `is_secret=1`，所有设置查询接口自动返回 `__REDACTED__`。
- **统一 SSE 事件总线（`GET /api/core/events`）**：前端全站共享 1 条长连接接收 `plugin.changed`、`run.updated`、`run.log`、`compute.changed`、`dataset.changed`、`settings.changed`、`notification` 事件，彻底消除轮询风暴。
