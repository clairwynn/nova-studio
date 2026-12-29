# 03 · 训练引擎 Python 内核与数学/性能整改

本文档覆盖 `plugins/training-engine/src/config/` 与 `plugins/training-engine/runtime/stelaxis_train/`。

## 1. 12 大域配置 vs 实际运行时消费对照（现状核查）

| 配置域 | 实际已贯通 | 空转 / 忽略 / 不可达 / 仅脚本生效（须修复或诚实化） |
| :--- | :--- | :--- |
| 1. `shared` | `jobName`、`outputFormat`、`seed`、`deterministic`、`triggerWord`、`horizonMode`、`steps`、`epochs`、`batchSize`、`gradAccum`、`resumeStatePath`、`initWeightsPath` | `extraArgs`（`schema.ts:132`）在 `engine` 模式进 `config.json` 但 Python 从不读取（仅 `script` 模式生效）；`hooks` 由 `_stelaxis_host.py` 托管 |
| 2. `datasets[]` | `repeats`、`weight`、`resolution`、`captionExt`、`captionDropout`、`tokenDropout`、`shuffleTokens`、`keepTokens`、`flipAug`、`colorAug`、`randomCrop`、`alphaMask`、`tagFreqWeight` | `isReg` 未影响 `base.py:105-114` `compute_loss`（无独立正则损失权重）；`index.py:14` 仅扫图片，无 `video`/`edit` 数据管线 |
| 3. `modelPack` / `assets` / `packOptions` | `modelPackId`、`maxTextLength`、`vaeLatentMode` | `manifest.ts:53-54` 的 `optionsSchema`/`defaults` 为无校验 `z.record(z.unknown())`；`validation.ts:44,47` 对非 3 个内置 ID 的自定义包跳过 `nativeChecks` |
| 4. `network` | `lora`、`loha`、`lokr`、`dora`、`oft`、`boft`、`full`、`block*`、`freezeSchedule` | `locon` 是 `lora` 别名（`networks/__init__.py:156`）且 `base.py:86-90` 只收 `nn.Linear`，`convDim`/`convAlpha` 无效；`trainTextEncoder2` 对内置包禁用；`blockLrMultipliers: 0` 直接剔除层而非冻结；`includePatterns`/`excludePatterns`/`freezeSchedule` 无 ReDoS 防护 |
| 5. `bucketing` | `enabled`、`minRes`、`maxRes`、`step`、`noUpscale` | `cli.py:94` 写死 `alignment=16`（应由 `pack.json` 声明） |
| 6. `caching` | `cacheLatents`、`cacheLatentsToDisk`、`cacheTextEmbeddings`、`cacheDirOverride` | 缺少独立 `cacheTextEmbeddingsToDisk`（当前与 latent 共用 `cacheLatentsToDisk`）；实为惰性批缓存而非预计算 |
| 7. `optimizer` | 15 项内置枚举 + 白名单类路径 | 缺 `automagic3`/`automagic2`/`adam`/`sgd` 等（详情见 [08](./08-CREATOR-PARAM-WORKFLOW-AND-OPTIMIZERS.md)）；`cli.py:136` 漏 `Prodigy8bit`；`loraPlusLrRatio` 仅匹配 `role=="B"`（忽略 `loha`/`lokr`/`oft`/`boft`）；`adafactor` 依赖 `torch.optim.Adafactor` 无回退；`prodigy`/`dadapt` 默认 `lr: 1e-4` 而非 `1.0` |
| 8. `scheduler` | 9 种曲线与 `piecewisePoints` | `constant` 在 `schedulers/__init__.py:25` **静默把 `warmupSteps`/`warmupRatio` 清零** |
| 9. `diffusion` | FlowMatch `timestepSampling`、`discreteFlowShift`、`weightingScheme`、`lossType`、`huber*`、`noiseOffset` | `distilledGuidanceScale`（`trainFields.ts:99`）未在 Python 实现；DDPM/`vParameterization`/`zeroTerminalSnr`/`scaleVPredLoss` 在 3 内置包被禁用；`TimeProfile` 9 项参数未暴露至 Schema |
| 10. `runtime` | 精度/量化/卸载/注意力/多卡基础字段 | **缺 `loraPrecision`（LoRA 权重训练精度）与 `numWorkers`/`pinMemory`/`prefetchFactor`**；`qfloat8` 与 `fp8` 代码完全相同（`memory.py:39-40`）；`layerOffload` 与 `cpuOffload` 权重路径相同；`deepspeed` 仅支持 `ZeRO 0`；未阻断 `fsdp` 与量化/卸载组合 |
| 11. `sampling` | 采样循环与 `prompts` | `euler`/`flowmatch`/`flowmatch_euler` 走同一 Euler 循环；`walkSeed` 仅随 prompt 序号自增不随步数变化；`controlCommands.ts:79-83` 写死 `20/4/1024/1024` |
| 12. `saving` | 步/轮保存、`saveState`、`ema`、`postExportCommand` | **`embedTagFrequency`（`schema.ts:75`）完全空转**；**`maxSavesToKeep` 因 `cli.py:164` 未传 `can_prune` 而空转**；`postExportCommand` 无产物列表；`saving.metadata` 未写入 Diffusers/PEFT 导出 |

