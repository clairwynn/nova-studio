# 04 · 训练引擎：开放模型包、自定义脚本、钩子与管理页

本文档覆盖 `plugins/training-engine/src/{packs,scriptMode,hooks,runtime,telemetry}/` 与 `src/client.tsx`。

## 1. 解除硬编码：开放模型包与纯云端来源（P0）

### 1.1 现状阻断

- `src/packs/packSecurity.ts:11`、`src/packs/manifest.ts:46-48`、`src/runtime/modelReview.ts:35,111,142`、`runtime/stelaxis_train/config.py:12`、`model_packs/sources.py:12-14`、`src/runtime/environment.ts:10-15` 全部写死 `BUILTIN_IDS = ('moss_image', 'krea2', 'anima')` 与 `modality: 'image'`。
- `plugins/trainer-studio/src/v3/prepare.ts:110` 与 `src/v3/submission.ts:37` 硬阻断无本机 `stelaxisProofId` 的任务启动，导致纯云端训练无法开跑。

### 1.2 开放 `ModelPackManifestSchema` 与扩展组件清单

```ts
export const PackAssetSpecSchema = z.object({
  role: z.enum([
    'repo', 'transformer', 'unet', 'vae', 'text_encoder', 'text_encoder_2',
    'tokenizer', 't5_tokenizer', 'scheduler', 'text_conditioner', 'llm_adapter', 'auxiliary',
  ]),
  label: z.string().min(1),
  expectedFilename: z.string().optional(),     // 例: "moss_image_base_bf16.safetensors"
  precision: z.enum(['bf16', 'fp16', 'fp8', 'fp32', 'gguf', 'mixed', 'unknown']).default('unknown'),
  approxBytes: z.number().int().nonnegative().optional(),
  required: z.boolean().default(true),
  sourceType: z.enum(['huggingface', 'modelscope', 'civitai', 'direct_url', 'local_path']),
  repoOrUrl: z.string().min(1),
  revision: z.string().optional(),
  filename: z.string().optional(),
  sha256: z.string().regex(/^[\da-f]{64}$/i).optional(),
  requiresAuth: z.boolean().default(false),
  mirrorUrl: z.string().url().optional(),
});
```

- `family` 放宽为符合安全标识规则的任意字符串（`^[a-z][a-z0-9_]{1,47}$`）；
- `modality` 放宽为 `'image' | 'video' | 'edit'`；
- `variants` 与 `alignment`（分桶对齐）由各 `pack.json` 自身声明（不再写死在 `modelReview.ts` / `modelVersions.ts` / `cli.py`）；
- `optionsSchema` 与 `defaults` 在导入时经轻量 JSON Schema 校验器校验，并驱动前端结构化表单渲染（告别裸 JSON 文本框）；
- **内置 3 包补齐**：为 `moss_image`、`krea2`、`anima` 补充各组件预期文件名、精度（如 `moss_image_base_bf16.safetensors`、`qwen3.5_9b_bf16.safetensors`、`flux2-vae.safetensors`）与估算体积；`estimatedSecPerStepL4` 无实测数据时允许按显卡系数与用户历史实测均值显示，明确标注 `预估来源：历史均值 / 未标定`。

### 1.3 三类来源证明（允许纯云端启动）

1. **`local_verified`**：本机权重已通过 `POST /models/inspect` + `POST /models/confirm` 核验。
2. **`storage_favorite`**：来自 `storage-cloud` 已登记模型源 / 收藏项，并在开卡前通过 `checkSourceAccess` +（支持时）HTTP Range `safetensors` 头文件校验（详见 [10](./10-CLOUD-MODEL-SELECTION-AND-TRANSFERS.md)）。
3. **`declared_repo`**：直接使用 `pack.json` 声明的 HF/ModelScope 官方仓库与文件，在开卡前完成鉴权、可达与分支校验，**不强迫创作者在本机保留 10–30 GB 底模副本**；云端拉取完成后在远端执行一次快速 `safetensors` 头文件与分片完整性核验。

