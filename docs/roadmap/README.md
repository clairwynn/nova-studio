# 星枢 Nova Studio 2.0 → 3.0 二十阶段远景开发路线图

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本文档体系是 **星枢 Nova Studio** 面向中长期演进的权威工程规格书，覆盖从底座契约升级、现有 6 个插件独立深度重构与集合化优化、2 个核心新插件独立开发、炼丹与 ComfyUI 两条独立主线全链路打通，到 Apple 级细节打磨与生产级交付的完整 **20 个递进阶段**。

所有文档均按**纯工程技术规范**编写（精确目录边界、TypeScript/Zod 契约、状态机、API/SSE 载荷、UI 极简红线与硬验收门禁），便于人类开发者与 AI 编程助手直接按阶段阅读并实施。

---

## 1. 文档卷目索引

| 卷目 | 文件 | 涵盖内容 | 适用时机 |
| :---: | :--- | :--- | :--- |
| **总纲** | [`README.md`](./README.md) | 20 阶段全景依赖、双主线拓扑、8 插件版图、全局红线 | 进入任意阶段前必读 |
| **卷 1** | [`01-CONTRACTS-AND-UX-SPEC.md`](./01-CONTRACTS-AND-UX-SPEC.md) | SDK v2 全部接口契约、跨插件联动总线、插件集合化治理、Apple 去冗余文案红线 | 涉及跨插件接口或 UI 改动必读 |
| **卷 2** | [`02-PHASES-01-TO-03-FOUNDATION.md`](./02-PHASES-01-TO-03-FOUNDATION.md) | **Phase 01–03**：SDK v2、微内核集合化治理、Apple 设计系统 v2 与宿主文案大清洗 | 战役 I（底座升级） |
| **卷 3** | [`03-PHASES-04-TO-07-CORE-PLUGINS.md`](./03-PHASES-04-TO-07-CORE-PLUGINS.md) | **Phase 04–07**：`provider-colab`、`dataset-studio`、`engine-headless-lora`、`engine-custom-script` 独立深度重构 | 战役 II-上（基础插件重构） |
| **卷 4** | [`04-PHASES-08-TO-10-TWO-TRACKS.md`](./04-PHASES-08-TO-10-TWO-TRACKS.md) | **Phase 08–10**：`trainer-studio` 极简 3 步向导与专注监控台、`workload-comfyui` 独立云端主线 | 战役 II-下（双主线重构） |
| **卷 5** | [`05-PHASES-11-TO-13-NEW-PLUGINS.md`](./05-PHASES-11-TO-13-NEW-PLUGINS.md) | **Phase 11–13**：新插件 `nova.storage-cloud`（上下两期）与 `nova.workflow-automation` | 战役 III（新插件开发） |
| **卷 6** | [`06-PHASES-14-TO-17-E2E-TRAINING-AND-LINKAGE.md`](./06-PHASES-14-TO-17-E2E-TRAINING-AND-LINKAGE.md) | **Phase 14–17**：云端下载与预检冒烟、容错续训与零丢数据收尾、通用 `ModelProfile` 调试体系、8 插件全站联动与降级矩阵 | 战役 IV（全链路与模型调试） |
| **卷 7** | [`07-PHASES-18-TO-20-POLISH-AND-RELEASE.md`](./07-PHASES-18-TO-20-POLISH-AND-RELEASE.md) | **Phase 18–20**：全站细节打磨与文案终审、插件集合化打包与 SDK v2 生态、生产压测与 3.0 交付基线 | 战役 V（打磨与发布） |

关联基线规范：[`AGENTS.md`](../../AGENTS.md) · [`ARCHITECTURE.md`](../../ARCHITECTURE.md) · [`docs/PLUGIN_DEVELOPMENT.md`](../PLUGIN_DEVELOPMENT.md)

---

## 2. 双主线架构与 8 插件集合化版图

星枢围绕**两条完全独立、按需联动的产品主线**构建，所有能力以插件形式解耦挂载在微内核之上，并在 UI 层进行集合化收拢，避免功能碎片化：

