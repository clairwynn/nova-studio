import path from 'node:path';

export function validateForwardPort(port: number): { ok: boolean; error?: string } {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, error: '端口必须是 1024~65535 之间的整数' };
  }
  if (port === 8080) {
    return { ok: false, error: '端口 8080 为 Colab 系统保留端口，请使用 8188 等其他端口' };
  }
  return { ok: true };
}

/**
 * Preserves relative subfolder hierarchy under `/content/ComfyUI/models/loras/nova/`
 * so LoRAs from different training jobs with identical filenames never overwrite each other.
 */
export function buildRemoteLoraPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const safeParts = normalized
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => s.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_'));
  if (safeParts.length === 0) {
    throw new Error(`非法 LoRA 相对路径：${relPath}`);
  }
  return path.posix.join('/content/ComfyUI/models/loras/nova', ...safeParts);
}

/**
 * Reserved extension point for future v2.1 asset provisioners (cloud base models, custom nodes, output pull-back).
 */
export interface ComfyAssetProvisionerHook {
  readonly id: string;
  runBeforeStart?(ctx: { runId: string; execRemote: (script: string) => Promise<void> }): Promise<void>;
}
