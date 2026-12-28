import type { PluginServerModule } from '@stelaxis/plugin-sdk';

export default {
  activate(ctx) {
    ctx.registerRoute({
      method: 'GET',
      path: '/status',
      handler: () => ({ body: { ok: true, version: ctx.manifest.version } }),
    });
    ctx.registerDiagnostic(() => [{
      id: 'status',
      label: '插件服务',
      ok: true,
      detail: '已就绪',
    }]);
  },
} satisfies PluginServerModule;