另：`ScriptFields`（`schema.ts:154-161`）丢弃了 `epochs`、`batchSize`、`gradAccum`、`outputFormat`、`seed`、`deterministic` 与副数据集。

## 2. 缓存、显存与数据加载重构（P0/P1）

### 2.1 单样本 `TensorCache` + 预计算 + VAE/TE 卸载

- **现状致命缺陷**：
  - `model_packs/base.py:123,127` 按**整个 `batch.image_ids` / `batch.captions` 列表**做缓存 key，`batchSize > 1` 配合 shuffle 导致**接近 100% 未命中**；
  - `data/stream.py:52-53` 即使命中缓存仍每 microbatch 执行原图磁盘读取、SHA-256、PIL 解码与 LANCZOS 缩放；
  - `loading.py:194-205` 在缓存开启后依然将 `vae` 和 `text_encoder` 常驻 GPU；
  - `data/cache.py:15` 硬编码 `128 MiB` 内存 LRU，无独立 `cacheTextEmbeddingsToDisk`。
- **目标架构**：
  1. 缓存键改为 **单样本级**：`latent_key = sha256(pack_id, vae_sha, image_id, target_w, target_h, flip, crop_sig, latent_mode)`；`text_key = sha256(pack_id, te_sha, caption_text, max_text_length)`。
  2. 新增**可选预计算阶段**（`cache_prepass()`）：训练步 0 前批量编码全部静态素材与文本（跳过启用随机增强 `randomCrop`/`colorAug` 的样本并客观标注原因）；训练循环命中缓存时**完全跳过读图、哈希、解码与缩放**。
  3. 当 `cacheLatents=true`（且无在线采样需求或采样前按需回装）时，预计算完成后释放 `vae.to('cpu')` + `torch.cuda.empty_cache()`；当 `cacheTextEmbeddings=true` 且 `trainTextEncoder=false` 时释放 `text_encoder.to('cpu')`（对齐 `pack.json` `teOffloadSavingGb` 与显存预估）。
  4. 新增 `caching.cacheTextEmbeddingsToDisk: boolean`（与 `cacheLatentsToDisk` 独立），支持配置 `caching.ramCacheMb`（默认 `512`）。

### 2.2 数据加载与独立可训练精度

- 新增 `runtime.numWorkers: number`（默认 `4`，范围 `0..16`）、`runtime.pinMemory: boolean`（默认 `true`，CUDA 生效）、`runtime.prefetchFactor: number`（默认 `2`，仅 `numWorkers > 0` 生效），透传至 PyTorch `DataLoader`。
- 新增 **`runtime.loraPrecision: 'fp32' | 'bf16' | 'fp16'`**（默认 `'fp32'`，解决创作者 `混合精度: bf16 + LoRA精度: fp32` 的日常刚需）：可训练 adapter 参数独立保持 `fp32` 主权重（防更新下溢），前向时按 `mixedPrecision` 自动转换或 autocast，保存时按 `savePrecision` 输出。

### 2.3 真量化后端、梯度检查点与编译缓存

- **量化**（`memory.py:39-118`）：
  - 当前 `FrozenLinear` 在每次前向与反向都反量化回稠密权重（无加速、双倍临时显存），且量化了 `time_embedding`/`video_embedder`/`final_linear_video`。
  - 整改：仅量化主干 `transformer_blocks`/`layers` 内符合尺寸约束的 `nn.Linear`（保护嵌入层、归一化与输出头）；支持可选后端 `runtime.quantizeBackend: 'auto' | 'torchao' | 'bitsandbytes' | 'emulated'`（优先真量化 kernel，缺失库时显式回退并日志写明 `emulated`）；区分 `qfloat8`（权重 float8 动态缩放）与 `fp8`（硬件 FP8 e4m3 matmul）。
