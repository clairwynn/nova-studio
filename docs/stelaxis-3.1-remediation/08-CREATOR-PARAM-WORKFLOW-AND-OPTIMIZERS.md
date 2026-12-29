# 08 · 创作者参数工作流、「核心」页签与全量优化器规范

本文档基于真实创作者日常 **MOSS Image LoRA 30 行参数表（脱敏样本）** 与当前 `plugins/trainer-studio/src/workbench/*`、`plugins/training-engine/src/config/trainFields.ts` 逐项对照，重构第 2 步日常调参体验、优化器自由度与纯文本参数表导入。

## 1. 创作者 30 行日常参数逐行对照（痛点定位）

样本参数表（脱敏）：

```text
模型: moss_image_base_bf16.safetensors       | 文本编码器: qwen3.5_9b_bf16.safetensors
VAE: flux2-vae.safetensors                 | 学习率调度: constant / warmup: 0
学习率: 1E-4 / weight_decay: 1e-5          | 优化器: Automagic3 (min_lr: 1e-5, max_lr: 1e-3)
训练分辨率: 1024 / 多分辨率分桶: 开启 / 步长: 16
网络维度 dim: 32 / alpha: 16               | 步数: 4000 / 500 步一轮 (saveEverySteps)
混合精度: bf16 / LoRA 精度: fp32           | 训练文本编码器: 关闭
Latent 缓存: 开启 / 文本编码器缓存: 开启     | Batch Size: 2 / 梯度累积: 1
梯度检查点: 关闭 / 注意力加速: sdpa         | 数据加载线程: 4
EMA: 关闭 / Min-SNR: 关闭                  | 任务名: moss画风lora
```

| # | 样本参数 | 3.0.0 现状与错误 | 3.1 目标设计 |
| :---: | :--- | :--- | :--- |
| 1 | `模型: moss_image_base_bf16.safetensors` | 无模型下拉、无文件名与精度显示（`ModelBinding.tsx` 仅手填本机路径） | 三源统一模型选择器 + 预期文件名 + 精度徽章（详见 [10](./10-CLOUD-MODEL-SELECTION-AND-TRANSFERS.md)） |
| 2 | `文本编码器: qwen3.5_9b_bf16.safetensors` | `moss_image/pack.json` 仅写单个 `repo`，分组件不知具体文件名与精度 | `pack.json` 补齐角色预期文件名、架构、精度徽章与体积，并支持 `safetensors` 头文件自动识别 |
| 3 | `VAE: flux2-vae.safetensors` | 同上 | 同上 |
| 4 | `优化器: Automagic3` | `trainFields.ts:51-53` 仅有 `automagic`，**无 `automagic3`**，漏掉 `adam`/`sgd` | 扩充全量优化器目录（见 §3） |
| 5 | `min_lr: 1e-5`、`max_lr: 1e-3` | 仅一个裸 `optimizer.args` JSON 文本框，切任何优化器都无专属表单 | 按优化器动态渲染专属参数表单（见 §3） |
| 6 | `1E-4`、`1e-5`、`1e-3` | `inputMode="decimal"` 隐藏 `e`/`-`，无小数等效换算与行内校验 | 支持完整科学计数法输入，实时在输入框旁灰字显示 `= 0.0001` 与范围提示 |
| 7 | `constant` + `warmup: 0` | 选 `constant` 后仍亮着 `warmup`/`numCycles`/`power`/`minLrRatio`，且 Python 静默将 `warmup` 归零 | `constant` 明确置灰并注明「无预热（若需预热选择 `constant_with_warmup`）」 |
| 8 | `训练分辨率 1024` | 散落在第 1 步、`网络与数据 → 数据与增强`、`分桶` 3 处 | 「核心」页签提供唯一全局主分辨率（常用档 `512/768/1024/1280/1536` + 自定义），联动分桶上限并保留逐专辑覆盖 |
| 9 | `步数 4000` + `500 步一轮` | 步数在「基础」页，保存间隔藏在第 5 页「采样与保存」，不计算总份数与等效 Epoch | 「核心」页签相邻摆放，实时计算 **`共保存 8 份 · 有效批大小 2 · 约合 N Epoch`** |
| 10 | `混合精度: bf16` + `LoRA 精度: fp32` | **缺失 `loraPrecision` 字段**（只有 `mixedPrecision` 与 `savePrecision`） | 新增 `runtime.loraPrecision`（`fp32 / bf16 / fp16`，默认 `fp32`） |
| 11 | `Latent 缓存` + `文本编码器缓存` | 缺独立 `cacheTextEmbeddingsToDisk`，且底层整批 key 几乎全未命中 | 拆双磁盘开关 + 明确显示「完成后卸载 VAE/TE」真实显存收益 |
| 12 | `数据加载线程: 4` | **彻底缺失 `numWorkers` / `pinMemory` / `prefetchFactor`** | 新增至 `RuntimeSchema` 并放在「核心」与「显存与速度」 |
| 13 | `Batch 2 / 梯度累积 1 / 梯度检查点关 / sdpa` | 分散在 3 个页签，**第 2 步无实时显存条** | 集中放「核心」页签，第 2 步顶栏**吸顶实时显示 `VramBudgetBar`** |
| 14 | `EMA: 关闭`、`Min-SNR: 关闭` | `Min-SNR` 靠清空 `nullable` 表达关闭；`EMA` 关着时衰减率仍可编 | 二者均改显式 `Switch` 开关；关闭时条件禁用子字段，并注明当前调度器是否适用 |
| 15 | `dim: 32` + `alpha: 16` | 不显示缩放比；无效 `convDim`/`convAlpha` 照常亮着 | 实时显示 **`缩放比 α/r = 0.50`**；按网络结构与 `pack` 能力条件禁用无效字段 |
| 16 | 30 行日常参数横跨 5 页签 | 来回切换 5 个页签才能填完单次常规 LoRA | 新增第 1 个 **「核心」** 首屏页签一屏填完，后 6 个分类页签保留完整自由度（仍无搜索框） |

