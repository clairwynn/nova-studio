# Stelaxis 3.x 工程交接文档

> **设计参考** · 此处保留各阶段的原始规划。本分支内置 Krea 2、MOSS Image、Anima 三个家族，含结构相符的特调与合并。其他模型批次、预留云应用与分工计划不属于本次交付。实际范围见[项目入口](../../README.md)与[模型说明](../MODEL_PROFILE_DEBUGGING.md)。

本套文档描述 **Stelaxis** 在 **3.0 基线（P01–P20 全部完成后）** 之上的下一阶段整体重构方案，供后端、Python 训练内核、前端与测试开发者直接按份认领实施。

## 1. 产品定位与命名

- **定位**：通用云端 AI 算力、训练与创作桌面客户端。核心微内核负责插件生命周期、本地 SQLite 存储、单条 SSE 事件通道与能力注册表；所有具体业务功能以热插拔插件实现。
- **改名**：对外显示名、安装包名、包作用域、插件 ID、数据库文件名、全局变量、CSS 变量、环境变量与遥测标记全部统一为 `Stelaxis` / `stelaxis`。旧名词仅出现在本文档的对照表中：
  - `星枢` / `Nova Studio` → `Stelaxis`
  - `炼丹` / `炼丹工坊` → `训练`
  - `工作流自动化` → `任务队列`
  - `智能打标` → `打标`
  - `素材采集` → `采集`
  - `无感算力池` → `云端算力`

## 2. 插件列表（9 实装 + 1 预留 · 6 项主侧栏）

主侧栏一级入口固定 6 项：`总控台`、`训练`、`数据集`、`ComfyUI`、`模型与存储`、`算力与任务`（底部固定 `插件`、`设置`）。

| 序号 | 插件 ID | 显示名 | 侧栏 | 变更类型 | 职责 |
| :---: | :--- | :--- | :---: | :--- | :--- |
| 1 | `stelaxis.trainer-studio` | `训练` | 显示 | 重构 | 4 步配置流程、专注监控台、运行历史只读与复现 |
| 2 | `stelaxis.training-engine` | `训练引擎` | 隐藏 | 合并新建 | 合并原 `engine-headless-lora` 与 `engine-custom-script`；自研 PyTorch 内核、可插拔模型包、自定义脚本模式、6 节点钩子 |
| 3 | `stelaxis.dataset-studio` | `数据集` | 显示 | 瘦身重构 | 纯本地零网络素材库（图片/视频/配对图、标注编辑、体检、透明底转白底、`_已移除` 回收区） |
| 4 | `stelaxis.dataset-tagger` | `打标` | 隐藏 | 拆分新建 | 本机运行与外部 OpenAI 兼容 API 反推打标、视频抽帧反推、自然语言改写 |
| 5 | `stelaxis.dataset-collector` | `采集` | 隐藏 | 拆分新建 | Danbooru 拉图与过滤预设、中英标签字典 |
| 6 | `stelaxis.workload-comfyui` | `ComfyUI` | 显示 | 升级 | 云端环境快照、磁盘空间保护、双向备份、隧道重连与掉卡恢复、工作流依赖检查、运行中热装、本机模型只读匹配 |
| 7 | `stelaxis.storage-cloud` | `模型与存储` | 显示 | 升级 | 模型源、传输队列、缓存管理、产物库；完整支持不使用云盘的工作方式 |
| 8 | `stelaxis.workflow-automation` | `任务队列` | 显示 | 升级 | 串行队列、多阶段流水线、参数对比实验、无云盘掉卡接力与异常熔断 |
| 9 | `stelaxis.provider-colab` | `云端算力` | 显示 | 适配 | 多账号 Google Colab 会话、代理桥接、计费守卫、独占锁、余额未知标记 |
| 10 | `stelaxis.workload-workspace` | `云端应用` | 预留 | 仅预留 | Jupyter / Gradio / LLM 服务 / WebSSH 端口转发契约（本阶段不开发） |

退役删除：`plugins/engine-headless-lora`、`plugins/engine-custom-script`。

