import type { TrainTelemetryEventV3, TrainingDiagnosticV3 } from '@stelaxis/plugin-sdk';

const facts = {
  GRAD_EXPLODE: ['梯度异常', '梯度范数超过阈值或含非有限值'],
  GRAD_ZERO: ['梯度停滞', '连续 50 步参数更新比低于阈值'],
  NAN_LOSS: ['损失异常', '连续 3 步损失不是有限数值'],
  OVERFIT_SIGNAL: ['损失分离', '训练损失与验证损失变化出现分离'],
} as const;

export function trainingDiagnostic(event: TrainTelemetryEventV3): TrainingDiagnosticV3 | null {
  if (event.oomDetected) return { code: 'CUDA_OOM', title: '显存不足', fact: '运行时报告显存分配失败' };
  if (event.alert) {
    const [title, fact] = facts[event.alert];
    return { code: event.alert, title, fact };
  }
  if (event.status === 'failed') return { code: 'UNKNOWN', title: '训练中断', fact: '训练器返回失败状态' };
  return null;
}
