import path from 'node:path';

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function validateForwardPort(port: number): { ok: boolean; error?: string } {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { ok: false, error: '端口必须是 1024~65535 之间的整数' };
  }
  if (port === 8080) {
    return { ok: false, error: '端口 8080 为 Colab 系统保留端口，请使用 8188 等其他端口' };
  }
  return { ok: true };
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.endsWith('.lock') ||
    trimmed.endsWith('/')
  ) {
    throw new Error(`非法的 Git 引用（分支/标签/Commit）：${ref}`);
  }
  return trimmed;
}

/**
 * Preserves relative subfolder hierarchy under `/content/ComfyUI/models/loras/nova/`
 * so LoRAs from different training jobs with identical filenames never overwrite each other.
 * Rejects path traversal (`..`), absolute paths, NUL bytes, and option-like leading `-` segments.
 */
export function buildRemoteLoraPath(relPath: string): string {
  if (!relPath || relPath.includes('\0')) {
    throw new Error(`非法 LoRA 相对路径：${relPath}`);
  }
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`LoRA 路径不允许为绝对路径：${relPath}`);
  }
  const rawParts = normalized.split('/').filter((s) => s && s !== '.');
  if (rawParts.length === 0) {
    throw new Error(`非法 LoRA 相对路径：${relPath}`);
  }
  const safeParts: string[] = [];
  for (const seg of rawParts) {
    if (seg === '..' || seg.startsWith('-')) {
      throw new Error(`LoRA 相对路径包含越权或非法段：${relPath}`);
    }
    const clean = seg.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
    if (!clean || clean === '.' || clean === '..' || clean.startsWith('-')) {
      throw new Error(`非法 LoRA 相对路径段：${relPath}`);
    }
    safeParts.push(clean);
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
