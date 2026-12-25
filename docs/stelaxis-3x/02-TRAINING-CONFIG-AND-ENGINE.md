# 02 · 统一训练配置与自研训练引擎

本文档定义合并后的 `stelaxis.training-engine` 工程规格：包含统一配置 `StelaxisTrainConfig` v3、单组小预设模型、自研独立 Python 框架 `stelaxis_train`、可插拔模型包规范、自定义脚本执行器、6 节点钩子、遥测 v3、原子控制指令与零丢数据收尾事务。

> 硬约束：`stelaxis_train` 从零编写，不依赖 `ostris/ai-toolkit` 或 `kohya-ss/sd-scripts` 仓库；仅使用标准深度学习基础库（PyTorch、safetensors、einops、transformers/diffusers 基础权重加载与分词原语、accelerate 可选多卡封装、bitsandbytes/optimum-quanto 可选量化包）。

## 1. 插件目录结构（`plugins/training-engine/`）

```text
plugins/training-engine/
├── stelaxis.plugin.json          # category: training-engine, hiddenInSidebar: true, apiVersion: "3"
├── package.json
├── src/
│   ├── server.ts                 # 注册 TrainingEngine v3 与管理路由
│   ├── client.tsx                # 单页极简管理页（模型包列表+导入 / 当前引擎版本）
│   ├── config/
│   │   ├── schema.ts             # StelaxisTrainConfig v3 Zod Schema
│   │   ├── paramGroups.ts        # ParamGroupPreset 分类与校验
│   │   ├── validation.ts         # 硬拦截 vs 启动页客观风险项分离
│   │   ├── serializers.ts        # JSON / YAML / TOML 双向互转与语法校验
│   │   └── vramEstimator.ts      # 显存分解估算（含 Offload/Swap/量化/分布式）
│   ├── packs/
│   │   ├── manifest.ts           # pack.json Zod Schema
│   │   ├── packStore.ts          # 内置包 + 本地目录/.zip/Git 热导入与删除
│   │   └── packSecurity.ts       # 防软链/Zip-Slip/路径穿越/Git URL 校验
│   ├── scriptMode/
│   │   ├── builtinTemplates.ts   # 内置模板（Diffusers 入口 / Kohya 入口 / 调试模拟）
│   │   ├── templateStore.ts      # 自定义模板 CRUD
│   │   ├── envBuilder.ts         # STELAXIS_* 环境变量、占位符与脱敏预览
│   │   └── artifactScanner.ts    # 真实产出权重扫描（排除状态文件）
│   ├── hooks/
│   │   └── hookRunner.ts         # 6 节点脚本钩子安全校验与包装
│   ├── telemetry/
│   │   ├── parser.ts             # 唯一 __STELAXIS_TELEMETRY__ JSONL + 安全正则兜底
│   │   └── diagnostics.ts        # 纯客观故障分类（code / title / fact）
│   ├── control/
│   │   └── controlCommands.ts    # save_now / sample_now / pause / patch_params / graceful_stop
│   └── runtime/
│       ├── installScript.ts      # 云端安装与环境锁
│       ├── launchScript.ts       # 启动/恢复/冒烟脚本组装
│       └── security.ts           # shQuote / URL / Ref 校验
└── runtime/
    └── stelaxis_train/           # 独立 Python 训练框架
        ├── pyproject.toml
        ├── cli.py                # 入口：run / smoke / inspect
        ├── config.py             # Pydantic 配置解析与 Raw Override 合并
        ├── data/                 # 多数据集、正则图、分桶、增强、Latent/TE 缓存
        ├── networks/             # LoRA/LoCon/LoHa/LoKr/DoRA/OFT/BOFT/Full/块级缩放
        ├── optimizers/           # 优化器注册表与自定义 FQCN 动态加载
        ├── schedulers/           # 调度器与自定义分段曲线
        ├── losses/               # DDPM/FlowMatch/Timestep/Min-SNR/Huber/Noise Offset
        ├── memory/               # 量化、TE/Layer/CPU Offload、Blocks Swap、注意力后端
        ├── sampling/             # 中途采样与按需采样管线
        ├── checkpoints/          # 权重与完整训练状态保存/恢复、EMA、元数据
        ├── health/               # 梯度与权重健康度低开销采集
        ├── hooks/                # 6 节点钩子执行器（超时/失败策略/脱敏）
        ├── control/              # 原子控制文件轮询与安全应用
        ├── telemetry/            # __STELAXIS_TELEMETRY__ 线程安全输出
        ├── model_packs/          # BaseModelPack 协议与内置模型包目录
        └── trainer.py            # 主训练循环与信号处理
```