```mermaid
flowchart LR
    subgraph Shared["公共底座能力层（无感共享）"]
        CP["nova.provider-colab\n无感云端算力池"]
        SC["nova.storage-cloud\n云端存储与多源底模"]
        WA["nova.workflow-automation\n排队续训 / 批量实验 / 通知"]
    end

    subgraph TrackA["主线 A：云端炼丹线"]
        DS["nova.dataset-studio\n面向炼丹的数据集工作台"]
        TS["nova.trainer-studio\n3 步向导 + 专注监控台"]
        EL["nova.engine-headless-lora\n通用可扩展 ModelProfile 引擎"]
        EC["nova.engine-custom-script\n高级自定义调试脚本引擎"]
        DS --> TS
        TS --> EL
        TS --> EC
    end

    subgraph TrackB["主线 B：云端 ComfyUI 独立线"]
        CF["nova.workload-comfyui\n云端一键拉起 + 本地资产协同"]
    end

    CP --> TS
    CP --> CF
    SC --> TS
    SC --> CF
    WA --> TS
    WA --> CP
    TS -. "可选导入最新 LoRA 验丹" .-> CF
```

### 8 插件职责边界与集合化分组

| 集合分组 | 插件 ID | 类型 | 定位与演进目标 |
| :--- | :--- | :--- | :--- |
| **算力池** | `nova.provider-colab` | 现有重构 | 从运维面板升级为「无感算力池」：自动代理桥接、多账号余额路由与接力、静默看门狗、界面极简去噪 |
| **模型与存储** | `nova.storage-cloud` | **全新插件** | 统一管理 HF / ModelScope / Civitai / 直链多源云端直下、镜像加速、Drive/云盘底模缓存复用与训练产物归档分发 |
| **炼丹主线** | `nova.dataset-studio` | 现有重构 | 强化面向炼丹的实操能力：分桶分辨率统计、缺标注/损坏图筛选、批量触发词注入、感知哈希去重、一键开炼 |
| **炼丹主线** | `nova.trainer-studio` | 现有重构 | 极简 3 步向导 + 分层参数面板 + 显存/冲突实时校验 + 全屏专注监控台（Loss 曲线/按需采样/早停/断点续训） |
| **炼丹引擎组** | `nova.engine-headless-lora` | 现有重构 | 集合于炼丹台之下的声明式 `ModelProfile` 运行时：热插任意开源新底模、量化/卸载显存策略、隔离环境与版本回滚 |
| **炼丹引擎组** | `nova.engine-custom-script` | 现有重构 | 面向高级用户的自由框架调试引擎：标准 JSONL 指标/采样/早停协议、模板库与安全环境变量注入 |
| **ComfyUI 主线** | `nova.workload-comfyui` | 现有重构 | 完全独立的云端 ComfyUI 创作主线：一键拉起云端环境、只读复用本机 Comfy Desktop 资产、联动 `storage-cloud` 装配底模与节点 |
| **自动化** | `nova.workflow-automation` | **全新插件** | 排队续训、掉卡自动接力、多配方参数网格批量对比实验、定时任务与桌面/Webhook 通知推送 |

---

## 3. 二十阶段依赖拓扑与全景总表

