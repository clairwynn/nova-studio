# 05 · 训练工作台（`trainer-studio`）交互、监控与死代码清理

本文档覆盖 `plugins/trainer-studio/src/workbench/*`、`src/v3/*`、遗留 `src/ui/*` 与 `src/diagnosticFixRoute.ts`。创作者日常 30 行参数重排与全量优化器表单见专章 [08](./08-CREATOR-PARAM-WORKFLOW-AND-OPTIMIZERS.md)，云端模型选择器见 [10](./10-CLOUD-MODEL-SELECTION-AND-TRANSFERS.md)。

> 界面红线不变：第 2 步**无搜索框**、**无黄色警告横幅**、**无自动修复按钮**、**无 Diff 弹窗**、**无嵌套左侧栏**、顶部仅保留 **1 个双栏 `预设` 菜单**。

## 1. 全局状态、跨步流程与降级修复

| 文件与行号 | 缺陷 | 修复要求 |
| :--- | :--- | :--- |
| `src/workbench/Workspace.tsx:108,121`、`src/v3/controller.ts:74-79` | 恢复 `paused` 任务后进入第 3 步；若模型凭证过期需点回第 2 步重检，`go(n)` 执行 `if (n < 2) fix(undefined)` **静默清除 `paused` 变成新任务**；`/v3/preflight` 在 `pausedRunId` 存在时忽略 `extraConfig` | 保留 `pausedRunId` 并以顶部轻量芯片显示「续训暂停任务 #id · 退出续训」；仅用户显式点击「退出续训」才切回新任务 |
| `src/v3/modelVersions.ts:1-5`、`ModelBinding.tsx:141,147` | 写死 `{krea2, moss_image, anima}`，非内置家族 `权重版本` 下拉为空并永久禁用确认按钮 | 改从 `pack.json` 声明的 `variants[]` 动态读取 |
| `training-engine/src/config/vramEstimator.ts:112`、`src/v3/prepare.ts:138` | 除 `L4` 单卡外，所有显卡与多卡预计耗时/花费恒为 `未知` | 补齐常见显卡相对吞吐表（T4/L4/A100/H100/G4/RTX 等）与多卡缩放估算，并标明 `估算口径：理论系数 / 历史均值` |
| `src/workbench/Workspace.tsx:76-83,89-90` | 停用 `training-engine` 或算力插件时仍允许点「下一步」，第 2/3/4 步渲染空白 `null` | 渲染客观降级状态卡（写明缺席插件与 `前往插件` 按钮），禁止空白画布 |
| `src/workbench/Workspace.tsx:61,66-67`、`usePreflight.ts:35` | `usePreflight` 仅在 `step===3` 启用，导致第 2 步红点永远漏报、第 3 步未访问前假绿 | 客户端实时跑轻量 `validateConfig` 驱动第 2 步圆点；第 3/4 步状态区分「未检查（灰）」与「有错（红）」 |
| `src/workbench/HardwareStep.tsx:15` | `useHardware` 在 `loading` 时直接 `return`，**静默丢弃并发 `compute.changed` SSE** | 改 `pendingRefreshRef` 标记，当前请求结束后立即补跑 1 次最新拉取，并订阅 `plugin.changed` |
| `src/workbench/useWorkbench.ts:44-50,75,100` | 引擎停用时草稿不写入本地存储；切换 `engine / script` 模式清空已选 `datasets`；草稿冲突提示无刷新按钮 | 草稿独立于引擎存在即可持久化；`datasets` 支持跨模式共享（保留独立参数区）；冲突提示补 `载入最新` 按钮 |
| `src/workbench/localDraft.ts:45,47`、`useWorkbench.ts:91` | 每 `400ms` 重新生成 AES-256 `CryptoKey` 并全量序列化加密最多 `1 MiB+` 草稿 | 复用会话级 `CryptoKey`，按内容 SHA-256 / 脏版本号变化才触发落盘 |
| `src/workbench/useEntry.ts:15,34,51,79` | 未校验视频/配对专辑、模型包未装时静默保留旧包、不清理 URL query 参数、漏 `useEffect` 依赖 | 逐项校验并客观提示原因，应用后 `replaceState` 清空 query，补齐依赖 |
| `src/workbench/Workspace.tsx:78,91` | 已有运行/暂停任务阻断启动时无跳转按钮 | 补充 `查看监控` 直跳按钮 |

## 2. Step 1–4 逐组件整改

### Step 1 · 数据集（`DatasetStep.tsx`、`v3/catalog.ts`、`v3/inputs.ts`）

