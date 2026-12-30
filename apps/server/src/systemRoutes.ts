import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PluginActionOptionsSchema } from '@stelaxis/plugin-sdk';
import type { FastifyInstance } from 'fastify';
import {
  type CoreCapabilityRegistry, type PluginManager, type StelaxisDatabase,
  type DesktopEnvironment, diagnosticBundleWithLogs,
} from '@stelaxis/core';
import type { ComputeProvider, LocalComputeTools } from '@stelaxis/plugin-sdk';
import { serverVersion } from './serverVersion.js';
import { fetchPublicRelease } from './candidateRelease.js';

interface Services {
  dataDir: string;
  registry: CoreCapabilityRegistry;
  db: StelaxisDatabase;
  plugins: PluginManager;
  logFiles: { server: string; kernel?: string };
}

async function writable(folder: string) {
  const file = path.join(folder, '.probe-' + randomUUID());
  const handle = await fs.open(file, 'wx', 0o600).catch(() => null);
  if (!handle) return false;
  try {
    await handle.writeFile('1');
    return true;
  } catch { return false; }
  finally {
    await handle.close().catch(() => undefined);
    await fs.unlink(file).catch(() => undefined);
  }
}

async function localTools(registry: CoreCapabilityRegistry) {
  const provider = registry.listComputeProviders().find(item => item.inspectLocalTools);
  const unavailable = { wsl2:null, colabCli:null };
  if (!provider?.inspectLocalTools) return { ...unavailable, providerActive:false };
  const controller = new AbortController();
  const stop = setTimeout(() => controller.abort(), 15_000);
  const fallback = { ...unavailable, providerActive:true };
  try {
    const data = await Promise.race([
      provider.inspectLocalTools(controller.signal),
      new Promise<LocalComputeTools>(resolve => controller.signal.addEventListener('abort', () => resolve(unavailable), {once:true})),
    ]);
    if (registry.getComputeProvider(provider.id) !== provider) return { ...unavailable, providerActive:false };
    return {
      providerActive:true, wsl2:typeof data.wsl2 === 'boolean' ? data.wsl2 : null,
      colabCli:typeof data.colabCli === 'boolean' ? data.colabCli : null,
    };
  } catch { return fallback; }
  finally { clearTimeout(stop); }
}

export async function desktopEnvironment({ dataDir,registry }: Pick<Services,'dataDir'|'registry'>): Promise<DesktopEnvironment> {
  const [dataWritable,freeBytes,tools] = await Promise.all([
    writable(dataDir),
    fs.statfs(dataDir).then(v => v.bavail * v.bsize).catch(() => null),
    localTools(registry),
  ]);
  return { version:serverVersion, node:process.versions.node, dataWritable, freeBytes, ...tools };
}

const releaseAction = PluginActionOptionsSchema.pick({}).extend({
  manual: PluginActionOptionsSchema.shape.force.unwrap().refine(value => value === true),
});

export function registerSystemRoutes(app: FastifyInstance, services: Services) {
  let busy: { provider: ComputeProvider | undefined; task: Promise<DesktopEnvironment> } | undefined;
  const collect = () => {
    const provider = services.registry.listComputeProviders().find(item => item.inspectLocalTools);
    if (busy && busy.provider === provider) return busy.task;
    const task = desktopEnvironment(services).finally(() => {
      if (busy?.task === task) busy = undefined;
    });
    busy = { provider, task };
    return task;
  };
  app.get('/api/core/system', async (_request,reply) => {
    reply.header('Cache-Control','no-store');
    const provider = services.registry.listComputeProviders().find(item => item.inspectLocalTools);
    const env = await collect();
    if (!env.providerActive || !provider || services.registry.getComputeProvider(provider.id) !== provider) return env;
    const owner = services.plugins.listPlugins().find(plugin => plugin.status === 'active' &&
      services.registry.referencesForRunDependency(plugin.manifest.id).some(ref => ref.kind === 'compute' && ref.id === provider.id));
    return { ...env, providerPluginId: owner?.manifest.id ?? null };
  });
  app.post('/api/core/system/diagnostics', async (_request,reply) => {
    const env = await collect();
    const bytes = await diagnosticBundleWithLogs(services.db, services.plugins.listPlugins(), env, services.logFiles);
    return reply.type('application/zip').header('Cache-Control','no-store')
      .header('Content-Disposition','attachment; filename="stelaxis-diagnostics.zip"').send(bytes);
  });
  let pending: ReturnType<typeof fetchPublicRelease> | undefined;
  app.post('/api/core/system/check-release', async (req,reply) => {
    const action = releaseAction.safeParse(req.body);
    if (!action.success) {
      return reply.code(400).send({error:'请手动检查更新'});
    }
    try {
      pending ??= fetchPublicRelease(serverVersion).finally(() => { pending = undefined; });
      return { ok:true, release:await pending };
    } catch { return {ok:false, error:'发布信息暂时不可用，请稍后再试'}; }
  });
}