## 2. `StelaxisTrainConfig` v3 参数字典（12 大域）

所有字段均定义在 `src/config/schema.ts`（Zod 严格校验），不再拆分为 `ModelProfile` / `TrainingRecipe` / `extraConfig` 三套对象。`mode` 分为 `'engine'`（自研内核）与 `'script'`（自定义脚本）。

### 域 1：项目与模式（标签页：`基础`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `schemaVersion` | `3` | `3` | 固定版本号 |
| `mode` | `'engine' \| 'script'` | `'engine'` | 训练执行模式 |
| `jobName` | `string` | `'train_job'` | 输出文件前缀与任务标识（过滤路径字符） |
| `outputFormat` | `'safetensors' \| 'diffusers'` | `'safetensors'` | 权重导出格式 |
| `seed` | `number \| null` | `null` | 整数 `0..2147483647`，`null` 为随机 |
| `deterministic` | `boolean` | `false` | 启用确定性算子与环境锁 |
| `triggerWord` | `string` | `''` | 触发词（写入元数据及可选模板变量） |

### 域 2：模型与模型包（标签页：`基础`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `modelPackId` | `string` | 必填（`engine`） | 模型包唯一 ID |
| `modelOverridePath` | `string` | `''` | 主干权重仓库 ID 或本地/云端路径覆写 |
| `assets` | `AssetOverride[]` | `[]` | 逐角色覆盖：`transformer` / `unet` / `vae` / `text_encoder` / `text_encoder_2` / `auxiliary` |
| `packOptions` | `Record<string, unknown>` | `{}` | 模型包 `optionsSchema` 声明的专属字段 |

### 域 3：步数与周期（标签页：`基础`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `horizonMode` | `'steps' \| 'epochs'` | `'steps'` | 停止基准 |
| `steps` | `int >= 1` | `2000` | 总训练步数（`epochs` 模式下作为计算展示值） |
| `epochs` | `int >= 1` | `10` | 总轮数（`steps` 模式下作为计算展示值） |
| `batchSize` | `int >= 1` | `1` | 单步并行样本数 |
| `gradAccum` | `int >= 1` | `4` | 梯度累积步数（等效批量 = `batchSize × gradAccum × worldSize`） |
| `resumeStatePath` | `string` | `''` | 完整训练状态目录或 `.pt`/`.safetensors` 路径 |
| `initWeightsPath` | `string` | `''` | 仅加载初始适配器权重（不恢复步数与优化器状态） |

### 域 4：网络结构（标签页：`网络与数据`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `network.type` | `'lora' \| 'locon' \| 'loha' \| 'lokr' \| 'dora' \| 'oft' \| 'boft' \| 'full'` | `'lora'` | 微调结构 |
| `network.trainMain` | `boolean` | `true` | 是否训练主干（UNet / DiT） |
| `network.trainTextEncoder` | `boolean` | `false` | 是否训练文本编码器 |
| `network.trainTextEncoder2` | `boolean` | `false` | 是否训练第二文本编码器 |
| `network.linearDim` | `int >= 1` | `32` | 线性层维度（Rank） |
| `network.linearAlpha` | `number > 0` | `32` | 线性层缩放系数（独立于 Dim） |
| `network.convDim` | `int >= 0` | `0` | 卷积层维度（`0` 为不注入） |
| `network.convAlpha` | `number >= 0` | `0` | 卷积层缩放系数 |
| `network.networkDropout` | `0..1` | `0` | 网络输出丢弃率 |
| `network.rankDropout` | `0..1` | `0` | Rank 维度随机丢弃率 |
| `network.moduleDropout` | `0..1` | `0` | 模块级随机丢弃率 |
| `network.factor` | `int` | `-1` | LoKr 分解因子（`-1` 自动） |
| `network.includePatterns` | `string[]` | `[]` | 模块名正则白名单 |
| `network.excludePatterns` | `string[]` | `[]` | 模块名正则黑名单 |
| `network.blockWeights` | `Record<string, number>` | `{}` | 块/层名到权重缩放因子 |
| `network.blockDims` | `Record<string, number>` | `{}` | 块/层名到独立 Rank |
| `network.blockLrMultipliers` | `Record<string, number>` | `{}` | 块/层名到学习率倍率 |
| `network.freezeSchedule` | `{ pattern: string; unfreezeAtStep: number }[]` | `[]` | 指定步数前冻结对应参数，到达后解冻 |
| `network.extraArgs` | `Record<string, unknown>` | `{}` | 透传给网络构造器的任意键值 |

