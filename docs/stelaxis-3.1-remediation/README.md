# Stelaxis 3.1 缺陷审查与整改交接文档

本套文档基于 `clairwynn/stelaxis` 当前 `main`（`7299b7c`，`3.0.0`）的 **9 份只读深度审查**（4 域初审 + `provider-colab` / `training-engine` / `trainer-studio` / 抢卡策略 / 云端选模五份专题深审，含 WSL `google-colab-cli 0.8.2.dev8` 实机只读核查）及 **创作者日常 30 行训练参数表对照** 编写，供各模块开发者直接认领实施。

> 本目录仅记录现状缺陷与整改规范，不改动 `docs/stelaxis-3x/` 既有 3.0 设计基线。

## 1. 文档导航（共 13 份）

| 文件 | 内容 | 主要负责模块 |
| :--- | :--- | :--- |
| [01-NOTIFICATIONS-SHELL-AND-DESIGN.md](./01-NOTIFICATIONS-SHELL-AND-DESIGN.md) | 右上角浮动 Portal 通知层、壳层与图标、首包 `< 150 KB gz`、`TerminalLog` 虚拟化 | `apps/web`、`packages/ui` |
| [02-STARTUP-CORE-AND-SERVER-HARDENING.md](./02-STARTUP-CORE-AND-SERVER-HARDENING.md) | 原生开屏并行、探活超时、动态端口、日志脱敏、微内核异步化、SQLite 索引、SSE 批处理 | `apps/desktop`、`apps/server`、`packages/core` |
| [03-TRAINING-ENGINE-KERNEL-AND-MATH.md](./03-TRAINING-ENGINE-KERNEL-AND-MATH.md) | 12 域配置 vs 运行时消费对照、单样本缓存与卸载、真量化、损失/优化器数学修复、LoCon、Kohya 导出 | `plugins/training-engine/runtime` |
| [04-TRAINING-ENGINE-SCRIPTS-HOOKS-AND-PACKS.md](./04-TRAINING-ENGINE-SCRIPTS-HOOKS-AND-PACKS.md) | 开放模型包与组件明细、纯云端来源、`artifactScanner` 与环境变量、异步钩子与授权、模型包原地升级 | `plugins/training-engine/src` |
| [05-TRAINER-STUDIO-WORKBENCH-AND-MONITOR.md](./05-TRAINER-STUDIO-WORKBENCH-AND-MONITOR.md) | 4 步配置、监控台、历史页、`paused` 状态保护、停用降级与死代码清理 | `plugins/trainer-studio` |
| [06-DATASET-TRIO-PERF-AND-BUGFIXES.md](./06-DATASET-TRIO-PERF-AND-BUGFIXES.md) | `image/video/pair` 统一体检去重、增量索引、缩略图缓存、WD14 常驻 Worker、三插件安全与 Bug | `plugins/dataset-*` |
| [07-COMFYUI-STORAGE-QUEUE-AND-COLAB.md](./07-COMFYUI-STORAGE-QUEUE-AND-COLAB.md) | 1s/5s 风暴消除、ComfyUI/存储/队列 Bug、`provider-colab` 与 `NOVA-PATCH` 误报根因及重构 | `workload-comfyui`、`storage-cloud`、`workflow-automation`、`provider-colab` |
| [08-CREATOR-PARAM-WORKFLOW-AND-OPTIMIZERS.md](./08-CREATOR-PARAM-WORKFLOW-AND-OPTIMIZERS.md) | 创作者 30 行训练参数逐行对照、「核心」首屏页签、全量优化器目录（含 `automagic3`）与动态表单、粘贴导入 | `trainer-studio`、`training-engine` |
| [09-GPU-GRABBING-AND-ACCOUNT-STRATEGY.md](./09-GPU-GRABBING-AND-ACCOUNT-STRATEGY.md) | 抢卡、复用保护、WSL2 进程组强杀、`pendingAllocations` 生命周期、错误分类、轮换打分与备选档位 | `provider-colab`、`workflow-automation`、`trainer-studio`、`workload-comfyui` |
| [10-CLOUD-MODEL-SELECTION-AND-TRANSFERS.md](./10-CLOUD-MODEL-SELECTION-AND-TRANSFERS.md) | 公开仓镜像误杀、pre-GPU 鉴权探测、完整文件 URL 解析、防 HTML 伪缓存、`.part` 续传、HTTP Range 头文件校验、三源模型选择器 | `storage-cloud`、`trainer-studio`、`workload-comfyui`、`training-engine` |
| [11-AUDIT-RULES-TESTS-AND-ROLLOUT.md](./11-AUDIT-RULES-TESTS-AND-ROLLOUT.md) | `audit-ui-copy.mjs` 强化规则、4 批排期、回归用例与性能基准 | 全体 / CI |
| [12-COMPLETE-DEFECT-LEDGER.md](./12-COMPLETE-DEFECT-LEDGER.md) | 全仓缺陷总台账（ID / 严重度 / 文件:行号 / 根因 / 归属批次） | 全体 |