## 2. 自定义脚本模式、产物扫描与遥测修复

| 文件与行号 | 缺陷 | 修复要求 |
| :--- | :--- | :--- |
| `src/scriptMode/artifactScanner.ts:5` | `rejected` 正则包含 `training`、`state`、`states`、`trainer` | 收紧边界：仅排除精确目录名/文件名特征（如 `optimizer_state`、`scheduler_state`、`rng_state`、`.stelaxis-debug-sim`、`checkpoint-*/optimizer.pt`），**绝不误杀 `training_lora.safetensors` 或 `output/training/` 下的合法权重** |
| `src/scriptMode/artifactScanner.ts:73-85,91` | `if name in previous` 跳过同名覆盖产出；校验失败静默吞异常 | 对比 `(sha256, mtime)` 识别本轮覆写产出；记录每份被跳过文件的客观原因 |
| `src/scriptMode/artifactScanner.ts` | 忽略 `.bin`/`.pth`/`.gguf`/`.onnx` | 扩展受控识别列表并允许脚本配置声明自定义权重后缀 |
| `src/scriptMode/envBuilder.ts:17,19,22,26,36` | `STELAXIS_MODELS_DIR` 从未创建；`STELAXIS_GRACEFUL_STOP_FILE`（`/.stelaxis_graceful_stop`）从未写入；`STELAXIS_RESOLUTION` 仅读 `datasets[0].resolution[0]`；`STELAXIS_STEPS` 忽略 `epochs`；缺 `EPOCHS`/`BATCH_SIZE`/`GRAD_ACCUM`/`SEED`/`OUTPUT_FORMAT` | `launchScript.ts:23` 同步创建 `models` 目录；`controlCommands.ts:76` 同步写入并清理 `$STELAXIS_GRACEFUL_STOP_FILE`（兼容 `control/graceful_stop.json`）；补齐全部环境变量并支持 `previewEnvironment` 显示实际会话路径 |
| `src/runtime/jobFiles.ts:99`、`envBuilder.ts:24` | 丢弃用户指定的 `configFile.filename`，强制改写 `user_config.<format>` | 经 `pathSafety` 校验后保留原文件名，并支持最多 5 份辅助配置文件（`.json/.yaml/.toml/.cfg/.ini/.txt`） |
| `src/runtime/runner.ts:101-106` | `$VAR` 仅支持整值完全匹配 | 支持安全子串插值并阻止命令注入 |
| `src/runtime/runner.ts:116,120,124-126` | 单行超 `65,536 B` 中止整场训练；脚本模式剥离 `checkpointPath` 致 `on_save` 永不实时触发；自定义 `stepRegex`/`lossRegex` 在宿主机解析导致不触发 `on_step` | 超长行截断并打标（不崩溃）；脚本模式经校验后允许实时 `on_save` 并在 `runner.ts` 内复用受限安全正则提取 `step/loss` 触发 `on_step` |
| `src/telemetry/safeRegex.ts:4,109` | 截断 `512` 字符、仅提 `step/totalSteps/loss`、无模板默认正则 | 放宽至 `2048` 字符；扩展提取 `lr`、`epoch`、`eta`、`speed`、`gradNorm`、`vram`；为内置模板提供默认安全正则 |
| `src/runtime/runner.ts:29-31` | `visible_line` 正则误删 `token=512` 等正常训练日志 | 收紧密钥正则（区分超参数字 `token=\d+` 与 `hf_...`/`sk-...`/`Bearer `/`api_key=...` 凭据） |
| `src/telemetry/diagnostics.ts` | 仅 6 码，不解析 `STELAXIS_ENV_ISSUE:*`；`runner.ts:174` 漏 `oomDetected` | 补齐环境错误码、产物扫描空输出、鉴权失败与网络断开等客观状态码与 `fact`（零指导词）；保留 `oomDetected` |
| `src/scriptMode/templateStore.ts:27-37` | 单个损坏模板 JSON 导致 `list()` 整体失败 | 隔离损坏模板并单独返回 `damagedTemplates[]` 供查看/删除 |

