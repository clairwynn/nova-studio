# 07 · 任务队列、算力协同与预留槽位

本文档定义 `stelaxis.workflow-automation`（显示名：`任务队列`）的 3 标签重构、`stelaxis.provider-colab`（`云端算力`）的协同适配点，以及 `stelaxis.workload-workspace`（`云端应用`）的预留契约。

## 1. `stelaxis.workflow-automation`（任务队列）

### 1.1 界面布局（3 标签 + 右上齿轮）

- 顶栏：左 `任务队列`（显示活跃数/排队数胶囊）；右 **`新建`** 与 **齿轮图标**（点击滑出通知与熔断设置面板：桌面通知、Webhook URL 密文、连续失败熔断阈值、余额下限阈值、总 CU 预算）。
- 顶部单层标签栏：**`队列`** | **`流水线`** | **`对比实验`**。

### 1.2 `队列`（串行执行与无云盘接力）

- 接收来自 `训练` 第 4 步的单次训练、续训与定时任务。
- 调度规则：串行执行（同一时刻只放行 1 个重算力任务，防止多卡争抢或超出账号额度）；每项支持 `上移 / 下移 / 暂停 / 恢复 / 取消 / 重试 / 删除`（删除与取消运行项均弹二次确认，默认焦点 `取消`）。
- **幂等派发**：每次派发携带 `activeDispatchKey` / `pendingDispatchKey`，服务端重启后核对 `runLookup` 已存在任务，绝不重复开卡。
- **无云盘掉卡接力**：
  - 不假设 Google Drive 已挂载；每次 `train.checkpoint.saved` 同步回本机的最新断点路径（含 SHA-256 校验通过标记）即时写入队列记录 `latestCheckpointPath`。
  - 当检测到云卡意外断开且 `autoRelayOnDisconnect === true`、`relayCount < maxAutoRelays` 时，自动重新申请云卡、通过 `storage-cloud.uploadLocalToSession` 回传该本机断点并续训。
- **异常熔断暂停**：
  - 同一连续失败原因触发阈值（默认 `3` 次）、账号余额低于设定下限、或超出总 CU 预算时，自动把队列切换为 `paused` 状态（熔断），发送脱敏桌面/Webhook 通知，并展示客观熔断原因；必须由用户显式点击 `重置熔断并恢复` 后才会继续派发。
  - 若 `provider-colab` 返回余额 `未知` 或 `已过期`，队列项如实显示 `余额未知`，禁止当作 `0` 或绕过余额守卫放行。

### 1.3 `流水线`（多阶段训练唯一归属地）

多阶段训练串联统一放在此标签页（`训练` 工作台只负责单次训练）：

- 支持从 `训练` 第 4 步一键将当前配置加入指定流水线末尾，或在此页面编排多个阶段节点。
- 典型顺序：`阶段 1（主训配置）` → `阶段 2（切换学习率/分辨率/数据集）` → 可选尾动作（桌面/Webhook 通知、或推送最新权重至运行中 `ComfyUI`）。每条阶段边显式存储 `handoffMode`（`'initWeightsPath' | 'resumeStatePath' | 'none'`，默认 `'initWeightsPath'`），与 `WorkflowAutomationPort.enqueuePipeline` 契约一致。
- 任一阶段失败、校验不通过或触发熔断时，整条流水线停止在当前阶段并保留已落盘产物，不盲目进入下一阶段。
- 流水线引用的数据集、模型源、模型包与断点均登记进微内核资源引用保护表，防止队列等待期间被误删。

### 1.4 `对比实验`（自由参数网格）

- 选择 1 份基础 `StelaxisTrainConfig` v3 配置后，自由添加任意对比维度与取值数组（如学习率 `[5e-5, 1e-4, 2e-4]`、Rank `[16, 32]`、优化器、调度器等），组合上限 `12` 组。
- 展开前实时显示总组合数与预计总 CU；超出预算阈值时阻断展开并标明超额数字。
- 全部组完训后，在同一批次卡片下汇总展示每组的最终 Loss、耗时、实际 CU、失败项诊断状态码（取自 `diagnostics.code`，如 `NAN_LOSS`、`CUDA_OOM` 与客观 `fact`，零指导文案）与最佳采样缩略图，方便人工横向核对。某一组崩溃时按失败策略标记该组并继续下一组（连续触发熔断条件除外）。

## 2. `stelaxis.provider-colab`（云端算力）协同适配

保持 P20 既有全部能力（多账号 Keyring 隔离、自动路由冷却、WSL2 纯 ASCII Base64 / stdin `runWslScript` 传输、12 MiB 分片传收、OpenSSH 隧道、Drive 挂载、防烧卡守卫、顶栏状态挂件），本次仅做 5 项精准适配：

1. **标识切换**：插件 ID、环境变量、远端运行目录（`/root/.nova-studio/...` → `/root/.stelaxis/...`）、日志前缀（`[nova-studio]` → `[stelaxis]`）与 **Stelaxis 自有** XDG 状态路径（`${XDG_DATA_HOME:-$HOME/.local/share}/nova-studio/accounts/...` → `stelaxis/accounts/...`）随 `stelaxis` 统一更新（详见 01 号文档）。**禁止重命名或修改外部 `google-colab-cli` 自有的状态目录（如 `~/.local/share/colab-playground/`）。**
2. **会话独占锁对接**：暴露活跃会话清单与占用状态，配合 `ctx.runs.acquireSessionLock` 防止训练与 ComfyUI 共抢同一张卡。
3. **余额未知纪律**：余额未刷新或过期时明确返回 `balanceCu: null, stale: true`，前端与任务队列显示 `未知` / `已过期`，禁止显示为 `0`。
4. **G4 与复用会话硬保护**：保持 `G4` 不可自动释放、复用会话不触发自动停卡；计费守卫与 `shouldAutoStopAfterFinish()` 严格联动。
5. **隧道重连与大文件拆分**：配合 ComfyUI 隧道自愈接口；按 08 号文档拆分 7 个超过 300 行的源码文件。

## 3. `stelaxis.workload-workspace`（云端应用 · 预留槽位）

**本阶段不编写实现代码，不创建插件目录，不占用主侧栏菜单。** 仅在文档与 SDK 命名空间中保留位置与边界，供后续独立立项使用：

- **定位**：运行交互式或服务类云端应用（JupyterLab、Gradio、Streamlit、LLM 推理接口、WebSSH 网页终端）。
- **与 `自定义脚本模式` 的边界**：
  - `stelaxis.training-engine` 自定义脚本模式：有数据集、有步数/Loss 遥测、输出训练权重。
  - `stelaxis.workload-workspace`：无数据集与 Loss 概念，以多端口本地转发（仅绑 `127.0.0.1`）与长连接交互访问为主。
- **未来立项时复用的公共能力**：
  - `ComputeProvider`（开卡、复用会话、计费守卫）
  - `ctx.runs.acquireSessionLock`（会话独占锁）
  - `StorageCloudProvider`（模型直下与结果回传）
  - 隧道保活与端口冲突避让机制（复用 `workload-comfyui` 同等安全规则）
- 暂不新增 `provider-ssh` 插件；如需接入自有服务器或第三方租卡平台，后续按 `packages/plugin-sdk` 的 `ComputeProvider` 契约独立实现新插件即可，无需改动核心与上层工作台。
