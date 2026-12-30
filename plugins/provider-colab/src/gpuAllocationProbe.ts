import type { ColabExecRunner } from './execRunner.js';
import { isG4Tier, sleepAbortable } from './provisionerGuards.js';

const snippet = `import subprocess
try:
    out = subprocess.check_output(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], text=True, timeout=20).strip()
    print("STELAXIS_GPU:" + out.splitlines()[0])
except Exception as e:
    print("STELAXIS_GPU_ERR:" + str(e))`;

export async function probeAllocatedGpu(opts: {
  runner: ColabExecRunner; sessionName: string; accountId: string; signal: AbortSignal; retry: boolean;
  retryDelaysMs?: readonly number[];
}): Promise<{ gpuName?: string; vramMib?: number; error?: string }> {
  const delays = opts.retry ? opts.retryDelaysMs ?? [5_000, 10_000, 15_000] : [];
  let lastError = '云端没有返回 GPU 型号和显存';
  for (const delay of [0, ...delays]) {
    if (delay) await sleepAbortable(delay, opts.signal);
    if (opts.signal.aborted) return { error: '探测已取消' };
    try {
      const result = await opts.runner.runDirectPython(opts.sessionName, opts.accountId, snippet, { timeoutSec: 35, signal: opts.signal });
      const found = /(?:^|\n)STELAXIS_GPU:([^,\r\n]+),\s*(\d+)(?:\r?\n|$)/.exec(result.stdout ?? '');
      const vramMib = found ? Number(found[2]) : undefined;
      if (result.ok && found && vramMib && Number.isSafeInteger(vramMib)) return { gpuName: found[1]?.trim(), vramMib };
      lastError = /(STELAXIS_GPU_ERR:)([^\r\n]+)/.exec(result.stdout ?? '')?.[2] || result.error || lastError;
      if (found && isG4Tier(found[1])) return { gpuName: found[1]?.trim(), error: lastError };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return { error: lastError };
}