## 2. 整改路线图（4 批）

```mermaid
flowchart LR
    B1["Batch 1 · P0 止血"] --> B2["Batch 2 · 训练与数据集核心"]
    B2 --> B3["Batch 3 · 算力/存储/队列/微内核"]
    B3 --> B4["Batch 4 · 死代码清理与总验收"]
```

- **Batch 1（P0 止血）**：右上角浮动 Portal 通知层与弹窗内联错误；`NOVA-PATCH` 误报迁移；1s ComfyUI WS 与 5s 队列 API 风暴；`GET /sources` 与 `GET /cache` 同步哈希冻结；ComfyUI 复用绕过 `protectReusedSession` 与 Trainer v3 分配后漏放；WSL2 `colab new` 强杀与 `pendingAllocations` 入口；`TopbarWidget` `$` 符号与 `300ms` 探活误判；`pair`/`video` 体检崩溃；`artifactScanner` 正则 `training` 误杀。
- **Batch 2（训练与数据集核心）**：开放模型包与纯云端启动；「核心」首屏页签、三源模型选择器、全量优化器目录（含 `automagic3`）与动态表单；`loraPrecision`、`numWorkers`、拆分 `cacheTextEmbeddingsToDisk`；单样本 `TensorCache` + VAE/TE 卸载与流匹配/优化器数学修复；数据集增量索引、`ETag` 缩略图、WD14 常驻 Worker、`worker_threads` WebP。
- **Batch 3（算力 / 存储 / 队列 / 微内核加固）**：原生轻量开屏与动态端口、`kernel_log.rs` 与诊断包脱敏日志；SQLite 索引与批量 `appendLog`、微内核异步化与流式上传；SSE 批处理与指数退避；抢卡轮换打分、`(accountId, tier)` 持久化冷却与显式降级备选档位；云端文件树浏览器与 HTTP Range `safetensors` 头校验；`provider-colab` 独占锁与 Zod；`pipelineSchema`/`heldCu()`/`push-comfy`。
- **Batch 4（清理、视觉与总验收）**：移除 `trainer-studio/src/ui/*`、`diagnosticFixRoute.ts`、ComfyUI 旧版单机面板、`datasetRoutes.ts` 旧图片路由；剥离/懒加载 `SidebarVisitor` `174 KB` 彩蛋资源将首包压至 `< 150 KB gz`；扩充 `audit-ui-copy.mjs`；全量回归与基准验收。

## 3. 已锁定的 14 项口径

