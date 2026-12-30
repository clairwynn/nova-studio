import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { computeSessionKey, ComputeStopRequestSchema, pendingForSession } from '@stelaxis/plugin-sdk';
import type { CoreCapabilityRegistry, RunOrchestrator } from '@stelaxis/core';
import { confirmReleaseTarget, parseReleaseIdentity, readComputeSessions } from './computeSessionOverview.js';

function readFreshQuery(query: unknown): boolean {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return false;
  const fresh = (query as Record<string, unknown>).fresh;
  return fresh === '1' || fresh === 'true';
}

export function registerComputeRoutes(app: FastifyInstance, registry: CoreCapabilityRegistry, runs: RunOrchestrator) {
  // --- Provider-Agnostic Compute Aggregation (used by QuitGuard & multi-provider tooling) ---
  app.get('/api/core/compute/sessions', async (req) => {
    const bypassCache = readFreshQuery(req.query);
    const overview = await readComputeSessions(registry.listComputeProviders(), bypassCache);
    return {
      ...overview,
      sessions: overview.sessions.map((session) => {
        const { releaseHold, reused } = runs.inspectSessionReleaseState(session);
        return {
          ...session,
          ...(reused ? { reused: true } : {}),
          ...(releaseHold && releaseHold !== 'reused' ? { releaseHold } : {}),
        };
      }),
    };
  });

  app.post('/api/core/compute/stop', async (req, reply) => {
    const parsed = ComputeStopRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: '缺少 providerId 或 session 参数' });
    }
    const { providerId, session: submitted } = parsed.data;
    const provider = registry.getComputeProvider(providerId);
    const changed = () => reply.code(409).send({
      ok: false, code: 'compute_session_changed', error: '云端会话无法核实或已变化，本次未发出停卡命令',
    });
    if (!provider?.releaseConfirmedSession) return changed();
    const expected = parseReleaseIdentity(submitted, provider.id);
    if (!expected) return changed();

    // Acquire the physical endpoint lock before the live overview lookup to eliminate TOCTOU races.
    const lockId = 'quit-' + randomUUID();
    const key = computeSessionKey({ providerId: provider.id, endpoint: expected.endpoint, id: expected.id });
    const lock = runs.acquireSessionLock(key, lockId, '退出前核实会话');
    if (!lock) return changed();

    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    reply.raw.once('close', abort);
    try {
      const target = await confirmReleaseTarget(provider, submitted, lockId);
      const pending = provider.listPendingAllocations?.();
      const hasPending = Boolean(target && pending?.length && pendingForSession({
        providerId: provider.id, connected: true, canMutate: true, accounts: [], sessions: [], forwards: [],
        pendingAllocations: pending,
      }, target.session));
      if (
        !target ||
        hasPending ||
        runs.getSessionReleaseHold(target.session, lockId) ||
        registry.getComputeProvider(providerId) !== provider ||
        reply.raw.destroyed
      ) return changed();

      await provider.releaseConfirmedSession({
        ...target, deadlineMs: Date.now() + 8_000, signal: cancellation.signal,
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'compute_session_changed') return changed();
      return reply.code(502).send({ ok: false, error: '停卡结果未能确认，请重新核查会话状态' });
    } finally {
      reply.raw.off('close', abort);
      await lock.dispose();
    }
  });
}
