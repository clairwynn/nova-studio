import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { PluginContext, PluginHttpResponse, RunRecord } from '@stelaxis/plugin-sdk';
import { retryDeliveryArchive, type DeliveryArchiveTargetsConfig } from './delivery.js';
import { isSafeRunId } from './monitorSamples.js';

export type OpenFolderMode = 'os_open' | 'dry_run' | 'disabled';

export interface OpenFolderResponseBody {
  ok: true;
  runId: string;
  path: string;
  opened: boolean;
  mode: OpenFolderMode;
}

export interface RegisterDeliveryRoutesOptions {
  getLocalOutputRoot?: () => string;
  openFolder?: (dirPath: string) => void | Promise<void>;
  archiveTargetsResolver?: (run: RunRecord) => DeliveryArchiveTargetsConfig | undefined;
}

const RetryDeliveryBodySchema = z.record(z.string(), z.unknown()).nullish();
const OpenFolderBodySchema = z.object({ dryRun: z.unknown().optional() }).passthrough().nullish();
const normCase = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const fail = (status: number, error: string): PluginHttpResponse => ({ status, body: { ok: false, error } });

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(normCase(rootReal), normCase(targetReal));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function pathHasRunId(dirPath: string, runId: string): boolean {
  const cleanId = runId.trim();
  if (!cleanId) return false;
  const cleaned = cleanId.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').replace(/\.{2,}/g, '_');
  const safeId = cleaned.length > 64 ? cleaned.slice(-64) : cleaned;
  const [base, raw, safe] = [normCase(path.basename(path.resolve(dirPath))), normCase(cleanId), normCase(safeId)];
  return base === raw || (safe !== '' && base === safe) || base.endsWith(`__${raw}`) || (safe !== '' && base.endsWith(`__${safe}`));
}

function isOsOpenDisabledByEnv(): boolean {
  const flag = (process.env.STELAXIS_DISABLE_OS_OPEN ?? '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
}

function launchOsFileManager(dirPath: string): void {
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [dirPath]]
    : process.platform === 'darwin' ? ['open', [dirPath]] : ['xdg-open', [dirPath]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* ignore detached spawn error */ });
  child.unref();
}

async function resolveOwnedOutputDir(
  run: RunRecord,
  outputRoot?: string,
): Promise<{ ok: true; realPath: string } | { ok: false; status: number; error: string }> {
  const recM = typeof run.metrics?.localOutputPath === 'string' ? run.metrics.localOutputPath.trim() : '';
  const recC = typeof run.config?.localOutputDir === 'string' ? run.config.localOutputDir.trim() : '';
  const fromMetrics = recM && !recM.includes('\0') && path.isAbsolute(recM) ? path.resolve(recM) : '';
  const fromConfig = !fromMetrics && recC && !recC.includes('\0') && path.isAbsolute(recC) && pathHasRunId(recC, run.id) ? path.resolve(recC) : '';
  const candidate = fromMetrics || fromConfig;
  if (!candidate) return { ok: false, status: 404, error: '该训练任务尚未记录有效的本地产物目录' };
  let lst: fs.Stats;
  try { lst = await fs.promises.lstat(candidate); } catch { return { ok: false, status: 404, error: '本地产物目录不存在或已被移除' }; }
  if (lst.isSymbolicLink()) return { ok: false, status: 403, error: '拒绝打开符号链接目录' };
  if (!lst.isDirectory()) return { ok: false, status: 400, error: '本地产物路径不是有效目录' };
  let realPath: string;
  try { realPath = await fs.promises.realpath(candidate); } catch { return { ok: false, status: 404, error: '本地产物目录不可访问' }; }
  if (!fromMetrics && outputRoot) {
    try {
      const rootReal = await fs.promises.realpath(path.resolve(outputRoot));
      if (!isInsideRoot(rootReal, realPath)) return { ok: false, status: 403, error: '本地产物目录越出受控输出根目录，已拒绝打开' };
    } catch { /* outputRoot absent */ }
  }
  return { ok: true, realPath };
}

export function registerDeliveryRoutes(ctx: PluginContext, opts: RegisterDeliveryRoutesOptions = {}): void {
  const resolveRoot = (): string | undefined => {
    try {
      if (opts.getLocalOutputRoot) return opts.getLocalOutputRoot();
      const configured = ctx.settings.getCore<string>('outputDir', '').trim();
      return configured ? path.resolve(configured) : path.join(ctx.appDataRoot, 'output');
    } catch { return undefined; }
  };

  ctx.registerRoute({
    method: 'POST',
    path: '/runs/:id/retry-delivery',
    handler: async (req) => {
      const runId = (req.params.id ?? '').trim();
      if (!runId || !isSafeRunId(runId)) return fail(400, '非法的任务 ID');
      const parsedBody = RetryDeliveryBodySchema.safeParse(req.body);
      if (!parsedBody.success) return fail(400, '请求体必须为 JSON 对象');
      const run = ctx.runs.getRun(runId);
      const archiveTargets = run && opts.archiveTargetsResolver ? opts.archiveTargetsResolver(run) : undefined;
      const res = await retryDeliveryArchive({ ctx, runId, localOutputRoot: resolveRoot(), ...(archiveTargets ? { archiveTargets } : {}) });
      const latestRun = ctx.runs.getRun(runId);
      return {
        status: res.status,
        body: {
          ok: res.ok, runId: res.runId, alreadyDelivered: res.alreadyDelivered, retriedTargets: res.retriedTargets,
          ...(res.deliveryState ? { deliveryState: res.deliveryState } : {}),
          ...(latestRun && latestRun.pluginId === ctx.pluginId ? { run: latestRun } : {}),
          ...(res.error ? { error: res.error } : {}),
        },
      };
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/runs/:id/open-folder',
    handler: async (req) => {
      const runId = (req.params.id ?? '').trim();
      if (!runId || !isSafeRunId(runId)) return fail(400, '非法的任务 ID');
      const parsedBody = OpenFolderBodySchema.safeParse(req.body);
      if (!parsedBody.success) return fail(400, '请求体必须为 JSON 对象');
      const run = ctx.runs.getRun(runId);
      if (!run || run.pluginId !== ctx.pluginId) return fail(404, '找不到指定的训练任务');
      const resolved = await resolveOwnedOutputDir(run, resolveRoot());
      if (!resolved.ok) return fail(resolved.status, resolved.error);

      const dryRun = parsedBody.data?.dryRun === true;
      if (dryRun || isOsOpenDisabledByEnv()) {
        const body: OpenFolderResponseBody = { ok: true, runId: run.id, path: resolved.realPath, opened: false, mode: dryRun ? 'dry_run' : 'disabled' };
        return { status: 200, body };
      }
      try {
        if (opts.openFolder) await opts.openFolder(resolved.realPath);
        else launchOsFileManager(resolved.realPath);
      } catch (err) {
        return fail(500, `打开产物文件夹失败：${err instanceof Error ? err.message : String(err)}`);
      }
      const body: OpenFolderResponseBody = { ok: true, runId: run.id, path: resolved.realPath, opened: true, mode: 'os_open' };
      return { status: 200, body };
    },
  });
}