### 域 5：多数据集与分桶（标签页：`网络与数据`）

Step 1 仅勾选数据集清单，以下全部字段位于 Step 2「网络与数据」统一编辑：

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `datasets[]` | `DatasetItemConfig[]` | `[]` | 每项含 `id`、`localPath`、`isReg`（正则图）、`repeats`、`weight`、`resolution`（数组支持多分辨率）、`captionExt`（默认 `'txt'`）、`captionDropout`、`tokenDropout`、`shuffleTokens`、`keepTokens`、`flipAug`、`colorAug`、`randomCrop`、`alphaMask`、`tagFreqWeight` |
| `bucketing.enabled` | `boolean` | `true` | 是否启用长宽比分桶 |
| `bucketing.minRes` | `int` | `256` | 最小分桶边长 |
| `bucketing.maxRes` | `int` | `1536` | 最大分桶边长 |
| `bucketing.step` | `int` | `64` | 分桶对齐步长 |
| `bucketing.noUpscale` | `boolean` | `false` | 禁止放大低于目标边长的图片 |
| `caching.cacheLatents` | `boolean` | `true` | 预计算 Latent |
| `caching.cacheLatentsToDisk` | `boolean` | `true` | Latent 落盘缓存 |
| `caching.cacheTextEmbeddings` | `boolean` | `false` | 预计算文本嵌入并卸载编码器 |
| `caching.cacheDirOverride` | `string` | `''` | 独立共享缓存目录（支持跨任务复用） |

### 域 6：优化器与分层学习率（标签页：`优化与损失`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `optimizer.type` | `string` | `'adamw8bit'` | 内置支持 `adamw`、`adamw8bit`、`adam8bit`、`adafactor`、`prodigy`、`prodigy8bit`、`lion`、`lion8bit`、`came`、`ademamix8bit`、`automagic`、`dadapt_adam`、`dadapt_lion`、`adamw_schedulefree`、`prodigy_schedulefree` 及任意 `module.ClassName` FQCN |
| `optimizer.lr` | `number > 0` | `1e-4` | 主学习率 |
| `optimizer.unetLr` | `number \| null` | `null` | 主干独立学习率（`null` 跟随 `lr`） |
| `optimizer.textEncoderLr` | `number \| null` | `null` | TE1 独立学习率 |
| `optimizer.textEncoder2Lr` | `number \| null` | `null` | TE2 独立学习率 |
| `optimizer.loraPlusLrRatio` | `number \| null` | `null` | LoRA+ B/A 矩阵学习率比例 |
| `optimizer.weightDecay` | `number >= 0` | `0.01` | 权重衰减 |
| `optimizer.maxGradNorm` | `number >= 0` | `1.0` | 梯度裁剪阈值（`0` 关闭） |
| `optimizer.args` | `Record<string, unknown>` | `{}` | 任意透传构造参数（betas、eps、d_coef、safeguard_warmup、relative_step 等） |

### 域 7：学习率调度器（标签页：`优化与损失`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `scheduler.type` | `string` | `'constant'` | 支持 `constant`、`constant_with_warmup`、`linear`、`cosine`、`cosine_with_restarts`、`polynomial`、`inverse_sqrt`、`rex`、`piecewise` |
| `scheduler.warmupSteps` | `int >= 0` | `0` | 预热步数 |
| `scheduler.warmupRatio` | `0..1 \| null` | `null` | 预热比例（设置后优先于 `warmupSteps`） |
| `scheduler.numCycles` | `number > 0` | `1` | 余弦重启周期数 |
| `scheduler.power` | `number > 0` | `1.0` | 多项式衰减幂次 |
| `scheduler.minLrRatio` | `0..1` | `0` | 最低学习率相对倍率 |
| `scheduler.piecewisePoints` | `{ step: number; lrMultiplier: number }[]` | `[]` | `piecewise` 模式自定义分段锚点 |
| `scheduler.args` | `Record<string, unknown>` | `{}` | 任意透传调度器参数 |