```mermaid
flowchart TD
    P01["P01 SDK v2 契约"] --> P02["P02 微内核集合化治理"]
    P02 --> P03["P03 Apple UI v2 与宿主去冗余"]
    P03 --> P04["P04 provider-colab 无感算力池"]
    P03 --> P05["P05 dataset-studio 炼丹实操化"]
    P03 --> P06["P06 engine-headless-lora ModelProfile"]
    P03 --> P07["P07 engine-custom-script 标准协议"]
    P04 --> P08["P08 trainer-studio 3步向导"]
    P05 --> P08
    P06 --> P08
    P07 --> P08
    P08 --> P09["P09 trainer-studio 专注监控台"]
    P04 --> P10["P10 workload-comfyui 独立主线"]
    P02 --> P11["P11 storage-cloud 多源云端直下"]
    P11 --> P12["P12 storage-cloud 缓存复用与归档"]
    P02 --> P13["P13 workflow-automation 队列与实验"]
    P09 --> P14["P14 云端下载与训练前预检冒烟"]
    P12 --> P14
    P14 --> P15["P15 容错续训与零丢数据收尾闭环"]
    P13 --> P15
    P06 --> P16["P16 通用多模型调试体系与基准"]
    P15 --> P16
    P10 --> P17["P17 全站 8 插件联动与降级矩阵"]
    P12 --> P17
    P15 --> P17
    P16 --> P17
    P17 --> P18["P18 全站 Apple 细节打磨与文案终审"]
    P18 --> P19["P19 插件打包生态与配置迁移"]
    P19 --> P20["P20 生产级压测与 3.0 发布基线"]
```

| 阶段 | 所属战役 | 核心主题 | 主要涉及模块 | 前置依赖 | 独立验收里程碑 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **P01** | 战役 I | SDK v2 能力契约与事件总线升级 | `packages/plugin-sdk` | 无 | 新增 4 组 Zod/TS 契约且向后兼容 v1 插件 |
| **P02** | 战役 I | 微内核集合化治理与能力发现 | `packages/core`, `apps/server` | P01 | 多槽位 `StorageCloud` / `Workflow` 注册、插件集合分组 API、Settings 版本迁移钩子 |
| **P03** | 战役 I | Apple UI v2 组件库与宿主文案大清洗 | `packages/ui`, `apps/web` | P02 | 5 个新视觉组件上线；总控台/插件页/设置页清除全部冗余副标题 |
| **P04** | 战役 II-上 | `provider-colab` 无感算力池重构 | `plugins/provider-colab` | P03 | 最优账号自动路由、余额接力、代理桥接自愈、运维信息折叠去噪 |
| **P05** | 战役 II-上 | `dataset-studio` 炼丹实操化重构 | `plugins/dataset-studio` | P03 | 分桶统计、缺标注/坏图筛选、批量触发词、去重、一键跳转开炼 |
| **P06** | 战役 II-上 | `engine-headless-lora` 通用 `ModelProfile` | `plugins/engine-headless-lora` | P03 | 声明式 Profile 热加载、显存估算公式、隔离安装与版本回滚 |
| **P07** | 战役 II-上 | `engine-custom-script` 标准调试协议 | `plugins/engine-custom-script` | P03 | JSONL 指标/采样/早停协议、模板库、安全密钥注入 |
| **P08** | 战役 II-下 | `trainer-studio` 极简 3 步向导与参数分层 | `plugins/trainer-studio` | P04–P07 | 6 项核心参数直显 + 高级抽屉 + 显存/冲突实时校验 |
| **P09** | 战役 II-下 | `trainer-studio` 全屏专注监控与干预 | `plugins/trainer-studio` | P08 | 实时 Loss 曲线、按需采样画廊、优雅早停保存、一键续训 |
| **P10** | 战役 II-下 | `workload-comfyui` 独立云端创作主线 | `plugins/workload-comfyui` | P04 | 一键拉起云端 ComfyUI、只读复用本机资产、节点/模型自动装配 |
| **P11** | 战役 III | `storage-cloud`（上）多源云端直下 | `plugins/storage-cloud` | P02 | HF / ModelScope / Civitai / 直链并发直下与 SHA256 校验 |
| **P12** | 战役 III | `storage-cloud`（下）缓存复用与产物归档 | `plugins/storage-cloud` | P11 | Drive/远程卷底模哈希缓存命中复用、多目标产物分发 |
| **P13** | 战役 III | `workflow-automation` 自动化与对比实验 | `plugins/workflow-automation` | P02 | 排队续训、多配方网格对比实验、多账号接力、桌面/Webhook 通知 |
| **P14** | 战役 IV | 云端模型下载与训练前 Dry-Run/冒烟预检 | `trainer-studio`, `storage-cloud`, `engine-*` | P09, P12 | 5 项预检 + 1 步冒烟探测，烧卡前拦截 OOM/Token/配对错误 |
| **P15** | 战役 IV | 容错训练、Checkpoint 增量同步与零丢收尾 | `trainer-studio`, `storage-cloud`, `workflow-automation` | P13, P14 | 异步增量同步、掉卡接力续训、产物全量核验后才触发停卡 |
| **P16** | 战役 IV | 通用多模型调试体系与 OOM 诊断规则库 | `engine-headless-lora`, `trainer-studio` | P06, P15 | 5 套基准参考 Profile、新模型 15 分钟接入规程、OOM/NaN 诊断器 |
| **P17** | 战役 IV | 全站 8 插件联动总线与独立降级矩阵 | 全仓 8 插件 + `apps/server` | P10, P12, P15, P16 | 6 条跨插件链路全通 + 任意插件停用 0 报错矩阵 E2E |
| **P18** | 战役 V | 全站 Apple 细节打磨与冗余文案终审 | `packages/ui`, `apps/web`, 8 插件前端 | P17 | 静态文案长度巡检 0 违规、全局快捷键、全页空态/骨架/错态一致 |
| **P19** | 战役 V | 插件集合化打包、配置迁移与 SDK v2 生态 | `packages/core`, `scripts/`, `docs/` | P18 | 配置 Schema 自动迁移、插件脚手架 CLI、契约合规自检套件 |
| **P20** | 战役 V | 生产级压测、性能基线与 3.0 发布交付 | `apps/desktop`, `apps/server`, 全仓 | P19 | 冷启动 < 1.5s、长训内存/SSE 零泄漏压测、NSIS 签名构建与全量终验 |

