import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isLegacyRunId, type LegacyRunHistory, type RunOrchestrator, type LegacyImportResult } from '@stelaxis/core';

export function rejectLegacyWrite(reply: FastifyReply) {
  return reply.code(409).send({ ok: false, code: 'LEGACY_RUN_READ_ONLY', error: '旧版引擎已退役，历史记录仅供查看' });
}

function targetsHistory(payload: unknown, depth = 0): boolean {
  if (!payload || typeof payload !== 'object' || depth > 5 || Buffer.isBuffer(payload)) return false;
  if (Array.isArray(payload)) return payload.some(item => targetsHistory(item, depth + 1));
  for (const [key, value] of Object.entries(payload)) {
    if (/^(?:(?:source|parent|previous|resumeFrom|resume|origin|reuse|target)?runId|resumeFrom|id)$/i.test(key)
      && typeof value === 'string' && isLegacyRunId(value)) return true;
    if (key === 'legacyReadOnly' && value === true) return true;
    if (targetsHistory(value, depth + 1)) return true;
  }
  return false;
}

export function writesLegacyPayload(
  method: string, params: Record<string, string>, query: unknown, body: unknown,
): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return false;
  return Object.values(params).some(isLegacyRunId) || targetsHistory(query) || targetsHistory(body);
}

export function writesLegacyRun(req: FastifyRequest, params: Record<string, string>): boolean {
  return writesLegacyPayload(req.method, params, req.query, req.body);
}

export function registerRunRoutes(
  app: FastifyInstance, runs: RunOrchestrator, history: LegacyRunHistory, status: () => Promise<LegacyImportResult>,
): void {
  app.get('/api/core/legacy/runs', async req => {
    const query = req.query as Record<string, unknown>;
    return {
      status: await status(),
      runs: history.listRuns({
        kind: typeof query.kind === 'string' ? query.kind : undefined,
        limit: Number(query.limit), offset: Number(query.offset),
      }),
    };
  });
  app.get('/api/core/legacy/runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = history.getRun(runId);
    if (!run) return reply.code(404).send({ error: '找不到这条历史记录' });
    return { run, logs: history.listLogs(runId, { limit: 400, tail: true }) };
  });
  app.get('/api/core/legacy/runs/:runId/logs', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    if (!history.getRun(runId)) return reply.code(404).send({ error: '找不到这条历史记录' });
    const q = req.query as Record<string, unknown>;
    return { logs: history.listLogs(runId, { sinceSeq: Number(q.sinceSeq), limit: Number(q.limit), tail: q.tail === '1' }) };
  });
  for (const url of ['/api/core/legacy/runs', '/api/core/legacy/runs/*']) {
    app.route({ method: ['POST', 'PUT', 'PATCH', 'DELETE'], url, handler: (_req, reply) => rejectLegacyWrite(reply) });
  }

  // --- Unified Runs API ---
  app.get('/api/core/runs', async (req) => {
    const q = req.query as { kind?: string; pluginId?: string; limit?: string; includeActive?: string };
    const parsedLimit = q.limit !== undefined ? Number(q.limit) : 50;
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
    const filter = { kind: q.kind, pluginId: q.pluginId };
    const recent = runs.listRuns({ ...filter, limit });
    if (q.includeActive !== '1') return { runs: recent };
    const active = runs.listRuns({ ...filter, activeOnly: true, limit: 5 })
      .map(({ id, title, kind, status }) => ({ id, title, kind, status }));
    return { runs: recent, active };
  });

  app.get('/api/core/runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = runs.getRun(runId);
    if (!run) return reply.code(404).send({ error: '找不到该运行记录' });
    return { run, logs: runs.listLogs(runId, { limit: 400, tail: true }) };
  });

  app.get('/api/core/runs/:runId/logs', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    if (!runs.getRun(runId)) return reply.code(404).send({ error: '找不到该运行记录' });
    const q = req.query as { sinceSeq?: string; limit?: string; tail?: string };
    const parsedSince = q.sinceSeq !== undefined ? Number(q.sinceSeq) : 0;
    const parsedLimit = q.limit !== undefined ? Number(q.limit) : 400;
    return {
      logs: runs.listLogs(runId, {
        sinceSeq: Number.isFinite(parsedSince) ? parsedSince : 0,
        limit: Number.isFinite(parsedLimit) ? parsedLimit : 400,
        tail: q.tail === '1',
      }),
    };
  });
}
