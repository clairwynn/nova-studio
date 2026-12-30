import type { FastifyInstance } from 'fastify';
import {
  SETTINGS_SCHEMA_VERSION_KEY,
  collectSecretFieldKeys,
  type EventBus,
  type StelaxisDatabase,
  type PluginManager,
} from '@stelaxis/core';
import { PluginActionOptionsSchema, type SettingsField } from '@stelaxis/plugin-sdk';

export interface CoreSettingsRouteDeps {
  app: FastifyInstance;
  db: StelaxisDatabase;
  events: EventBus;
  plugins: PluginManager;
}

export const CORE_SETTINGS_SCHEMA: readonly SettingsField[] = [
  {
    key: 'theme',
    label: '界面外观主题',
    description: '默认跟随系统，也可以固定使用浅色或深色',
    type: 'select',
    defaultValue: 'system',
    options: [
      { label: '浅色', value: 'light' },
      { label: '深色', value: 'dark' },
      { label: '跟随系统', value: 'system' },
    ],
  },
  {
    key: 'hfToken',
    label: 'Hugging Face 访问令牌 (HF_TOKEN)',
    description: '用于云端下载受限底模，仅以 0600 临时文件注入云端并在退出时销毁',
    type: 'password',
    secret: true,
    placeholder: 'hf_...（选填）',
  },
  {
    key: 'outputDir',
    label: '本地训练产物目录',
    description: '云端训练完成后自动分片回传并解压到此目录（留空则使用默认 data/output）',
    type: 'folder',
    placeholder: '默认使用 data/output',
  },
  {
    key: 'closeToTray',
    label: '点击关闭按钮时最小化到系统托盘',
    description: '开启后点 X 将窗口收起到托盘保持后台监控；关闭后点 X 直接触发退出与计费云卡检查',
    type: 'boolean',
    defaultValue: true,
  },
  {
    key: 'externalControlEnabled',
    label: '允许外部 CLI / MCP 控制（只读查询）',
    description: '开启后本机脚本或 MCP 客户端可携带 data/control-token.json 令牌查询账号、CU 余额与会话',
    type: 'boolean',
    defaultValue: false,
  },
  {
    key: 'externalChangesEnabled',
    label: '允许外部 CLI / MCP 修改（开卡 / 停卡 / 执行 / 转发）',
    description: '仅在上方「只读控制」同时开启时生效；用于让 AI 助手或命令行自动开卡、停卡与执行命令',
    type: 'boolean',
    defaultValue: false,
  },
];

const CORE_SECRET_KEYS: ReadonlySet<string> = new Set(
  CORE_SETTINGS_SCHEMA.filter((f) => f.secret || f.type === 'password').map((f) => f.key),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const settingsPatchBody = PluginActionOptionsSchema.pick({}).passthrough().refine(isPlainRecord);

export function registerCoreSettingsRoutes({ app, db, events, plugins }: CoreSettingsRouteDeps): void {
  app.get('/api/core/settings', async () => {
    const scopes = [
      {
        scope: 'core',
        title: '通用与外观',
        description: 'Stelaxis 桌面客户端基础偏好与全局凭据',
        fields: CORE_SETTINGS_SCHEMA,
        values: db.getScopeSettings('core', true, CORE_SECRET_KEYS),
      },
      ...plugins
        .listPlugins()
        .filter((p) => !p.manifest.contributes.privateSettings && p.manifest.contributes.settings.length > 0)
        .map((p) => ({
          scope: p.manifest.id,
          title: p.manifest.name,
          description: p.manifest.description,
          pluginStatus: p.status,
          pluginEnabled: p.enabled,
          fields: p.manifest.contributes.settings,
          values: db.getScopeSettings(p.manifest.id, true, collectSecretFieldKeys(p.manifest)),
        })),
    ];
    return { scopes };
  });

  app.put('/api/core/settings/:scope', async (req, reply) => {
    const { scope } = req.params as { scope: string };
    const parsed = settingsPatchBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: '设置载荷必须是 JSON 对象' });
    }
    const body = parsed.data;
    if (Object.prototype.hasOwnProperty.call(body, SETTINGS_SCHEMA_VERSION_KEY)) {
      return reply.code(400).send({
        ok: false,
        error: `禁止通过外部接口修改内部设置键：${SETTINGS_SCHEMA_VERSION_KEY}`,
      });
    }
    let secretKeys: ReadonlySet<string> = CORE_SECRET_KEYS;
    if (scope !== 'core') {
      const pluginDesc = plugins.getPlugin(scope);
      if (!pluginDesc) {
        return reply.code(404).send({ ok: false, error: `未知设置作用域：${scope}` });
      }
      if (pluginDesc.manifest.contributes.privateSettings) {
        return reply.code(403).send({ ok: false, error: '请在此插件内更新私有设置' });
      }
      secretKeys = collectSecretFieldKeys(pluginDesc.manifest);
    }

    try {
      db.applyScopeSettingsPatch(scope, body, secretKeys);
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    events.emit({ type: 'settings.changed', scope });
    return { ok: true, values: db.getScopeSettings(scope, true, secretKeys) };
  });
}