- **卸载与交换**（`memory.py:107,139-155`）：`blocksToSwap` 增加双缓冲异步流预取；`optimizer_on_device` 改为逐参数组/分块移回 GPU 执行更新（避免瞬间将全部优化器状态搬回显存，消除峰值爆显存）；`layerOffload` 与 `cpuOffload` 语义明确拆分。
- **`text_encoder` 梯度检查点**（`loading.py:193`）：当 `trainTextEncoder=true && gradientCheckpointing=true` 时同步开启文本编码器梯度检查点。
- **持久化编译缓存**（`cli.py:54`）：默认复用受管目录 `~/.cache/stelaxis/inductor` 与 `triton`（受 `runtime.persistCompileCache` 控制），避免每次重跑全量重编译；`torch.compile` 在 `DDP/FSDP` 包装之后按需执行。

## 3. 扩散损失、优化器、适配器与模型包数学修复

### 3.1 扩散损失隐患（`losses/__init__.py`、`losses/time_sampling.py`）

| 缺陷 | 位置 | 修复 |
| :--- | :--- | :--- |
| `minSnrGamma` 用 epsilon 公式套 FlowMatch | `losses/__init__.py:141-143` | FlowMatch 下改为流匹配 SNR 定义或明确阻断/标识「仅 DDPM 生效」，防止 `t=0.01` 权重塌缩到 `~5e-4` |
| `debiasedEstimation` 除以 `sqrt(snr)` | `losses/__init__.py:144-146` | 高噪端（`t≈1`）放大 ~316 倍；对权重做明确上限裁剪或限定于兼容调度器 |
| `sigma_sqrt` 乘 `sigma^-2` | `losses/__init__.py:154-155` | `t=0` 附近放大达 `1e8` 倍；修复权重公式或加入 `clamp` 与调度器匹配检查 |
| `multiresNoiseIterations` 在加完 `noiseOffset` 后除 `std` | `losses/__init__.py:42-47` | 先做多尺度噪声归一化，再叠加 `noiseOffset` |
| `flux_shift` 忽略 `discreteFlowShift` | `time_sampling.py:75` | 显式消费配置或按文档声明由分辨率动态计算 |
| `mode`/`logit_normal` 静默覆盖 `timestepSampling` | `time_sampling.py:55-59` | 在验证器与界面显式标明联动关系 |
| `TimeProfile` 9 项参数未暴露 | `time_sampling.py:13-24` | 纳入 `diffusion.timeProfile` 可选高级字段并支持由 `pack.json` 覆盖默认值 |

### 3.2 优化器缺陷（`optimizers/`）

- **`Automagic`（及新增 `Automagic2`/`Automagic3`）**：修复 `automagic.py:62` 用加减法 `rates + (lr - state["base"])` 跟随调度器导致 cosine 衰减塌缩的问题（改用乘法比率 `rates * (lr / base)` 并设保护下限），补齐 `beta2` 偏差修正；完整扩展目录见 [08](./08-CREATOR-PARAM-WORKFLOW-AND-OPTIMIZERS.md)。
- **`CAME`（`native.py:52-63,86-97`）**：补齐 `exp_avg`、`second_row/col` 与 `residual_row/col` 的步数偏差修正。
- **`Prodigy8bit`（`prodigy8.py:11-54`）**：`exp_avg_sq` 为非负值，改无符号量化保留完整 8 位精度；逐张量原地解包更新（降峰值显存）；保持 `fp32` 主状态避免 `bf16` 全量微调精度崩塌。
- **`ScheduleFreeAdamW`（`native.py:111,144`）**：当外层调度器已启用 warmup 时禁用内部重复 warmup，明确报错或自动置零内部预热。
- **`build_optimizer`（`optimizers/__init__.py:98`）**：通过 `inspect.signature` 仅传入目标优化器支持的构造参数（兼容无 `weight_decay` 的自定义类）；补齐 `cli.py:136` 对 `Prodigy8bit` 的白名单登记。

### 3.3 内置模型包与适配器 Bug