### 域 8：扩散 / FlowMatch / 损失函数（标签页：`优化与损失`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `diffusion.noiseScheduler` | `'ddpm' \| 'flowmatch' \| 'euler' \| 'dpm' \| string` | 由模型包决定 | 噪声调度器 |
| `diffusion.timestepSampling` | `'uniform' \| 'sigmoid' \| 'shift' \| 'flux_shift' \| 'weighted' \| 'linear' \| 'sigma' \| 'truncated_logit_normal' \| 'lognorm_blend'` | `'uniform'` | 时间步采样分布 |
| `diffusion.discreteFlowShift` | `number` | `3.1582` | FlowMatch 偏移因子 |
| `diffusion.weightingScheme` | `string` | `'none'` | 时间步加权方案 |
| `diffusion.minSnrGamma` | `number \| null` | `null` | Min-SNR 权重截断值 |
| `diffusion.noiseOffset` | `number` | `0` | 噪声偏移量 |
| `diffusion.multiresNoiseIterations` | `int >= 0` | `0` | 多分辨率噪声层数 |
| `diffusion.multiresNoiseDiscount` | `number` | `0.3` | 多分辨率噪声衰减 |
| `diffusion.ipNoiseGamma` | `number` | `0` | 输入扰动噪声系数 |
| `diffusion.vParameterization` | `boolean` | `false` | V-Prediction 目标 |
| `diffusion.zeroTerminalSnr` | `boolean` | `false` | 零终端信噪比 |
| `diffusion.lossType` | `'l2' \| 'l1' \| 'huber' \| 'smooth_l1'` | `'l2'` | 基础损失函数 |
| `diffusion.huberC` | `number` | `0.1` | Huber 阈值 |
| `diffusion.huberSchedule` | `'constant' \| 'snr' \| 'exponential'` | `'snr'` | Huber 动态调度 |
| `diffusion.debiasedEstimation` | `boolean` | `false` | 去偏估计损失 |
| `diffusion.scaleVPredLoss` | `boolean` | `false` | 按噪声预测缩放 V-Pred 损失 |
| `diffusion.distilledGuidanceScale` | `number \| null` | `null` | 蒸馏模型引导强度 |

### 域 9：显存、精度与分布式性能（标签页：`显存与速度`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `runtime.mixedPrecision` | `'bf16' \| 'fp16' \| 'fp32'` | `'bf16'` | 计算精度 |
| `runtime.savePrecision` | `'bf16' \| 'fp16' \| 'fp32' \| 'fp8'` | `'bf16'` | 落盘权重精度 |
| `runtime.quantizeMode` | `string` | `'qfloat8'` | `'none'` / `'qfloat8'` / `'fp8'` / `'nf4'` / `'int8'` 及任意自定义值 |
| `runtime.quantizeGranularity` | `'tensor' \| 'row' \| 'channel'` | `'tensor'` | 量化粒度 |
| `runtime.quantizeTextEncoder` | `boolean` | `false` | 是否量化文本编码器 |
| `runtime.gradientCheckpointing` | `boolean` | `true` | 梯度检查点 |
| `runtime.blocksToSwap` | `int >= 0` | `0` | 交换到 CPU 内存的块数 |
| `runtime.cpuOffload` | `boolean` | `false` | 参数/优化器 CPU Offload |
| `runtime.layerOffload` | `boolean` | `false` | 逐层异步卸载 |
| `runtime.attentionBackend` | `'sdpa' \| 'flash' \| 'sage' \| 'xformers' \| 'math'` | `'sdpa'` | 注意力实现 |
| `runtime.allowTf32` | `boolean` | `true` | 允许 TF32 矩阵加速 |
| `runtime.torchCompile` | `boolean` | `false` | 启用 `torch.compile` |
| `runtime.vaeTiling` | `boolean` | `false` | VAE 分块编解码 |
| `runtime.vaeSlicing` | `boolean` | `false` | VAE 切片编解码 |
| `runtime.distributedMode` | `'single' \| 'ddp' \| 'fsdp' \| 'deepspeed'` | `'single'` | 多卡策略 |
| `runtime.numProcesses` | `int >= 1` | `1` | 并行进程数 |
| `runtime.distributedArgs` | `Record<string, unknown>` | `{}` | 透传分布式配置 |

