import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { computeSessionKey, ComputeStopRequestSchema, pendingForSession, type ComputeProvider } from '@stelaxis/plugin-sdk';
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
    // Count only after the slowest provider has answered. The desktop also checks
    // health in parallel, which by itself may predate a newly started run.
    const includeRuns = bypassCache && (req.query as { includeRuns?: unknown }).includeRuns === '1';
    return {
      ...overview,
      ...(includeRuns ? { runsActive: runs.countActiveRuns() } : {}),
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

  app.post('/api/core/compute/stop', (req, reply) => {
    const parsed = ComputeStopRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ ok: false, error: '缺少 providerId 或 session 参数' });
    return releaseVerifiedCompute(registry, runs, parsed.data, reply);
  });
}

/** Core and generic external stops share one identity check and physical endpoint lock. */
export async function releaseVerifiedCompute(registry: CoreCapabilityRegistry, runs: RunOrchestrator,
  body: ReturnType<typeof ComputeStopRequestSchema.parse> & Record<string, unknown>,
  reply: FastifyReply, externalProvider?: ComputeProvider) {
    const { providerId, session: submitted } = body;
    const provider = registry.getComputeProvider(providerId);
    const changed = () => reply.code(409).send({
      ok: false, code: 'compute_session_changed', error: '云端会话无法核实或已变化，本次未发出停卡命令',
    });
    if (!provider?.releaseConfirmedSession || (externalProvider && provider !== externalProvider)) return changed();
    const expected = parseReleaseIdentity(submitted, provider.id);
    if (!expected) return changed();
    if (externalProvider &&
        (('endpoint' in body && body.endpoint !== expected.endpoint) ||
         ('accountId' in body && body.accountId !== expected.accountId) ||
         ('sessionName' in body && body.sessionName !== expected.name))) return changed();

    // Acquire the physical endpoint lock before the live overview lookup to eliminate TOCTOU races.
    const lockId = (externalProvider ? 'control-' : 'quit-') + randomUUID();
    const key = computeSessionKey({ providerId: provider.id, endpoint: expected.endpoint, id: expected.id });
    const lock = runs.acquireSessionLock(key, lockId, externalProvider ? '核实外部停卡请求' : '退出前核实会话');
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
        !target || (externalProvider && target.expectedActiveAccountId !== expected.accountId) ||
        hasPending ||
        runs.getSessionLockOwner(key)?.ownerRunId !== lockId ||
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
}