## 3. 文档导航

| 文件 | 内容 | 主要读者 |
| :--- | :--- | :--- |
| [01-ARCHITECTURE-AND-SDK-CONTRACTS.md](./01-ARCHITECTURE-AND-SDK-CONTRACTS.md) | 全量更名对照、文件级合并/拆分、SDK v3 契约、降级表与锁机制 | 架构 / 宿主 / 全体开发者 |
| [02-TRAINING-CONFIG-AND-ENGINE.md](./02-TRAINING-CONFIG-AND-ENGINE.md) | `StelaxisTrainConfig` v3 字段表、自研 PyTorch 内核、模型包、自定义脚本、钩子与控制协议 | 训练引擎 / Python 开发者 |
| [03-TRAINING-WORKBENCH-UX.md](./03-TRAINING-WORKBENCH-UX.md) | 4 步配置页、专注监控台、播放器控制栏、单页引擎管理页 | 前端 / 交互开发者 |
| [04-COMFYUI-CLOUD-UPGRADE.md](./04-COMFYUI-CLOUD-UPGRADE.md) | ComfyUI 云端运行机制、依赖扫描、热装、本机只读匹配与双态页 | ComfyUI 插件开发者 |
| [05-STORAGE-CLOUD-UPGRADE.md](./05-STORAGE-CLOUD-UPGRADE.md) | 4 标签页、无云盘模式、传输队列、产物库与 `run_manifest.json` | 存储插件开发者 |
| [06-DATASET-TRIO-SPLIT.md](./06-DATASET-TRIO-SPLIT.md) | 数据集 3 插件物理拆分、双模标注、预处理与动态挂载 | 数据集插件开发者 |
| [07-AUTOMATION-AND-RESERVED-WORKSPACE.md](./07-AUTOMATION-AND-RESERVED-WORKSPACE.md) | 任务队列、多阶段流水线、网格实验、无云盘接力、算力协同与预留槽位 | 自动化 / 算力插件开发者 |
| [08-BRAND-ICON-SPLASH-DX-AND-MAINTENANCE.md](./08-BRAND-ICON-SPLASH-DX-AND-MAINTENANCE.md) | 图标与开屏规范、日常细节、大文件拆分、性能目标与第三方开发工具 | 客户端 / 工程化开发者 |
| [09-VERIFICATION-CUTOVER-AND-TEAM-PLAN.md](./09-VERIFICATION-CUTOVER-AND-TEAM-PLAN.md) | 测试检查表、文案静态扫描规则、安全核对、切换清理与分工排期 | 测试 / 负责人 / 全体开发者 |

图标矢量原稿位于 [`./assets/`](./assets/)：
- [`stelaxis_icon_master.svg`](./assets/stelaxis_icon_master.svg)（1024×1024 透明底主稿）
- [`stelaxis_icon_small.svg`](./assets/stelaxis_icon_small.svg)（16 / 24 / 32px 光学修正版）
- [`stelaxis_icon_tray.svg`](./assets/stelaxis_icon_tray.svg)（单色镂空托盘版）

## 4. 五条界面边界

