import type { FastifyInstance } from 'fastify';
import type { StelaxisDatabase, PluginManager } from '@stelaxis/core';

interface RunSearchDependencies {
  app: FastifyInstance;
  db: StelaxisDatabase;
  plugins: Pick<PluginManager, 'getPlugin'>;
}

interface RunSearchHit {
  id: string;
  title: string;
  startedAt: number;
}

function searchRuns(db: StelaxisDatabase, pluginId: string, query: string, limit: number): RunSearchHit[] {
  const words = query.split(/\s+/u).filter(Boolean);
  const matches = words.map(() => ' AND (instr(lower(title), lower(?)) > 0 OR instr(lower(id), lower(?)) > 0)').join('');
  const sql = "WITH recent AS (SELECT id, title, started_at FROM runs WHERE kind = 'train' AND plugin_id = ?"
    + ' ORDER BY started_at DESC LIMIT 2000), candidates AS (SELECT * FROM recent'
    + " UNION SELECT id, title, started_at FROM runs WHERE id = ? AND kind = 'train' AND plugin_id = ?)"
    + ' SELECT id, title, started_at AS startedAt FROM candidates WHERE 1=1' + matches
    + ' ORDER BY CASE WHEN id = ? THEN 0 WHEN title = ? COLLATE NOCASE THEN 1'
    + ' WHEN instr(lower(id), lower(?)) = 1 OR instr(lower(title), lower(?)) = 1 THEN 2'
    + ' ELSE 3 END, started_at DESC, id DESC LIMIT ?';
  return db.db.prepare(sql).all(pluginId, query, pluginId, ...words.flatMap((word) => [word, word]),
    query, query, query, query, limit) as unknown as RunSearchHit[];
}

export function registerRunSearchRoute({ app, db, plugins }: RunSearchDependencies): void {
  app.get('/api/ui/run-search', async (request, reply) => {
    const { pluginId, q, limit } = request.query as { pluginId?: unknown; q?: unknown; limit?: unknown };
    if (typeof pluginId !== 'string' || pluginId.length > 64 || (q !== undefined && typeof q !== 'string')) {
      return reply.code(400).send({ error: '无法识别搜索范围或关键词' });
    }
    const plugin = plugins.getPlugin(pluginId);
    if (!plugin?.enabled || plugin.status !== 'active' || plugin.manifest.category !== 'workload'
        || !plugin.manifest.contributes.spotlight?.trainingCatalog) {
      return { runs: [] };
    }

    const text = (q ?? '').trim().slice(0, 160);
    const max = typeof limit === 'string' && /^\d{1,3}$/u.test(limit) ? Number(limit) : 30;
    return { runs: searchRuns(db, pluginId, text, Math.min(50, Math.max(1, max))) };
  });
}
