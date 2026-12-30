import type { TrainTelemetryEventV3, TrainingDiagnosticV3 } from '@stelaxis/plugin-sdk';

const environmentFacts = {
  ENV_BF16: {code:'BF16_UNSUPPORTED',title:'精度不可用',fact:'运行设备未通过 BF16 能力检查'},
  ENV_DEVICE: {code:'UNKNOWN',title:'设备状态不一致',fact:'可用训练设备数量与运行配置不一致'},
  ENV_FLASH: {code:'UNKNOWN',title:'Attention 依赖不可用',fact:'运行环境未提供已选的 Flash Attention 依赖'},
  ENV_CHANGED: {code:'UNKNOWN',title:'运行环境已变化',fact:'依赖或解释器与准备阶段的环境记录不一致'},
  ENV_FAILED: {code:'UNKNOWN',title:'环境检查失败',fact:'解释器、预装依赖或隔离环境未通过检查'},
  SCRIPT_OUTPUT_EMPTY: {code:'UNKNOWN',title:'没有可交付权重',fact:'扫描未发现本轮新增或覆盖且通过校验的模型权重'},
  HF_UNAUTHORIZED: {code:'HF_UNAUTHORIZED',title:'源站鉴权失败',fact:'Hugging Face 请求返回无访问权限'},
  NETWORK_DROP: {code:'NETWORK_DROP',title:'网络连接中断',fact:'运行日志报告连接重置或连接超时'},
  DISK_FULL: {code:'DISK_FULL',title:'运行盘空间不足',fact:'运行日志报告无法继续写入文件'},
} as const satisfies Record<string, TrainingDiagnosticV3>;

export function readRuntimeDiagnosticLine(line: string): TrainTelemetryEventV3 | null {
  const value = line.trim();
  const marker = /^STELAXIS_ENV_ISSUE:([a-z0-9_.-]{1,64})$/i.exec(value)?.[1]?.toLowerCase();
  if (marker) {
    const error = marker === 'bf16' ? 'ENV_BF16' : marker === 'device_count' ? 'ENV_DEVICE'
      : marker === 'flash' ? 'ENV_FLASH' : marker === 'environment_changed' ? 'ENV_CHANGED' : 'ENV_FAILED';
    return {status:'failed',error};
  }
  if (/CUDA out of memory|CUDA error:\s*out of memory|torch\.OutOfMemoryError/i.test(value)) return {oomDetected:true};
  if (/(?:huggingface|hf_hub|hf_hub_download)/i.test(value) && /\b(?:401|403|unauthorized|forbidden)\b/i.test(value)) {
    return {error:'HF_UNAUTHORIZED'};
  }
  if (/no space left on device|\bENOSPC\b/i.test(value)) return {error:'DISK_FULL'};
  if (/connection reset by peer|connection timed out|\bECONNRESET\b/i.test(value)) return {error:'NETWORK_DROP'};
  return null;
}

const facts = {
  GRAD_EXPLODE: ['梯度异常', '梯度范数超过阈值或含非有限值'],
  GRAD_ZERO: ['梯度停滞', '连续 50 步参数更新比低于阈值'],
  NAN_LOSS: ['损失异常', '连续 3 步损失不是有限数值'],
  OVERFIT_SIGNAL: ['损失分离', '训练损失与验证损失变化出现分离'],
} as const;

export function trainingDiagnostic(event: TrainTelemetryEventV3): TrainingDiagnosticV3 | null {
  if (event.oomDetected) return { code: 'CUDA_OOM', title: '显存不足', fact: '运行时报告显存分配失败' };
  if (event.error && Object.hasOwn(environmentFacts,event.error)) {
    return environmentFacts[event.error as keyof typeof environmentFacts];
  }
  if (event.alert) {
    const [title, fact] = facts[event.alert];
    return { code: event.alert, title, fact };
  }
  if (event.status === 'failed') return { code: 'UNKNOWN', title: '训练中断', fact: '训练器返回失败状态' };
  return null;
}