---

## 4. 不可逾越的全局工程红线

所有 20 个阶段的每一次提交必须严格满足（继承并叠加 [`AGENTS.md`](../../AGENTS.md)）：

1. **严格插件物理边界**：`plugins/*` 只能依赖 `@nova/plugin-sdk` 与 `@nova/ui`，**严禁**跨插件 `import` 内部源码或侵入 `packages/core`；集合化优化通过 `ctx.registry`、`ctx.events` 与清单元数据实现。
2. **小文件高内聚**：单个业务源码文件控制在 **300 行以内**；重构过程中若现有文件超限必须顺手拆分为职责清晰的子模块。
3. **零 `any` 与强校验**：所有新增外部输入、API 载荷、Profile JSON/YAML、云端 JSONL 遥测均须经 Zod 校验或严格 TypeScript 类型定义。
4. **单一 SSE 总线（0 轮询）**：前端严禁新增 `setInterval` 轮询 `/api/*`；所有进度、下载速率、采样图、自动化队列状态均由服务端经 `/api/core/events` 推送。
5. **Tauri 2 极薄壳原则**：`apps/desktop/src-tauri/src/main.rs` 严禁写入任何业务逻辑。
6. **本机资产与计费安全红线**：
   - 严禁修改本机 `Comfy Desktop\installations.json`（只读解析）；
   - 严禁破坏 `shouldAutoStopAfterFinish()` 零丢数据停卡守卫及停止训练 `kill -TERM` 上的 `ignoreCancel: true`；
   - 严禁将真实 `HF_TOKEN`、Civitai Token、Google OAuth Token、Webhook Secret 或 `data/nova.db` 写入日志、快照或 Git；
   - Windows PowerShell 5.1 脚本严禁使用 `&&` 或 `||`，WSL 传输统一走 Base64/stdin 管道（`runWslScript`）。
7. **每阶段硬门禁**：每个阶段完成后必须通过 `pnpm verify`（`typecheck` 0 错 + `vitest` 全绿 + `build` 0 错）+ 本阶段新增单测 + 真实浏览器/WSL2 实测，方可进入下一阶段。
