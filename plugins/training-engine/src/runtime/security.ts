import path from 'node:path';
import type { RemoteTrainContext } from '@stelaxis/plugin-sdk';
import { z } from 'zod';

export const ENGINE_ID = 'stelaxis.training-engine';
export const ENGINE_VERSION = '3.0.0';
export const runId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
export const remotePath = z.string().min(2).max(2048).refine((value) =>
  value.startsWith('/') && !value.startsWith('//') && !/[\0-\x1f\\\x60]/u.test(value)
    && path.posix.normalize(value) === value && !value.endsWith('/') && !value.includes('/../'), '远端路径无效');

export function checkedContext(ctx: RemoteTrainContext): RemoteTrainContext {
  runId.parse(ctx.runId);
  const root = remotePath.parse(ctx.remoteRunDir);
  if (remotePath.parse(ctx.remoteOutputDir) !== root + '/output') throw new Error('输出目录必须位于任务的 output 子目录');
  if (!remotePath.parse(ctx.remoteDatasetDir).startsWith(root + '/')) throw new Error('数据目录不属于当前任务');
  if (!remotePath.parse(ctx.remoteSecretsPath).startsWith(root + '/')) throw new Error('凭据路径不属于当前任务');
  return ctx;
}

export function shQuote(value: string): string {
  if (value.includes('\0')) throw new Error('参数不能包含空字符');
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function asBase64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

export const PYTHON = [
  'PY=""',
  'for candidate in python python3; do',
  '  if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -I -c "import sys; sys.exit(sys.version_info < (3, 10))" >/dev/null 2>&1; then',
  '    PY="$candidate"; break',
  '  fi',
  'done',
  'if [ -z "$PY" ]; then echo "Python >= 3.10 is required" >&2; exit 127; fi',
].join('\n');
