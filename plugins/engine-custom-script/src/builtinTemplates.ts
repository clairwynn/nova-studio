import { DIFFUSERS_LAUNCH, KOHYA_LAUNCH, PYTHON_DEBUG_LAUNCH } from './templateScripts.js';

export interface CustomScriptTemplate {
  id: string;
  name: string;
  framework: string;
  description: string;
  isBuiltin: boolean;
  isSimulation?: boolean;
  supportsOneStepSmoke?: boolean;
  smokeCommand?: string;
  installScript: string;
  launchCommand: string;
  stepRegex?: string;
  lossRegex?: string;
  recommendedGpu: string;
  notes: string[];
}

export const BUILTIN_SCRIPT_TEMPLATES: readonly CustomScriptTemplate[] = Object.freeze([
  Object.freeze({
    id: 'diffusers-lora-standard',
    name: 'Diffusers LoRA 通用模板',
    framework: 'diffusers',
    description:
      '基于 HuggingFace Diffusers 的标准 LoRA 启动包装器，强制校验入口与 diffusers 依赖并通过真实子进程执行训练、转发早停信号及核实落盘产物',
    isBuiltin: true,
    isSimulation: false,
    supportsOneStepSmoke: false,
    installScript: 'pip install -q diffusers accelerate peft safetensors transformers',
    launchCommand: DIFFUSERS_LAUNCH,
    recommendedGpu: 'L4',
    notes: Object.freeze([
      '必须通过 STELAXIS_DIFFUSERS_SCRIPT / STELAXIS_TRAIN_ENTRYPOINT（或 extraConfig.diffusersScript / trainEntrypoint）指定真实训练入口，缺入口或缺少 diffusers 依赖时直接非零退出阻断',
      '支持通过 $STELAXIS_MODELS_DIR 复用 storage-cloud 预下载底模；未安装时回退 HF Repo ID 或 STELAXIS_BASE_MODEL',
      '监听 $STELAXIS_GRACEFUL_STOP_FILE 与 SIGTERM 并转发至真实训练子进程；仅在子进程退出码为 0 且 $STELAXIS_OUTPUT_DIR 落盘本轮真实非空模型权重（优先 pytorch_lora_weights/adapter_model 与非状态 .safetensors，严格排除优化器/随机数/调度器/状态目录）时上报 checkpointPath',
    ]) as unknown as string[],
  }),
  Object.freeze({
    id: 'kohya-sd-scripts-lora',
    name: 'Kohya / sd-scripts 模板',
    framework: 'kohya',
    description:
      '适配 kohya-ss/sd-scripts 与 accelerate launch 的真实训练启动包装器，强制校验入口与启动器依赖、透传参数及退出码并仅上报真实落盘产物',
    isBuiltin: true,
    isSimulation: false,
    supportsOneStepSmoke: false,
    installScript:
      'pip install -q accelerate safetensors bitsandbytes && if [ ! -d /content/sd-scripts ]; then git clone --depth 1 https://github.com/kohya-ss/sd-scripts.git /content/sd-scripts; fi',
    launchCommand: KOHYA_LAUNCH,
    recommendedGpu: 'L4',
    notes: Object.freeze([
      '按 STELAXIS_KOHYA_SCRIPT → STELAXIS_TRAIN_ENTRYPOINT → $STELAXIS_SD_SCRIPTS_DIR/sdxl_train_network.py → /content/sd-scripts/sdxl_train_network.py 定位训练入口；缺入口或缺少 accelerate 启动器时直接非零退出阻断',
      '支持通过 $STELAXIS_RESUME_PATH 传递 --network_weights 断点续训，并转发早停信号给真实训练子进程',
      '绝不伪造 Loss、权重或路径；仅当子进程退出 0 且 $STELAXIS_OUTPUT_DIR 存在本轮真实落盘的非空模型权重（支持 .safetensors/.ckpt/.pt 及标准权重，严格排除优化器/随机数/调度器/状态目录）时才经 __STELAXIS_TELEMETRY__ 上报 checkpointPath',
    ]) as unknown as string[],
  }),
  Object.freeze({
    id: 'python-debug-benchmark',
    name: '通用 Python 遥测调试模拟示例',
    framework: 'python',
    description:
      '【仅模拟调试，不产出正式模型】零第三方重依赖的纯 Python 遥测协议与早停联调示例，输出严格隔离在独立调试目录且绝不写入正式产物目录',
    isBuiltin: true,
    isSimulation: true,
    supportsOneStepSmoke: false,
    installScript: 'python3 --version',
    launchCommand: PYTHON_DEBUG_LAUNCH,
    recommendedGpu: 'T4',
    notes: Object.freeze([
      '【模拟调试示例 / isSimulation=true】仅用于验证 __STELAXIS_TELEMETRY__ 协议、环境变量与早停链路，不执行真实模型训练',
      '调试记录仅写入独立隔离目录（$STELAXIS_DEBUG_DIR 或 $STELAXIS_RUN_DIR/.stelaxis-debug-sim），绝不写入 $STELAXIS_OUTPUT_DIR、绝不生成伪造权重或样图，也不登记为正式训练产物',
    ]) as unknown as string[],
  }),
]);

export const BUILTIN_TEMPLATE_IDS: ReadonlySet<string> = new Set(BUILTIN_SCRIPT_TEMPLATES.map((t) => t.id));