### 域 10：采样预览（标签页：`采样与保存`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `sampling.enabled` | `boolean` | `false` | 是否开启定时采样 |
| `sampling.intervalUnit` | `'steps' \| 'epochs'` | `'steps'` | 间隔单位 |
| `sampling.every` | `int >= 1` | `500` | 采样间隔 |
| `sampling.sampler` | `string` | 由模型包决定 | 采样器名 |
| `sampling.steps` | `int >= 1` | `20` | 推理步数 |
| `sampling.guidanceScale` | `number >= 0` | `4.0` | CFG 引导强度 |
| `sampling.width` / `height` | `int >= 64` | `1024` / `1024` | 预览图宽高（独立于训练分辨率） |
| `sampling.seed` | `number \| null` | `42` | 固定种子 |
| `sampling.walkSeed` | `boolean` | `false` | 每条提示词递增种子 |
| `sampling.useEma` | `boolean` | `false` | 采样时使用 EMA 权重 |
| `sampling.prompts` | `string[]` | `[]` | 正面提示词列表 |
| `sampling.negativePrompt` | `string` | `''` | 负面提示词 |

### 域 11：保存、EMA 与元数据（标签页：`采样与保存`）

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `saving.saveEverySteps` | `int >= 0` | `250` | 按步保存间隔（`0` 关闭） |
| `saving.saveEveryEpochs` | `int >= 0` | `0` | 按轮保存间隔（`0` 关闭） |
| `saving.maxSavesToKeep` | `int >= 0` | `4` | 滚动保留上限（`0` 全留） |
| `saving.saveState` | `boolean` | `true` | 同步保存优化器/调度器/RNG 完整断点状态 |
| `saving.saveStateOnEnd` | `boolean` | `true` | 训练结束保留最终状态 |
| `saving.ema.enabled` | `boolean` | `false` | 启用 EMA 平滑 |
| `saving.ema.decay` | `0..1` | `0.99` | EMA 衰减系数 |
| `saving.metadata` | `Record<string, string>` | `{}` | 写入 `.safetensors` 头部的自定义键值对 |
| `saving.embedTagFrequency` | `boolean` | `true` | 写入标注词频统计 |
| `saving.postExportCommand` | `string` | `''` | 可选导出/转换后置命令 |

### 域 12：钩子、自定义脚本与原始覆盖（标签页：`脚本钩子` / `代码视图`）

- `hooks`：6 节点数组，每项含 `{ stage: 'pre_install' | 'pre_train' | 'on_step' | 'on_save' | 'on_sample' | 'post_train', language: 'bash' | 'python', script: string, timeoutSec: number, onError: 'warn' | 'abort', everyNSteps?: number }`。
- `scriptMode`（`mode === 'script'` 时生效）：`{ templateId?: string, installScript: string, launchCommand: string, env: Record<string, string>, configFile?: { filename: string, format: 'json' | 'yaml' | 'toml', content: string }, stepRegex?: string, lossRegex?: string }`。
- `extraArgs`：`string[]`（任意额外参数项）。
- `rawOverride`：`{ locked: boolean, format: 'json' | 'yaml' | 'toml', content: string }`（`locked === true` 时直接使用该原始配置下发；在 `mode === 'script'` 下该字段映射到 `scriptMode.configFile` 的内容与锁定状态）。

### 客观校验分级

| 级别 | 触发条件 | 行为 |
| :--- | :--- | :--- |
| 硬拦截 | JSON/YAML/TOML 语法错、必填项空、非正数值（`lr<=0` / `steps<=0`）、路径穿越、非法命令字符、非法 URL、密钥字段明文硬编码 | 禁止启动，返回具体字段与错误原因 |
| 启动页客观风险（非阻断） | 估算显存超当前显卡容量、T4 使用 `bf16`、非模型包常用分辨率/量化模式、未开启 `saveState` 但启用了暂停/接力、钩子超时过长 | 第 2 步静默无提示；第 4 步逐条列出客观事实，点击启动弹 `确认继续启动` 二次确认 |

## 3. 整套预设与单组小预设