## 2. 第 2 步「核心」首屏页签结构（严守红线）

```mermaid
flowchart TD
    TOP["吸顶条：模式切换（训练引擎/自定义脚本） | 预设（双栏） | 代码视图 | 粘贴导入 | 实时预计显存条"]
    TABS["页签栏：[ 核心 ] | 基础 | 网络与数据 | 优化与损失 | 显存与速度 | 采样与保存 | 钩子"]
    C1["1. 项目与模型：任务名 / 触发词 / 三源模型选择器 + 主干·TE·VAE 精度徽章与体积"]
    C2["2. 尺寸与长度：全局分辨率 + 分桶开关/步长 | 总步数或轮数 + 保存间隔（实时：份数 / 有效批 / 等效 Epoch）"]
    C3["3. 网络与精度：网络类型 / dim / alpha（实时 α/r） / 训练 TE | 混合精度 / LoRA 精度 / 注意力后端"]
    C4["4. 优化与调度：优化器全量下拉 + 动态专属参数表单 | 调度曲线 / warmup / weight_decay"]
    C5["5. 吞吐与显存：Batch / 梯度累积 / 梯度检查点 / Latent 缓存 / TE 缓存 / numWorkers"]
    C6["6. 常用开关：EMA 显式开关 / Min-SNR 显式开关 / 定时采样简版开关"]
    TOP --> TABS --> C1 --> C2 --> C3 --> C4 --> C5 --> C6
```

- 保持零搜索框、零黄色警告横幅、零自动修复按钮、零嵌套左侧栏；「核心」页签中的控件与后 6 个分类页签**双向实时绑定同一份 `StelaxisTrainConfig` 状态**（绝不维护两套重复数据）。

## 3. 全量优化器目录与动态参数表单契约

每个优化器在 `plugins/training-engine/src/config/optimizerRegistry.ts` 注册一份元数据描述符，同时驱动 Zod 校验、前端动态表单（替代裸 JSON，底部保留折叠「附加参数 JSON」供极客传冷门键）、与 Python `optimizers/__init__.py` 实例化：