- 展开 `review: true` 布尔汇总，显示客观分项计数（缺失标注 / 损坏 / 未配对 / 小图 / 透明底）。
- 本机目录输入补充快速速检摘要（图片数、视频数、配对数、主分辨率、缺标注数、异常软链），不再拖到第 4 步才报错。
- 不支持当前训练模式的专辑直接禁用并写明原因；`dataIssue(form)` 内联显示在步骤页脚上方；已选专辑展示名称而非裸 `id`。
- `cover` 缩略图放开跨数据集插件提供方匹配；路径判重先做 `/` vs `\`、尾斜杠规范化；`browse` 选完目录直接加入列表（减少忘点「添加」）。

### Step 2 · 参数与自定义脚本（补充 [08](./08-CREATOR-PARAM-WORKFLOW-AND-OPTIMIZERS.md)）

- **校验与输入控件**（`Controls.tsx`）：
  - 实时行内客观校验（范围、类型、跨字段冲突，如 `moss_image + fp16`、`full + quantize`、`cacheLatents + randomCrop`、`minRes > maxRes`），仅显示客观事实（无黄横幅、无自动修复）；
  - 修复 `inputMode="decimal"` 隐藏 `-` 与 `e`（支持科学计数法 `1e-4`、`factor=-1`），输入非法字符时立即标注报错而非静默存回字符串；
  - 补齐单位标签、范围说明、单字段重置按钮；按开关状态执行**条件禁用**（如 `sampling.enabled=false` 时禁用采样参数，`ema.enabled=false` 时禁用 `ema.decay`，`lossType='l2'` 时禁用 `huberC`/`huberSchedule`，`constant` 禁用并标明跳过 `warmup`）；
  - `scheduler.piecewisePoints` 新增行按「上一点步数 + 100」生成（消除立刻触发严格递增错误）；
  - `packOptions`、`blockWeights`、`blockDims`、`blockLrMultipliers`、`metadata`、`distributedArgs` 改结构化表单/键值编辑器；`sampling.sampler` 改受限下拉框。
- **`ModelBinding.tsx`**：
  - 切换 `modelPackId` 或 `完整目录 / 分组件` 时若已有路径/凭证则弹二次确认（默认焦点 `取消`），并**同步清除 `settings.favorite`**；
  - 修复 `清除选择`（`:120`）漏 `disabled={disabled || busy}` 绕过源码锁；
  - 补齐 `text_encoder_2` / `auxiliary` 角色并移除不存在的 `tokenizer_chat_template`；浏览按钮补文字或 `title`；确认后保留文件检查证据摘要（分片数、张量数、识别精度）；`确认版本与来源` 禁用时写明缺失项。
- **`Presets.tsx`**：
  - 组预设（`paramGroups`）补齐 `mode` 门禁（修复脚本模式 `hooks` 预设可在引擎模式点击崩溃，`paramGroups.ts:6-17,55-58`）；
  - 支持搜索、重命名、覆盖更新、导入成功提示、防重导入覆盖确认与 `Enter` 保存；下拉定位跟随 `resize`/`scroll`；应用撤销条移至第 2 步顶栏右侧轻量区（不再 `bottom-24` 遮挡）；清除 `initWeightsPath`/`modelPackId` 同步清 `favorite`。
- **`CodeDrawer.tsx`**：
  - 修复 `:41,66-70` 每次击键既写 `rawOverride` 又重启防抖造成**双发 `/workbench/source` 请求**；
  - 语法错误时**禁止点「完成」或点外侧静默关闭**（或明确标明保留错误草稿并阻止离开锁）；
  - 修复 `:101` `解除锁定` 在语法错时被禁用导致的死锁，提供明确「放弃源码改动并解锁」主入口；
  - 修复 `:123` `EnvPreview` 在语法无效期间不断报错；行号栏改虚拟滚动防折行偏移。
- **`ScriptPanel.tsx` / `EnvEditor.tsx` / `Templates.tsx` / `Hooks.tsx`**：
  - `ScriptPanel.tsx:72` 修复上传配置后 `移除配置` 被 `disabled` 死锁；占位符芯片与插入文本统一（`{{VAR}}` vs `$STELAXIS_VAR`），补齐全部 **14 项 `STELAXIS_*` 变量**（含 `RESOLUTION`、`RUN_ID`、`JOB_NAME`、`TRIGGER_WORD`、`RESUME_PATH`、`CONTROL_DIR`、`GRACEFUL_STOP_FILE`）；自定义命令变更后不再误强检 `TRAIN_ENTRYPOINT`/`BASE_MODEL`；补 `stepRegex`/`lossRegex` 试匹配预览；
  - `EnvEditor.tsx:29` 掩码规则与后端 `fields.ts:19` 对齐，支持显示/隐藏与 `Enter` 添加，折叠区内 `EnvPreview` 仅展开时请求；
  - `Templates.tsx:40-41` 套用模板前若已有手改内容弹确认，补重命名/覆盖/重试与禁用原因；
  - `Hooks.tsx` 改稳定 key 与唯一 `aria-label`、空数字报错、支持调整顺序与 `>120s` 超时事实标注；显式注明「钩子运行于净化环境变量下，输出保留脱敏尾行，`event.json` 含当前指标字段」。

### Step 3 · 显卡与算力（`HardwareStep.tsx`）

- 展示**当前账号邮箱/名称**与账号切换入口，断连/过期直达 `云端算力`。
- GPU 档位卡展示显存容量、参考 CU/h 单价、模型默认硬件标识与当前配置显存适配条；切换档位前若会清空已选复用会话则显式提示；`minVramMib` 与所选档位冲突时直接拦截。
- 明确展示缓存模式（`仅临时盘 / 本机缓存 / 云盘缓存`）、`driveSubdir` 校验与远端路径预览；`paused` 续训时只读展示原会话配置。
- `reuseSession` 展示真实不可复用原因（未纳管 / 缺端点 / 状态过期 / 被任务 `<label>` 占用），失效时提供清除按钮；余额 `未知`/`已过期` 明确显示原因与刷新入口。

### Step 4 · 启动核对（`LaunchStep.tsx`、`usePreflight.ts`、`request.ts`）

- 补齐**远端磁盘与传输体积预估 KPI**；按严重度区分硬拦截与风险项（附 `risk.code` 与跳转至对应字段按钮），不再把 Card 与 Modal 重复铺写同一段文字。
- `掉卡自动接力` 及 `加入队列/流水线/对比实验` 禁用时以客观小字写明原因（替代无效 `title` 包裹禁用按钮）；`requestFor` 保留全部多数据集；脚本模式标题同步 `epochs`。
- `usePreflight.ts` 补传 `availableVramGb`、`datasetStatus`、`pauseEnabled`；停用 `storage-cloud`/`workflow-automation` 时明确标注降级事实与插件入口。

## 3. 监控台与历史页整改

| 子模块 | 关键修复 |
| :--- | :--- |
| **`Monitor.tsx` 顶栏** | 返回按钮补文字、常驻状态徽章、跨页签保留进度/GPU/账号/自停摘要 |
| **`Overview.tsx`** | `已用时间` 改本地 `1s` 计时器（运行中不冻结）；曲线改全量降采样（不只 `.slice(-200)` 导致最优样图匹配丢失）；避免 `completed` 上下重复同图；`awaiting_auth` 显示 `authAccountEmail`；`failed` 无 `diag` 时映射中文状态；**`stopped` 且有已验断点时显示 `从断点续训`**；**`paused` 补摘要卡及「暂停并释放 GPU」动作** |
| **`Metrics.tsx`** | 补纵轴极值、EMA 平滑开关、对数坐标、train/val 与多学习率曲线叠加、CSV/JSON 导出；`GradientChart` 补层搜索、时间戳与全部状态标签 |
| **`Samples.tsx`** | 改为可缩放网格（显示完整提示词、步数筛选、对比、下载、灯箱左右方向键切换、破图手动重试、不永久拉黑瞬时失败 URL） |
| **`RunControls.tsx`** | `finishing`/`cancelling` 无按钮时不渲染空底栏；`script` 模式开放 `安全保存停止`（写 `STELAXIS_GRACEFUL_STOP_FILE`）；`pending` 指令 ack 持久恢复（`run.metrics.controls`），显示拒收原因并防连点；`patch_params` 展示**当前运行值**并补 `textEncoder2Lr`/`loraPlusLrRatio`/`weightDecay`/`maxGradNorm`；`sample_now` 补提示词选择、`negativePrompt`、`seed`、`sampler` |
| **`RunLogs.tsx`** | 提供「折行/单行」切换（不再把多行 Python traceback 强压 26px 单行）；`复制` 与导出默认尊重当前筛选条件（并另设「下载完整日志」）；补分级别胶囊（`info/metric/warn/error`）、大小写/正则、匹配计数跳转、滚底按钮；修复 `useRecords.ts:30,55` `1000` 条缓冲合并 `full` 时产生空洞，并改 `rAF` 批处理更新 |
| **`Delivered.tsx`** | `partial`/`stopped`/`legacy` 存在 `localOutputPath` 时也允许 `打开目录`；失败/未核验显示缺损文件清单；支持多权重时单选某个权重 `发送到 ComfyUI` |
| **`v3/observe.ts`** | 不丢弃 `step < metrics.step` 的晚到 `controlAck` 与告警；样图下载失败不立即永久写入 `sampleDedupeSet` |
| **`History.tsx` & `restore.ts`** | 补搜索、状态/模式/模型包/旧版筛选、排序、删除（引用锁 + 二次确认默认 `取消`）、翻页/超出 200 条提示、保留返回前 `limit`；行内补 GPU/模型包/数据集/Loss/CU/备份徽章；`training-engine` 停用时禁用 `复用配置`；「选择训练起点」写明体积/SHA-256 及「仅权重归零步数」；`restore.ts` 恢复 `storageFavorite`、提示已移除 `providerId` 并防 `minVramMib` 为 `NaN` |

## 4. 死代码退场清单（Batch 4）

- 删除未被引用的废弃目录 `plugins/trainer-studio/src/ui/`（含仍带黄横幅/自动修复/禁用词的 `Step2ParamsPanel.tsx`、`TrainingDiagnosticCard.tsx`、`PreflightDownloadBanner.tsx`、`SampleGallery.tsx`、`Step1DatasetModel.tsx`、`AdvancedParamsDrawer.tsx` 等）。
- 下线 `plugins/trainer-studio/src/diagnosticFixRoute.ts` 并移除 `src/server.ts:6,115` 注册的 `POST /runs/:id/diagnostic-fix` 自动修复路由。
- 移除 `Delivered.tsx:24` 硬编码 `comfyId`，统一使用 `v3/catalog.ts:53` 的 `catalog.comfy`。