```ts
export const FullTrainPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(48),
  mode: z.enum(['engine', 'script']),
  modelPackId: z.string().optional(),
  defaultHardware: z.string().optional(),
  config: z.record(z.unknown()), // StelaxisTrainConfig v3（不含 datasets 本地路径）
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export const ParamGroupPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(48),
  group: z.enum(['basic', 'network_data', 'optim_loss', 'memory_speed', 'sample_save', 'hooks']),
  patch: z.record(z.unknown()),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
```

- `FullTrainPreset` 保存与套用时保留当前已选 `datasets`，允许导出/导入 `.json`。
- `ParamGroupPreset` 保存时自动记录当前所在标签页 `group`；跨模型套用时直接按字段合并进当前草稿，并触发 3 秒 `已套用 · 撤销` 提示；不修改 `datasets` 与 `mode`。

## 4. 插件式模型包规范（`BaseModelPack`）

### 4.1 目录结构与 `pack.json`

```text
<pack-id>/
├── pack.json         # Zod 校验元数据（id/version/family/modality/assets/vram/defaults/optionsSchema）
├── adapter.py        # 实现 BaseModelPack 子类
└── README.md
```

- `pack.json` 关键字段：`id`、`name`、`version`、`modality`（`'image' | 'video' | 'edit'`）、`defaultHardware`（`GpuTier`）、`vram`（`baseModelGb`、`quantizedModelGb`、`teOffloadSavingGb`、`perBatch1024Gb`、`rank32OverheadGb`、`minVramGb`、`targetVramGb`）、`assets[]`（含 `role`/`sourceType`/`repoOrUrl`/`requiresAuth`/`approxBytes`）、`defaults`、`optionsSchema`、`estimatedSecPerStepL4`、`entryModule`。
- **热导入通道**：内置目录（`runtime/stelaxis_train/model_packs/builtin/`）+ 用户目录（`data/plugin-data/stelaxis.training-engine/model-packs/`），支持本地文件夹、`.zip` 与 HTTPS Git 仓库导入；导入完成发射 `train.model_pack.changed`，无需重启客户端。
- **安全检查**：拒绝符号链接、`..` 穿越、超过 100 MiB 的压缩包、重复覆盖内置包 ID、非 HTTPS Git 地址；删除前查询资源引用保护表。

### 4.2 `BaseModelPack` Python 接口

```python
class BaseModelPack(ABC):
    pack_id: str
    modality: Literal["image", "video", "edit"]

    @abstractmethod
    def load_components(self, asset_paths: dict[str, str], cfg: TrainConfig) -> ModelComponents: ...
    @abstractmethod
    def encode_latents(self, batch: MediaBatch, components: ModelComponents) -> Tensor: ...
    @abstractmethod
    def encode_text(self, captions: list[str], components: ModelComponents) -> TextCond: ...
    @abstractmethod
    def compute_loss(self, latents: Tensor, cond: TextCond, batch: MediaBatch, components: ModelComponents, cfg: TrainConfig) -> Tensor: ...
    @abstractmethod
    def target_linear_modules(self, components: ModelComponents) -> list[str]: ...
    @abstractmethod
    def save_adapter(self, state: dict[str, Tensor], path: str, cfg: TrainConfig) -> None: ...
    @abstractmethod
    def generate_sample(self, prompt: str, components: ModelComponents, sample_cfg: SamplingConfig) -> ImageOrVideo: ...
```

### 4.3 参考 `ai-toolkit` 的模型包适配清单与交付批次

以下清单按分类与依赖复杂度拆分，开发者按批次并行认领实现（每个包独立目录、独立单元测试）：

| 批次 | 模态 | 模型包 ID 列表 |
| :---: | :--- | :--- |
| **W1** | 生图主力 | `sd15`、`sdxl`、`anima`、`moss_image`、`flux1_dev`、`flux1_schnell` |
| **W2** | 生图扩展 | `flux2_dev`、`flux2_klein_4b`、`flux2_klein_9b`、`flux3_klein`、`flex1`、`flex2`、`chroma`、`lumina2` |
| **W3** | 新一代生图 | `qwen_image`、`qwen_image_2512`、`qwen_image_21`、`qwen_image_21_turbo`、`z_image`、`z_image_turbo`、`z_image_deturbo`、`z_image_l2p`、`hidream_i1`、`hidream_o1`、`omnigen2`、`ming_image`、`iris_3b`、`krea2`、`mage_flow`、`ernie_image`、`nucleus_image` |
| **W4** | 修图 / 编辑 | `flux1_kontext`、`qwen_image_edit`、`qwen_image_edit_2509`、`qwen_image_edit_2511`、`hidream_e1`、`hidream_e11`、`mage_flow_edit` |
| **W5** | 视频模型 | `wan21_t2v`、`wan21_i2v`、`wan22_5b`、`wan22_14b`、`wan22_14b_i2v`、`ltx2`、`ltx23`、`ltx25`、`minimax_h3_fl2va`、`minimax_h3_ref2va` |