| 分组 | 优化器 ID | 默认 `lr` 提示 | 专属动态表单字段 | 依赖与回退 |
| :--- | :--- | :---: | :--- | :--- |
| **自适应调率** | `automagic3`（新增） | `1e-4` | `min_lr`、`max_lr`、`lr_bump`、`clip_threshold`、`decay_rate`、`beta2`、`use_stochastic_rounding` | 内置纯 PyTorch（基于 `Automagic` 演进，支持乘法调度与偏差修正） |
| **自适应调率** | `automagic2`（新增） / `automagic` | `1e-4` | `min_lr`、`max_lr`、`lr_bump`、`clip_threshold`、`decay_rate`、`beta2` | 内置纯 PyTorch |
| **自适应调率** | `prodigy` / `prodigy8bit` / `prodigy_schedulefree` | `1.0` | `d0`、`d_coef`、`safeguard_warmup`、`use_bias_correction`、`slice_p`、`betas`、`eps` | `prodigyopt` / 内置 / `prodigyplus`（缺包显式报错提示） |
| **自适应调率** | `dadapt_adam` / `dadapt_lion` / `dadapt_adagrad`（新增） | `1.0` | `betas`、`eps`、`growth_rate`、`d0`、`decouple` | `dadaptation` |
| **经典一阶** | `adamw` / `adam`（补齐 TS）/ `sgd`（补齐 TS）/ `radam`（新增）/ `rmsprop`（新增） | `1e-4` | `betas`/`eps`/`amsgrad`（Adam 系）；`momentum`/`nesterov`/`dampening`（SGD）；`alpha`/`momentum`（RMSprop） | PyTorch 内置 |
| **8 位省显存** | `adamw8bit` / `adam8bit` / `lion8bit` / `ademamix8bit` | `1e-4` | `betas`、`eps`、`min_8bit_size`、`block_wise`（`ademamix` 补 `alpha`/`beta3`） | `bitsandbytes`（非 CUDA 明确拦截并提示切 `adamw`） |
| **内存分解/符号** | `adafactor` / `came` / `lion` / `ademamix`（新增） | `1e-4` / `3e-5` | `scale_parameter`/`relative_step`/`warmup_init`/`clip_threshold`（Adafactor）；`betas`/`eps`（CAME/Lion）；`alpha`/`beta3`（AdEMAMix） | PyTorch / 内置（`adafactor` 缺 `torch.optim.Adafactor` 时内置回退） |
| **免调度/二阶近似** | `adamw_schedulefree` / `muon`（新增）/ `soap`（新增）/ `cautious_adamw`（新增）/ `adopt`（新增）/ `sophia`（新增）/ `compass`（新增）/ `ranger`（新增） | 按算法标定 | 按各算法注册表动态生成（`muon`: `momentum`/`ns_steps`；`soap`: `precondition_frequency`/`shampoo_beta`；`sophia`: `rho`/`k`；`schedulefree`: `warmup_steps`/`r`） | 内置轻量实现或可选外部包，缺失时灰显并注明所需包名 |
| **自定义类** | `module.ClassName` | 自由输入 | 折叠 JSON 参数区 + 白名单与执行授权核验 | 宿主审批后放行 |

## 4. 纯文本参数表一键粘贴导入

顶部工具栏新增 `粘贴导入`（小弹窗，非搜索框）：
- 支持直接粘贴 **中文/英文 `key: value`**、**`KEY=VALUE`**、**`YAML`**、**`TOML`**；
- 内置受控别名词典（例：`模型`/`model` → 定位模型搜索或匹配、`文本编码器`/`te`、`vae`、`学习率调度`/`scheduler`、`学习率`/`lr`、`优化器`/`optimizer`、`网络维度`/`dim`/`rank`、`网络 alpha`/`alpha`、`步数`/`steps`、`混合精度`/`mixed_precision`、`lora精度`/`lora_precision`、`训练分辨率`/`resolution`、`分桶步长`/`bucket_step`、`数据加载线程`/`num_workers`、`latent缓存`、`文本编码器缓存`、`min_lr`/`max_lr` 归入 `optimizer.args`）；
- **安全与预览**：解析后弹出字段级预览（列出「已映射变更」与「未识别行」，**绝不静默丢弃**）；永不写入任何密钥或突破 `rawOverride.locked`（源码锁定时阻断导入）。
