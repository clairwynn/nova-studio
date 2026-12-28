# 模型文件检查与训练前排错

本版内置三家图像模型。表中的链接指向内置 `pack.json` 登记的上游仓库。权重不随桌面程序分发，请按各发布方的要求自行取得并核对使用范围。

| 家族 | 可确认的版本 | 主干与配套要求 |
| --- | --- | --- |
| [Krea 2](https://huggingface.co/krea/Krea-2-Raw) | RAW | 28 层，原生单流或 Diffusers 布局，Qwen3-VL 文本编码器和 Qwen Image VAE |
| [MOSS Image](https://huggingface.co/OpenMOSS-Team/MOSS-Image-Base) | Base、SFT、FP16 Healed | 42 层，QKV 合并或拆分，Qwen3.5 文本编码器、含对话模板的分词器、Flux2 VAE 和 MOSSImageScheduler |
| [Anima](https://huggingface.co/circlestone-labs/Anima-Base-v1.0-Diffusers) | Base、Aesthetic、Preview | 28 层，Qwen3、Qwen Image VAE、两套分词器，以及内嵌或单独导出的文本条件适配器 |

每一项均可登记为原版、同架构特调或同架构合并。SFT 与 Aesthetic 已有微调倾向，Preview 须核对具体批次。FP16 Healed 描述权重来源，MOSS Image 计算仍使用 BF16 或 FP32，文本编码器保持冻结。结构相近的其他层数、双编码器模型与改动网络结构的变体不在本版范围内。

## 在 ComfyUI 中选组件

打开 **ComfyUI → 工作流与资产 → 云端直下底模**。新建配置时默认不选文件。只勾选工作流还缺的组件，先确认模型许可和云端磁盘容量。清单使用上游文件版本和 SHA-256，下载发生在启动云端环境时。清单与安装包均不包含权重。

| 来源 | 主干 | 文本编码器 | VAE |
| --- | --- | --- | --- |
| [Krea 2 画布文件](https://huggingface.co/Comfy-Org/Krea-2) | RAW BF16 | Qwen3-VL 4B BF16 | Qwen Image VAE |
| [MOSS Image 画布文件](https://huggingface.co/Comfy-Org/MOSS-Image) | Base 或 SFT BF16 | Qwen3.5 9B BF16 | flux2-vae |
| [Anima 画布文件](https://huggingface.co/circlestone-labs/Anima) | Base 1.0、Aesthetic 1.1 或 Preview 3 Base | Qwen3 0.6B | Qwen Image VAE |

Krea 2 和 Anima 共用同一份 VAE。工作流需要的文件名应与云端实际文件相符。表中组件用于画布推理，训练前仍需按照下面的布局准备分词器、配置、调度器等文件。同架构特调可通过“模型与存储”登记自己的来源。

## 选择文件

1. 在 **训练 → 训练参数 → 模型包与底模** 选择匹配的模型包。以本机完整目录开始，或切换到 **分组件** 逐项填写。切换家族后需要重新选择。
2. 完整目录通常具有以下结构。取决于上游导出方式，根目录可以带 `model_index.json` 或 `modular_model_index.json`。保留发布者提供的全部关联分片。

```text
模型目录/
  transformer/          主干权重、分片索引以及对应配置
  vae/                  config.json 与 VAE 权重
  text_encoder/         config.json 与文本编码器权重
  tokenizer/            分词器配置、词表与所需模板
  scheduler/            scheduler_config.json
  t5_tokenizer/         Anima 额外需要的 T5 分词器
  text_conditioner/     Anima 的独立文本条件适配器
```

3. 选择分组件时，主干可以是相应目录、受支持的单文件 `safetensors` 或分片索引。选择单个分片仍会核对索引声明的全部同组分片。调度器可选目录或 `scheduler_config.json`。VAE 与文本编码器要选含配置和权重的目录。分词器也要选完整目录。Anima 模块化导出要求主干和独立适配器各有 `config.json`，已内嵌适配器的受支持主干无需再填一份。
4. 点击 **检查文件**。本机需要可运行的 Python 3.10 以上解释器，文件检查只依赖标准库。检查器对照张量、维度、分片、元数据和辅助组件。完整内容摘要可能需要读取数十 GB，耗时取决于磁盘与文件大小。
5. 从发布者说明、基础版本和合并来源核对实际权重，选择版本及来源关系，填写不含密钥的简短来源说明，再点 **确认版本与来源**。路径和参数可存在预设中，旧确认记录不能替代新文件的核验。传输和实际加载前会再次核对。

## 怎样处理检查结果

| 现象 | 处理方式 |
| --- | --- |
| 无法区分基础版本 | 查实模型说明和来源。文件名与形状不足以证明 RAW、Base 或非蒸馏版本。来源不明时保留草稿。 |
| 缺少组件或分片 | 核对相对路径、大小写、索引与完整权重。避免把下载缓存链接、空占位文件、单独配置或不同批次碎片混用。 |
| 结构或来源冲突 | 检查 VAE 类型、编码器、调度器、主干层数及适配器。更改显示名不能消除冲突。 |
| 独立 LoRA、Turbo、DMD、预量化封装或未知架构 | 不能作为本次训练底模。MOSS 主干全为 FP32 且无法排除蒸馏时也会拦截。 |
| 模型包或文件已变更 | 重新选择并确认。保留原权重与断点，避免把新底模当作原任务直接续训。 |
| 通过文件检查但运行失败 | 查看环境锁、依赖类、设备数、精度、实际显存与加载错误。文件检查不会证明完整权重能在目标设备运行。 |

## 开发复核

- [检查器](../plugins/training-engine/runtime/stelaxis_train/model_packs/inspection/)处理二进制范围、结构和版本。[来源绑定](../plugins/training-engine/runtime/stelaxis_train/model_packs/sources.py)生成内容指纹及传输清单。[加载器](../plugins/training-engine/runtime/stelaxis_train/model_packs/loading.py)仅使用本地组件和固定模型类。
- [训练环境计划](../plugins/training-engine/src/runtime/environment.ts)按家族、优化器、注意力实现和并行配置确定依赖，并在安装、探测和启动阶段核对环境。显存与耗时估算仅用于事前规划。
- [Python 测试](../plugins/training-engine/tests/python/)分别验证合成张量、真实小型网络和拒绝路径。缩小模型使用专用测试夹具，生产检查仍拒绝这些权重。下列命令需要已配好相应依赖的 CPU 测试环境。

```powershell
$env:HF_HUB_OFFLINE = '1'
$env:TRANSFORMERS_OFFLINE = '1'
$env:CUDA_VISIBLE_DEVICES = ''
python -I -B -X utf8 -m unittest discover -s plugins/training-engine/tests/python -p "test_*.py" -v
python -I -B -X utf8 plugins/training-engine/tests/python/bench_health.py
```

梯度开销脚本在三个缩小网络上各执行 100 步，计量实际快照与层指标计算，按去除该时间的损失计算和优化步耗时折算占比。单列墙钟与主线程开销。Windows 用主线程周期数计算比值，不将周期数换算为毫秒。其他系统采用线程 CPU 时间。载入、写盘和采样都不计入分母。结果仅适用于该次本机 CPU 配置。

使用真实完整权重前，应在授权环境核对实际加载、单步训练、产物回读与断点恢复。云端单步探测也可能计费。报告问题时提供模型包 ID、版本、分片数量、错误类别与环境版本，去除用户路径、账号、凭据和私人素材。