- **`anima/adapter.py:18`**：`padding = latents.new_zeros(1, 1, ...)` 写死 batch=1，改为 `latents.shape[0]`。
- **`moss_transformer.py:153`、`conditioning.py:34`**：逐样本 Python `for` 循环改为张量批处理前向（配合 pad mask），恢复 `batchSize > 1` 吞吐。
- **`loading.py:77`**：补充 `MossBackbone` 的 `.q_norm.weight` / `.k_norm.weight` 提升至 `fp32`。
- **`LoCon` 实装**（`base.py:86-90`、`networks/__init__.py:156`）：收集 `nn.Conv2d` 目标层并独立应用 `convDim`/`convAlpha`；否则在 UI 中客观禁用。
- **结构化适配器缩放**（`structured.py:24`）：核对 `LoHa`/`LoKr`/`DoRA`/`OFT`/`BOFT` 的 `alpha/rank` 缩放口径，确保 Cayley 反对称矩阵与 DoRA 残差不被误缩放。
- **分布式**：`parallel.py:140` 为 `FSDP` 补齐按 Transformer block 粒度的 `auto_wrap_policy`（否则 LoRA 场景底模零分片）；`validation.ts` 显式阻断 `fsdp` 与量化/卸载的不兼容组合；明确标注 `deepspeed` 当前仅 `ZeRO 0` 与单机 `FileStore`。

## 4. 空转项清零、控制协议与导出补齐

1. **`embedTagFrequency`**：实装将各数据集标签频率统计写入 `.safetensors` metadata `ss_tag_frequency`。
2. **`maxSavesToKeep`**：`cli.py:164` 接入真实 `can_prune` 回调（仅在回传且 SHA-256 核验通过、不受引用时清理），并通过遥测发出 `deferred_retention`。
3. **`OVERFIT_SIGNAL`**：在 `cli.py:164` 接入可选 `validationDataset` / `validate_model` 回调，未配置验证集时界面标明 `未启用验证集`。
4. **`isReg`**：在 `base.py:105-114` `compute_loss` 读取 `batch.is_reg` 并支持 `regLossWeight`（先验保留加权）。
5. **`sample_now` 契约对齐**：`packages/plugin-sdk/src/trainProtocol.ts:36-37` 与 `control/__init__.py:70` 统一为 `64..8192` 且 `% 16 == 0`；非法控制指令拒收并返回 `ack: rejected`，**绝不抛出未捕获异常杀掉训练循环**；`buildSampleScript` 默认继承当前任务采样设置。
6. **Live `patch_params`**：`control/__init__.py:18` 扩充 `PATCH_RATES` 支持 `textEncoder2Lr`、`loraPlusLrRatio`、`weightDecay`、`maxGradNorm`。
7. **杂项修复**：`base.py:157` `save_adapter` 补 `"fp8"`；`trainer.py:207` 在 `scheduler.step()` 后记录当步 `lr`（修正步号偏移 1）；`GRAD_EXPLODE` 阈值可配置（默认 `10`，兼容高梯度模型）；`cli.py:204` 与 `runner.ts:174` 保留脱敏异常信息与 traceback 尾行（不再仅丢出 `type(exc).__name__`）；`postExportCommand` 传入产物清单 JSON；`distilledGuidanceScale` 补齐实现或从 schema 移除；`shared.extraArgs` 在 `engine` 模式校验阻断并标明「仅自定义脚本模式生效」；`nativeChecks` 按 `modelPack.family` 而非 `modelPackId` 匹配。
8. **Kohya / ComfyUI 兼容 LoRA 导出**（`checkpoints/interchange.py`）：新增 `outputFormat` / 导出器 `kohya`（标准 `lora_unet_*` / `lora_te_*` 键名与 `alpha` 张量），并在 Diffusers/PEFT 导出中透传 `saving.metadata`。

## 5. 启动打包性能消除（P1）

- **`plugins/trainer-studio/src/v3/launch.ts:46-50,76` + `launchScript.ts:55,82,94,107`**：单次启动调用 `buildJobFiles()` 与同步 `gzipSync(runtime)` **≥6 次**。整改：单次启动构建 1 份不可变 `PreparedBundle` 复用给 `install`/`smoke`/`launch`，并将文件扫描与压缩改为异步并按 `(mtime, size)` 缓存 `runtime.pack`。
- **`plugins/training-engine/src/packs/packZip.ts:90,104`、`packFiles.ts`、`packStore.ts:110-125`**：消除 `listModelPacks()` 每次 GET 同步全文件重读重哈希（改为内存校验缓存，写入/热装/变更时失效）；`100 MiB` ZIP 校验解压迁入异步流式或 `worker_threads`。
- **`plugins/trainer-studio/src/safetensorsCheck.ts:41-168`**：同步 `fs.readSync` 改为 `fs.promises.open` 异步头读取（仅读 8 字节长度 + JSON 头文件，上限 `100 MiB` 保护）。