1. **交付边界**：本阶段仅编写文档并提交至 `clairwynn/stelaxis`，零业务源码修改。
2. **通知层**：右上角浮动 Portal（`z-index` 高于所有弹窗与抽屉，零整屏重排）；`info/success` `3s`、`warning` `6s`（悬停/聚焦暂停）、`error` 常驻至手动关闭；弹窗动作失败同步显示弹窗内联错误；窗口聚焦时抑制系统原生通知；顶部仅保留 SSE 断线细条。
3. **侧栏与视觉**：保持「算力与任务」合并入口；`插件/设置` 钉在侧栏底部；替换 `训练` `Flame` 图标；清理废弃代码与旧路由；首包 `< 150 KB gz`。
4. **开放模型包与纯云端**：解除对 3 个内置家族与 `image` 模态的写死，支持任意 `image / video / edit` 模型包；允许仅凭已声明 HF 仓库或存储收藏项启动。
5. **冷启动、端口与日志**：启动即显原生轻量开屏窗口并与后端并行；`300ms` 探活超时改为重试；`8675` 被占自动回退空闲本地端口；`kernel.log` 与诊断包保留脱敏真实错误摘要与最近 500 行日志。
6. **数据集三插件**：统一 `image / video / pair` 体检与去重；增量索引（`O(1)`，LRU `64`）；受管缩略图与视频首帧缓存；WD14 常驻 Worker（DirectML/CUDA 优先回退 CPU）；采集字典改可更新本地索引库；`dryRun: true` 豁免训练引用锁。
7. **`provider-colab` 与 `Colab CLI`**：兼容旧 `NOVA-PATCH` / `.nova-orig` 并迁移为 `STELAXIS-PATCH`；语义/AST 检测；修复 `WS_NEW`；拆分只读 `--status` 与 `--rollback`；锁版本并告警 `jupyter-kernel-client` 错配；补齐 `pendingAllocations` UI 与 `GuardDefaultsTab` 硬校验。
8. **`training-engine` 内核**：单样本预计算缓存 + VAE/TE 卸载；可选 `bitsandbytes`/`torchao` 真量化并保留回退；修复流匹配损失与优化器数学缺陷、`anima`/`moss`/`q_norm`、`Conv2d` LoCon、`text_encoder` 梯度检查点、持久化 Inductor 缓存、Kohya 导出与空转项清零。
9. **脚本、钩子与模型包管理**：修 `artifactScanner` 与实时 `on_save`/`on_step`、补 `STELAXIS_MODELS_DIR` 与 graceful_stop 标记、保留 `configFile.filename`、钩子异步与 stderr 尾行、持久化授权与试跑 API、模型包原地升级与损坏包列表。
10. **`trainer-studio` 红线**：第 2 步无搜索框、无黄色警告横幅、无自动修复、无 Diff 弹窗、无嵌套左侧栏、单顶部双栏 `预设` 菜单；修复 `paused` 丢失、`ModelBinding`、空白屏与各类死锁；全面完善 Step 1–4、监控台与历史页。
11. **三源模型选择器与组件精度**：同时列出 `storage-cloud` 已登记模型源、内置仓库清单与本机扫描文件；各角色明确预期文件名、架构要求、精度徽章（`bf16`/`fp16`/`fp8`/`fp32`）与体积；读取 `safetensors` 头文件识别实际精度。
12. **「核心」首屏页签与优化器自由度**：第 2 步前新增「核心」页签（一屏覆盖 30 行日常参数）与吸顶 `VramBudgetBar`；保留后 6 页签；补齐 `loraPrecision`/`numWorkers`/`cacheTextEmbeddingsToDisk`/全局分辨率；显式 `EMA`/`Min-SNR` 开关；全量优化器目录（含 `automagic3`）+ 动态参数表单 + 科学计数法换算 + 纯文本参数表粘贴导入。
13. **抢卡策略**：按「并发余量 + 余额够预估与底线 + 活跃最少 + 余额高」轮换；`(accountId, tier)` 持久化冷却与指数退避抖动；仅支持显式勾选的有序降级备选档位（`>= minVramMib`，绝不静默升档或切入 G4）；不自动复用未指定空闲会话；队列 `503`/`412` 归为可重试排队。
14. **云端选模与免下载校验**：HF/ModelScope/Civitai 搜索与文件树浏览器；HTTP Range 免下载 `safetensors` 头与分片检查；修公开仓误带 `HF_TOKEN` 与完整文件 URL 解析；新增第 4 种位置徽章「会话临时盘」；`main` 缓存按 commit SHA/强 ETag 判定与强制刷新；ComfyUI/Trainer 均在开卡前鉴权与测体积。

## 4. 工程硬约束（继承 `AGENTS.md`）

- 严格插件边界：`plugins/*` 仅依赖 `@stelaxis/plugin-sdk` 与 `@stelaxis/ui`，禁止跨插件导入内部源码或 `@stelaxis/core`。
- 单个业务源码文件 `< 300` 行；零 `any`，外部输入与写路由全部经 Zod 校验。
- 单条 SSE（`/api/core/events`），前端禁止 `setInterval` 轮询 `/api/*`。
- `apps/desktop/src-tauri/src/` 维持极薄壳（禁业务逻辑）；绝不修改 `Comfy Desktop\installations.json`。
- Windows PowerShell 5.1 严禁 `&&`/`||`；WSL2 传输统一走 `runWslScript`（纯 ASCII Base64 / stdin）。
- 不可破坏 `shouldAutoStopAfterFinish()` 停卡门禁与 `ignoreCancel: true` 停训/暂停信号。