## 5. 自定义脚本模式执行器

- 内置 3 套模板：`diffusers-entrypoint`、`kohya-entrypoint`、`python-debug-sim`（模拟调试仅写 `$STELAXIS_RUN_DIR/.stelaxis-debug-sim`，不写正式产物目录）。
- 环境变量注入：`STELAXIS_RUN_ID`、`STELAXIS_JOB_NAME`、`STELAXIS_DATASET_DIR`、`STELAXIS_OUTPUT_DIR`、`STELAXIS_MODELS_DIR`、`STELAXIS_TRIGGER_WORD`、`STELAXIS_STEPS`、`STELAXIS_LR`、`STELAXIS_RANK`、`STELAXIS_RESOLUTION`、`STELAXIS_RESUME_PATH`、`STELAXIS_CONFIG_FILE`、`STELAXIS_CONTROL_DIR`、`STELAXIS_GRACEFUL_STOP_FILE`。
- 预览接口 `POST /api/plugins/stelaxis.training-engine/script-env-preview` 对所有敏感键返回 `__REDACTED__`。
- 支持随任务上传 1 份 `json` / `yaml` / `toml` 配置文件，落盘于 `$STELAXIS_RUN_DIR/user_config.<ext>`。
- **真实权重扫描**：子进程退出码为 `0` 后扫描 `$STELAXIS_OUTPUT_DIR`，仅认定本轮新创建且非空的权重文件（`.safetensors` / `.ckpt` / `.pt` / 标准适配器目录），排除优化器、调度器、RNG 与 `state/` 目录；无真实产出时标记交付失败并禁止自动停卡。

## 6. 遥测、梯度健康度与双向控制协议

### 6.1 上行遥测 `__STELAXIS_TELEMETRY__`（JSONL v3）

每行上限 `64 KiB`，严禁原型污染键，支持以下字段：

```json
{
  "step": 250,
  "totalSteps": 2000,
  "epoch": 2,
  "loss": 0.0412,
  "lr": 0.0001,
  "lrMap": { "main": 0.0001, "te1": 0.00002 },
  "vramUsedGb": 18.4,
  "gpuUtilPct": 96,
  "speedText": "3.2s/it",
  "etaSec": 5600,
  "gradNorm": 0.48,
  "layerHealth": {
    "status": "normal",
    "maxUpdateRatio": 0.0042,
    "minUpdateRatio": 0.00008,
    "zeroGradLayers": 0,
    "explodedLayers": 0,
    "topLayers": [{ "name": "blocks.12.attn", "gradNorm": 0.09, "updateRatio": 0.0042 }]
  },
  "checkpointPath": "/content/runs/r1/output/job_step250.safetensors",
  "samplePath": "/content/runs/r1/output/samples/step_250_0.png",
  "paused": false,
  "paramPatched": { "lr": 0.00008 },
  "oomDetected": false
}
```

- **梯度与权重健康度低开销采集**：默认每 `25` 步（及每次 `save` 前）计算各受训模块梯度 L2 范数与更新比 `||ΔW|| / (||W|| + 1e-8)`，仅汇总 Top 12 异常/活跃层，额外步耗时控制在 `< 2%`。
- 判定规则：连续 `3` 步 `loss` 非有限 → `NAN_LOSS`；`gradNorm > 10.0` 或层内出现 Inf/NaN → `GRAD_EXPLODE`；受训层连续 `50` 步更新比 `< 1e-7` → `GRAD_ZERO`；训练损失持续下降且验证/相邻步差值异常发散 → `OVERFIT_SIGNAL`。仅推送客观指标与事实文案。

### 6.2 下行原子控制文件协议