1. `训练 → 历史` 只记录运行过程（状态、日志、重跑、旧记录只读）；`模型与存储 → 产物库` 只管理落盘成品文件（权重与 ComfyUI 作品、星标备注、元数据详情、推送 ComfyUI、用作续训断点）。
2. `自定义脚本模式` 只承载有数据集、产出权重、有步数与 Loss 的训练任务；`云端应用`（预留）只承载交互式与服务类应用。
3. `总控台` 有活跃任务时置顶活跃卡片；空闲时只展示 3 张主入口卡（`训练 / 数据集 / ComfyUI`）、1 行状态栏（算力 / 缓存 / 队列）与最近 5 条记录。
4. `训练` 第 2 步顶部只保留 1 个 `预设` 菜单（内分 `整套预设 / 单组小预设` 两栏）；单组小预设保存时自动归属当前分类，为空时仅显示 `暂无参数组`。
5. 全站界面文案、错误消息、提示气泡、代码注释、外部文档与本套交接文档禁用 AI 套话与任何说教式建议用语（规则见 [09-VERIFICATION-CUTOVER-AND-TEAM-PLAN.md](./09-VERIFICATION-CUTOVER-AND-TEAM-PLAN.md#2-文案与静态检查规则)）。

## 5. 八项防误操作准则

1. **窗口 / 休眠 / 重启**：活跃任务运行时关闭窗口转托盘，退出弹窗列出活跃会话（默认焦点 `取消`）；SSE 指数退避重连；Sidecar 重启后基于 SQLite 自动重附着运行中云端任务。
2. **连点 / 并发 / 独占**：写操作使用并发锁与 `idempotencyKey`；云端会话绑定独占锁，冲突时直接报错并写明占用任务名；草稿与设置带乐观版本号。
3. **数据集与本地文件**：清理动作一律移入 `_已移除/`（`_` 开头目录全链忽略、可恢复）；透明底转白底前先原子备份至 `_原图/`；标注读取失败锁定只读；训练引用中的数据集禁止破坏性修改；`pathSafety` 拦截 Zip-Slip、软链与 Windows 保留名。
4. **配置草稿与源码锁定**：4 步自动持久化草稿；`训练引擎 / 自定义脚本` 两套草稿互不覆盖；代码视图手改后标记 `已锁定源码`，改表单前须主动解锁；预设套用弹 3 秒 `已套用 · 撤销`；语法或越界错误硬拦截，风险项在启动页二次确认（默认焦点 `取消`）。
5. **计费与停卡门禁**：G4 与复用会话物理禁用 `autoStopOnFinish`；`shouldAutoStopAfterFinish()` 校验全部必需产物落盘核验通过才释放卡；停止与暂停信号固定 `ignoreCancel: true`；未知或过期余额显示 `未知` / `已过期`，禁止显示为 `0`；任务队列连续失败或余额触底触发熔断暂停。
6. **原子传输与真实产物**：分片上传/下载/归档先写 `.part` 或临时目录，SHA-256 核验通过后再原子 `rename`；不使用云盘时隐藏云盘缺失警告并核算临时盘空间；自定义脚本仅识别本轮新生成的非空权重，排除优化器、调度器、RNG 与状态目录。
7. **ComfyUI 本地与网络隔离**：绝不修改本机 `Comfy Desktop\installations.json`；端口转发仅绑 `127.0.0.1` 并避让已占端口；停卡前检查未备份的云端变更；运行中热装同名文件要求显式选择跳过或重命名。
8. **高危确认 / 引用保护 / 脱敏**：删除、强停、停卡、清缓存、卸载均弹二次确认（默认焦点 `取消`）；被活跃或排队任务引用的资源硬拦截删除；运行中停用或热重载插件列出受影响任务；密钥接口返回 `__REDACTED__`，写入占位符不覆盖原值。

## 6. 工程硬约束（继承 `AGENTS.md`）

- 严格插件边界：`plugins/*` 仅依赖 `@stelaxis/plugin-sdk` 与 `@stelaxis/ui`，禁止跨插件导入内部源码或导入 `@stelaxis/core`。
- 单个业务源码文件控制在 300 行以内。
- 零 `any`，所有外部输入、API 载荷、清单、配置与遥测均经 Zod 校验。
- 单条 SSE（`/api/core/events`），前端禁止 `setInterval` 轮询 `/api/*`。
- `apps/desktop/src-tauri/src/main.rs` 仅维护窗口、托盘、对话框、通知与 Node Sidecar 守护。
- Windows PowerShell 5.1 禁止 `&&` 与 `||`；WSL2 传输统一走 `runWslScript`（纯 ASCII Base64 / stdin 管道）。
- 每次提交前必须通过 `pnpm verify`（`typecheck`、`test`、`build` 全通过）。
- 仓库与日志严禁写入真实 Token、Cookie、OAuth 凭据或 `data/stelaxis.db`。