## 3. 6 节点钩子重构

1. **异步解耦**（`runner.ts:126`）：`on_step` 不再在 stdout 读取循环内同步 `wait()`（最长 `600s` 会堵死管道背压与训练进程）；改用有界异步队列（单并发最新优先或丢弃溢出并记 `hook_dropped`），`pre_install`/`pre_train`/`on_save`/`post_train` 明确标注同步/异步语义。
2. **步进跨度触发**（`hookRunner.ts:68`）：`step % everyNSteps` 改为记录 `last_fired_bucket = step // everyNSteps`，避免日志每 10 步上报时错过 `everyNSteps=15` 或 `100`。
3. **增强 `event.json`**（`hookRunner.ts:72-78`）：补入 `loss`、`lr`、`gradNorm`、`vramUsedGb`、`statePath`、`checkpointSha256`、`emaPath` 与 `artifacts[]`（`post_train`）。
4. **可调试输出**（`hookRunner.ts:85`、`runner.ts:47`）：禁止丢弃至 `DEVNULL`，改为捕获脱敏后的最近 `4 KiB` `stdout` / `stderr` 尾行回传日志与失败诊断。
5. **Windows 进程树与 Shell**：Windows 下使用 Job Object / `taskkill /T /F` 清理子进程树，支持 `language: 'python' | 'bash' | 'powershell'`（保持 `shutil.which("bash") or "bash"` 防 WSL `System32\bash.exe` 撞车）。
6. **持久化、可撤销授权**（`hookRunner.ts:24-36`）：当前 `ExecutionApprovals` 仅在内存 `Set<string>` 且绑定整个 `config` JSON（改 `steps` 也会让钩子授权失效）。改为落盘至 SQLite，按 **`sha256(hookScripts + installScript + launchCommand + postExportCommand + customOptimizerClass)`** 绑定，支持查看已授权清单与一键撤销；新增 `POST /hooks/test`（受限隔离目录干跑试跑，回传脱敏输出与耗时）。
7. **`post_train` 与 `DEBUG_TEMPLATE`**：支持在钩子配置显式勾选触发时机（`completed` / `paused` / `failed`）；调试模板明示「跳过 `installScript` 与全部钩子」。

## 4. 模型包热导入、原地升级与管理页

- **原地原子升级**：移除 `packStore.ts:37-40` 在升级流程上的 `noOverwrite()` 阻断；新增 `POST /model-packs/:id/upgrade`（保留引用关系，先暂存校验 → 弹出信任变更审查 → 原子切换 → 失败自动回滚旧版）。
- **损坏包显式列表**：`listModelPacks()` 额外返回 `damagedPacks[]`（含路径与客观错误原因），提供一键清理/重新导入入口。
- **扩展 Git 源与错误细分**（`packGit.ts:12,59-75`）：支持自定义 `https://` Git 托管域与 HuggingFace 仓库（保持 SSRF 守卫）；区分 `401/403`、`404`、`429` 与网络超时；统一 `review.sha256`（`packIdentity.ts`）与 `runtimePackSha256`（`bundle.ts:64`）是否含 `.md`/`LICENSE` 的口径并在 UI 明确说明。
- **引擎管理页**（`src/client.tsx`，挂载于 `设置 / 插件 → 训练引擎`）：维持简洁单页 + 折叠区（不堆嵌套侧栏与复杂向导），补齐：
  - 每行显示**信任状态徽章**（`已批准 / 待确认 / 内置 / 损坏`）、`family`、模态与默认显存；
  - `hasUpdate` 行提供 `升级` 按钮与 `latestRef` 提交链接；
  - 审查弹窗展示单文件 SHA-256 与可折叠代码预览，支持 `撤销信任`；
  - 内置包提供只读详情（README、组件明细、精度与默认选项）；
  - 底部折叠区管理「自定义脚本模板」（接通已有 `/script-templates` 路由）、「损坏包」与「已授权执行项」。