控制目录：`/content/runs/<runId>/control/`。宿主通过「写 `<cmd>.tmp` → `mv` 为 `<cmd>.json`」原子投放，Python 循环在每个优化步边界读取并移至 `processed/` 后回执遥测事件：

| 文件名 | 载荷 | Python 行为 |
| :--- | :--- | :--- |
| `save_now.json` | `{ "requestId": "..." }` | 立即落盘一次权重（及状态，若 `saveState=true`），不中断训练 |
| `sample_now.json` | `{ "requestId": "...", "prompt": "...", "steps": 20, "guidanceScale": 4, "width": 1024, "height": 1024 }` | 在当前步边界执行一次推理采样并回传 `samplePath` |
| `patch_params.json` | `{ "requestId": "...", "lr"?: number, "saveEverySteps"?: number, "samplePrompts"?: string[] }` | 仅允许在线修改白名单参数（`lr` / `unetLr` / `textEncoderLr` / `saveEverySteps` / `samplePrompts`），生效后回报 `paramPatched` |
| `pause.json` | `{ "requestId": "..." }` | 强制保存完整断点状态（`save_state`），等待刷盘校验后退出码 `75`，标记 `RunStatus = 'paused'`；执行通道带 `ignoreCancel: true` |
| `graceful_stop.json` | `{ "requestId": "..." }` | 保存当前步权重与状态后退出码 `0`；超时 90s 后 `TERM` → 5s → `KILL`，执行通道带 `ignoreCancel: true` |

### 6.3 零丢数据收尾状态机

```mermaid
flowchart TD
    END["完成总步数 / 优雅早停 / 暂停"] --> DRAIN["排干后台 Checkpoint 同步队列"]
    DRAIN --> PACK["汇总权重 + train.log + 采样图 + SHA-256 清单"]
    PACK --> DL["分片下载至本机 .part 目录 + 逐文件核验 SHA-256"]
    DL --> OK{"100% 校验通过?"}
    OK -- 否 --> HOLD["deliveryVerified = false · 严禁自动停卡 · 告警人工处理"]
    OK -- 是 --> COMMIT["原子移入正式目录 + 写脱敏 run_manifest.json"]
    COMMIT --> ARCH["触发 storage-cloud 归档（本机/可选云盘/可选 ComfyUI）"]
    ARCH --> EMIT["发射 train.artifact.delivered"]
    EMIT --> STOP{"shouldAutoStopAfterFinish()?"}
    STOP -- 是 --> REL["释放云卡"]
    STOP -- 否 --> KEEP["保留会话"]
```

- `shouldAutoStopAfterFinish()` 仅当 `autoStopOnFinish && !reusedSession && !isProtectedG4 && deliveryVerified && archivedAllRequiredTargets` 全为 `true` 时返回 `true`。
- `pause` 释放云卡前同样必须校验断点状态文件已同步回本机且 SHA-256 匹配，否则保留会话并报错。

## 7. 6 节点生命周期钩子

支持节点：`pre_install`、`pre_train`、`on_step`（默认 `everyNSteps: 100`，最小 `1`，仅 `step % everyNSteps === 0` 时触发以避免拖慢每步吞吐）、`on_save`、`on_sample`、`post_train`。
- 钩子以独立子进程运行，继承脱敏环境变量与当前事件 JSON 文件路径 `STELAXIS_HOOK_EVENT_FILE`。
- 单次执行受 `timeoutSec`（默认 `120`，上限 `600`）约束；超时发送 `TERM` 并在 3s 后 `KILL`。
- `onError = 'warn'` 记录日志并继续；`onError = 'abort'` 触发优雅保存后终止任务。

## 8. 服务端 HTTP 路由（`/api/plugins/stelaxis.training-engine/*`）

- `GET /version`：引擎版本、运行时要求与提交哈希
- `GET /model-packs`、`POST /model-packs/import`、`DELETE /model-packs/:id`、`GET /model-packs/check-updates`
- `GET /script-templates`、`POST /script-templates`、`DELETE /script-templates/:id`、`POST /script-env-preview`
- `POST /validate`（硬拦截与客观风险项分离）、`POST /estimate`（显存与耗时分解）
- `POST /serialize`（`StelaxisTrainConfig` → JSON/YAML/TOML）、`POST /parse-raw`（原始配置语法校验与回析）
