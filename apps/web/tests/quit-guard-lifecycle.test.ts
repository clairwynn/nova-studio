import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { QuitGuardModal } from '../src/components/QuitGuardModal.js';
import { createQuitGuardController, type AggregatedSessionsResponse, type CoreHealthResponse, type QuitGuardDeps, type QuitGuardState } from '../src/components/quitGuardCheck.js';

const SESSIONS_URL = '/api/core/compute/sessions?fresh=1';
const IDLE_S: AggregatedSessionsResponse = { providersCount: 1, complete: true, sessions: [], errors: [] };
const healthOf = (runsActive: number): CoreHealthResponse => ({ ok: true, runsActive });
const IDLE_H = healthOf(0);
const idleFetch: QuitGuardDeps['fetchJson'] = async <T>(url: string): Promise<T> => (url === SESSIONS_URL ? IDLE_S : IDLE_H) as T;

type Step<T> = () => Promise<T> | T;
type Stage = 'sessions' | 'health';
type OldMode = 'idle' | 'active' | 'error';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((res) => { resolve = res; }), resolve };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); };
const gated = <T>(gate: Promise<void>, value: T, err?: string): Step<T> =>
  async () => { await gate; if (err) throw new Error(err); return value; };

function queuedFetch(sessions: Step<AggregatedSessionsResponse>[], health: Step<CoreHealthResponse>[]) {
  let [s, h] = [0, 0];
  const fetchJson: QuitGuardDeps['fetchJson'] = async <T>(url: string): Promise<T> =>
    (url === SESSIONS_URL ? await (sessions[s++]?.() ?? IDLE_S) : await (health[h++]?.() ?? IDLE_H)) as T;
  return { fetchJson, counts: () => ({ s, h }) };
}

function cancelRaceFetch(stage: Stage, oldMode: OldMode, g1: Promise<void>, newRuns: number, g2?: Promise<void>) {
  const err = oldMode === 'error' ? `old ${stage} fail` : undefined;
  const s1 = stage === 'sessions' ? gated(g1, IDLE_S, err) : () => IDLE_S;
  const s2 = g2 ? gated(g2, IDLE_S) : () => IDLE_S;
  const hNew: Step<CoreHealthResponse> = () => healthOf(newRuns);
  return queuedFetch([s1, s2], stage === 'health' ? [gated(g1, healthOf(oldMode === 'active' ? 3 : 0), err), hNew] : [hNew]);
}

function setup(opts: {
  fetchJson?: QuitGuardDeps['fetchJson']; confirmQuit?: () => Promise<void>;
  onPrompt?: (state: QuitGuardState) => void; onDesktopQuitRequested?: (handler: () => void) => Promise<() => void>;
}) {
  let quitHandler: (() => void) | null = null;
  const unlisten = vi.fn(() => { quitHandler = null; });
  const confirmQuit = vi.fn<() => Promise<void>>(opts.confirmQuit ?? (async () => {}));
  const onPrompt = vi.fn<(state: QuitGuardState) => void>(opts.onPrompt ?? (() => {}));
  const [onClose, onCheckStart] = [vi.fn<() => void>(), vi.fn<() => void>()];
  const controller = createQuitGuardController({
    fetchJson: opts.fetchJson ?? idleFetch, confirmQuit, onCheckStart, onPrompt, onClose,
    onDesktopQuitRequested: opts.onDesktopQuitRequested ?? (async (fn) => { quitHandler = fn; return unlisten; }),
  });
  const qp = () => ({ quits: confirmQuit.mock.calls.length, prompts: onPrompt.mock.calls.length });
  return { controller, confirmQuit, onPrompt, onClose, onCheckStart, unlisten, qp, emitQuit: () => quitHandler?.() };
}

describe('QuitGuardController lifecycle, cancellation, mutex, retry, and QuitGuardModal bindings', () => {
  it('suppresses late retry idle/error results after unmount or confirmExplicitQuit without extra health', async () => {
    for (const outcome of ['unmount-idle', 'unmount-error', 'explicit-idle', 'explicit-error'] as const) {
      for (const stage of ['sessions', 'health'] as const) {
        const gate = deferred();
        const err = outcome.endsWith('error') ? `late ${stage} error` : undefined;
        const q = queuedFetch(
          [() => { throw new Error('first query failed'); }, stage === 'sessions' ? gated(gate.promise, IDLE_S, err) : () => IDLE_S],
          [() => IDLE_H, stage === 'health' ? gated(gate.promise, IDLE_H, err) : () => IDLE_H],
        );
        const h = setup({ fetchJson: q.fetchJson });
        const unmount = h.controller.mount();
        await h.controller.checkBeforeQuit();
        expect(h.onPrompt).toHaveBeenCalledTimes(1);
        const req = h.controller.checkBeforeQuit(); await flush();
        if (outcome.startsWith('explicit')) await h.controller.confirmExplicitQuit(); else unmount();
        gate.resolve();
        expect([await req, q.counts().h, h.qp()]).toEqual([
          null, stage === 'sessions' ? 1 : 2, { quits: outcome.startsWith('explicit') ? 1 : 0, prompts: 1 },
        ]);
        unmount();
      }
    }
  });

  it('aborts in-flight check on cancelQuit and preserves new check protection when old finishes first', async () => {
    for (const mode of ['idle', 'error'] as const) {
      const gate = deferred();
      const q = queuedFetch([gated(gate.promise, IDLE_S, mode === 'error' ? 'cancelled' : undefined)], []);
      const h = setup({ fetchJson: q.fetchJson });
      const req = h.controller.checkBeforeQuit(); await flush();
      h.controller.cancelQuit();
      expect([h.onClose.mock.calls.length, h.controller.isChecking()]).toEqual([1, false]);
      gate.resolve();
      expect([await req, q.counts().h, h.qp()]).toEqual([null, 0, { quits: 0, prompts: 0 }]);
    }

    for (const stage of ['sessions', 'health'] as const) {
      for (const oldMode of ['idle', 'active', 'error'] as const) {
        const [g1, g2] = [deferred(), deferred()];
        const q = cancelRaceFetch(stage, oldMode, g1.promise, oldMode === 'active' ? 0 : 1, g2.promise);
        const h = setup({ fetchJson: q.fetchJson });
        const req1 = h.controller.checkBeforeQuit(); await flush();
        h.controller.cancelQuit();
        expect([h.onClose.mock.calls.length, h.controller.isChecking()]).toEqual([1, false]);
        const req2 = h.controller.checkBeforeQuit(); await flush();
        g1.resolve();
        expect([await req1, h.controller.isChecking(), await h.controller.checkBeforeQuit(), q.counts().s, h.qp()]).toEqual([
          null, true, null, 2, { quits: 0, prompts: 0 },
        ]);
        if (stage === 'sessions') expect(q.counts().h).toBe(0);
        g2.resolve();
        expect([(await req2)?.action, h.controller.isChecking(), q.counts().h, h.qp()]).toEqual([
          oldMode === 'active' ? 'quit' : 'prompt', false, stage === 'sessions' ? 1 : 2,
          { quits: oldMode === 'active' ? 1 : 0, prompts: oldMode === 'active' ? 0 : 1 },
        ]);
      }
    }
  });

  it('ignores old requests settling after new request and handles multi-round cancel stress cleanly', async () => {
    for (const stage of ['sessions', 'health'] as const) {
      for (const newAction of ['prompt', 'quit'] as const) {
        for (const oldMode of ['idle', 'active', 'error'] as const) {
          const g1 = deferred();
          const q = cancelRaceFetch(stage, oldMode, g1.promise, newAction === 'quit' ? 0 : 1);
          const h = setup({ fetchJson: q.fetchJson });
          const req1 = h.controller.checkBeforeQuit(); await flush();
          h.controller.cancelQuit();
          expect((await h.controller.checkBeforeQuit())?.action).toBe(newAction);
          const hAfter2 = q.counts().h;
          g1.resolve();
          expect([await req1, q.counts().h, h.qp()]).toEqual([
            null, hAfter2, { quits: newAction === 'quit' ? 1 : 0, prompts: newAction === 'prompt' ? 1 : 0 },
          ]);
        }
      }
    }

    const [g1, g2, g3] = [deferred(), deferred(), deferred()];
    const q = queuedFetch(
      [gated(g1.promise, IDLE_S), () => IDLE_S, gated(g3.promise, IDLE_S)],
      [gated(g2.promise, IDLE_H, 'req2 err'), () => healthOf(2)],
    );
    const h = setup({ fetchJson: q.fetchJson });
    const r1 = h.controller.checkBeforeQuit(); await flush(); h.controller.cancelQuit();
    const r2 = h.controller.checkBeforeQuit(); await flush(); h.controller.cancelQuit();
    const r3 = h.controller.checkBeforeQuit(); await flush();
    g2.resolve();
    expect([await r2, h.controller.isChecking(), await h.controller.checkBeforeQuit(), q.counts().s]).toEqual([null, true, null, 3]);
    g3.resolve();
    const res3 = await r3;
    expect([res3?.action, res3?.state.activeRunsCount]).toEqual(['prompt', 2]);
    g1.resolve();
    expect([await r1, q.counts().h, h.qp()]).toEqual([null, 2, { quits: 0, prompts: 1 }]);
  });

  it('recovers after idempotent unmount/remount and cleans up stale async desktop listeners', async () => {
    const [g1, g2, g3] = [deferred(), deferred(), deferred()];
    const q = queuedFetch(
      [gated(g1.promise, IDLE_S), gated(g2.promise, IDLE_S), gated(g3.promise, IDLE_S, 'stale mount3'), () => IDLE_S],
      [() => healthOf(1), () => IDLE_H],
    );
    const h = setup({ fetchJson: q.fetchJson });
    const u1 = h.controller.mount(); await flush();
    const req1 = h.controller.checkBeforeQuit(); await flush();
    u1(); u1();
    expect([h.unlisten.mock.calls.length, h.controller.isChecking()]).toEqual([1, false]);
    const u2 = h.controller.mount(); await flush();
    h.emitQuit(); await flush();
    g1.resolve();
    expect([await req1, h.controller.isChecking(), q.counts().h]).toEqual([null, true, 0]);
    g2.resolve(); await flush();
    expect([h.controller.isChecking(), h.qp()]).toEqual([false, { quits: 0, prompts: 1 }]);
    const req3 = h.controller.checkBeforeQuit(); await flush();
    u2();
    const u3 = h.controller.mount(); await flush();
    h.emitQuit(); await flush();
    g3.resolve();
    expect([await req3, h.qp()]).toEqual([null, { quits: 1, prompts: 1 }]);
    u3();

    const reg1 = deferred<() => void>();
    const [unlisten1, unlisten2] = [vi.fn<() => void>(), vi.fn<() => void>()];
    const captured: (() => void)[] = [];
    const qa = queuedFetch([], []);
    const hAsync = setup({
      fetchJson: qa.fetchJson,
      onDesktopQuitRequested: (fn) => { captured.push(fn); return captured.length === 1 ? reg1.promise : Promise.resolve(unlisten2); },
    });
    hAsync.controller.mount()();
    const unmount2 = hAsync.controller.mount(); await flush();
    reg1.resolve(unlisten1); await flush();
    captured[0]?.(); await flush();
    expect([unlisten1.mock.calls.length, qa.counts().s, hAsync.onCheckStart.mock.calls.length]).toEqual([1, 0, 0]);
    captured[1]?.(); await flush();
    unmount2();
    expect([hAsync.confirmQuit.mock.calls.length, unlisten2.mock.calls.length]).toEqual([1, 1]);
  });

  it('enforces single confirmation mutex and recovers from confirmQuit failures across all paths', async () => {
    const cGate = deferred();
    const qd = queuedFetch([], []);
    const hD = setup({ fetchJson: qd.fetchJson, confirmQuit: () => cGate.promise });
    const ps = [hD.controller.confirmExplicitQuit(), hD.controller.confirmExplicitQuit(), hD.controller.confirmExplicitQuit()];
    expect([hD.confirmQuit.mock.calls.length, hD.onClose.mock.calls.length]).toEqual([1, 1]);
    cGate.resolve(); await Promise.all(ps);
    await hD.controller.confirmExplicitQuit();
    expect([await hD.controller.checkBeforeQuit(), hD.confirmQuit.mock.calls.length, qd.counts().s]).toEqual([null, 1, 0]);

    for (const shouldReject of [false, true] as const) {
      const autoGate = deferred();
      let n = 0;
      const hMix = setup({ confirmQuit: async () => { if (++n === 1) { await autoGate.promise; if (shouldReject) throw new Error('ipc busy'); } } });
      const autoReq = hMix.controller.checkBeforeQuit(); await flush();
      await hMix.controller.confirmExplicitQuit();
      expect(hMix.confirmQuit).toHaveBeenCalledTimes(1);
      autoGate.resolve();
      const autoRes = await autoReq;
      if (!shouldReject) expect([autoRes?.action, hMix.onPrompt.mock.calls.length]).toEqual(['quit', 0]);
      else {
        expect([autoRes?.action, hMix.onPrompt.mock.calls.length, autoRes?.state.checkError?.includes('ipc busy')]).toEqual(['prompt', 1, true]);
        await hMix.controller.confirmExplicitQuit(); await hMix.controller.confirmExplicitQuit();
        expect(hMix.confirmQuit).toHaveBeenCalledTimes(2);
      }
    }

    let [autoN, reN, expN] = [0, 0, 0];
    const hAuto = setup({ confirmQuit: async () => { if (++autoN === 1) throw new Error('bridge down'); } });
    const failRes = await hAuto.controller.checkBeforeQuit();
    expect([failRes?.action, failRes?.state.checkError?.includes('bridge down')]).toEqual(['prompt', true]);
    expect([(await hAuto.controller.checkBeforeQuit())?.action, await hAuto.controller.checkBeforeQuit(), hAuto.confirmQuit.mock.calls.length]).toEqual(['quit', null, 2]);

    const reGate = deferred();
    let rePs: Promise<void>[] = [];
    const hRe = setup({
      confirmQuit: async () => { if (++reN === 1) throw new Error('first auto fail'); await reGate.promise; },
      onPrompt: () => { rePs = [hRe.controller.confirmExplicitQuit(), hRe.controller.confirmExplicitQuit()]; },
    });
    await hRe.controller.checkBeforeQuit();
    const re3 = hRe.controller.confirmExplicitQuit();
    expect(hRe.confirmQuit).toHaveBeenCalledTimes(2);
    reGate.resolve(); await Promise.all([...rePs, re3]);
    await hRe.controller.confirmExplicitQuit();
    expect(hRe.confirmQuit).toHaveBeenCalledTimes(2);

    const hExp = setup({ confirmQuit: async () => { if (++expN === 1) throw new Error('explicit quit failed'); } });
    await expect(hExp.controller.confirmExplicitQuit()).rejects.toThrow('explicit quit failed');
    await hExp.controller.confirmExplicitQuit(); await hExp.controller.confirmExplicitQuit();
    expect([await hExp.controller.checkBeforeQuit(), hExp.confirmQuit.mock.calls.length]).toEqual([null, 2]);

    for (const action of ['cancel', 'unmount'] as const) {
      const gate = deferred();
      let n = 0;
      const hAbort = setup({ confirmQuit: async () => { if (++n === 1) { await gate.promise; throw new Error('late confirm fail'); } } });
      const unmount = hAbort.controller.mount();
      const req = hAbort.controller.checkBeforeQuit(); await flush();
      if (action === 'cancel') hAbort.controller.cancelQuit(); else unmount();
      gate.resolve();
      expect([await req, hAbort.onPrompt.mock.calls.length]).toEqual([null, 0]);
      const u2 = action === 'unmount' ? hAbort.controller.mount() : unmount;
      expect([(await hAbort.controller.checkBeforeQuit())?.action, hAbort.confirmQuit.mock.calls.length]).toEqual(['quit', 2]);
      u2();
    }
  });

  it('supports cancelPendingCheck without closing modal and verifies QuitGuardModal controller bindings', async () => {
    for (const stage of ['sessions', 'health'] as const) {
      for (const mode of ['idle', 'error'] as const) {
        const gate = deferred();
        const err = mode === 'error' ? 'pending err' : undefined;
        const q = queuedFetch(
          [stage === 'sessions' ? gated(gate.promise, IDLE_S, err) : () => IDLE_S],
          [stage === 'health' ? gated(gate.promise, IDLE_H, err) : () => IDLE_H],
        );
        const h = setup({ fetchJson: q.fetchJson });
        const req = h.controller.checkBeforeQuit(); await flush();
        h.controller.cancelPendingCheck();
        expect([h.onClose.mock.calls.length, h.controller.isChecking()]).toEqual([0, false]);
        gate.resolve();
        expect([await req, q.counts().h, h.qp()]).toEqual([null, stage === 'sessions' ? 0 : 1, { quits: 0, prompts: 0 }]);
      }
    }

    expect(typeof QuitGuardModal).toBe('function');
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/components/QuitGuardModal.tsx'), 'utf8');
    expect(src).toMatch(/<Modal[\s\S]*onClose=\{\(\)\s*=>\s*!stopping\s*&&\s*!stoppingRef\.current\s*&&\s*!confirming\s*&&\s*!controller\.isConfirming\(\)\s*&&\s*controller\.cancelQuit\(\)\}/);
    expect(src).toMatch(/onClick=\{\(\)\s*=>\s*controller\.cancelQuit\(\)\}>\s*取消退出/);
    expect(src).toMatch(/onConfirmStart:[\s\S]*?setOpen\(false\);[\s\S]*?onClose:[\s\S]*?setOpen\(false\);/);
    expect(src.match(/setOpen\(false\)/g)).toHaveLength(4);
    expect(src.match(/setOpen\(true\)/g)).toHaveLength(1);
    expect(src).not.toMatch(/on(?:Close|Click)=\{[^}]*setOpen\(false\)/);
    expect(src).toMatch(/handleStopAllAndQuit[\s\S]*?controller\.isActionable\(promptEpoch\)[\s\S]*?controller\.getLatestPromptState\(promptEpoch\)[\s\S]*?validateDesktopQuitRequest[\s\S]*?recheckQuitStopTargets[\s\S]*?stillAuthorized\(review.state\)[\s\S]*?\/api\/core\/compute\/stop[\s\S]*?controller\.syncRemainingBillingSessions\(promptEpoch, remaining\)[\s\S]*?controller\.confirmExplicitQuit\(\);/);
    expect(src).toMatch(/handleExplicitQuit[\s\S]*?controller\.isActionable\(promptEpoch\)[\s\S]*?controller\.confirmExplicitQuit\(\);/);
  });
});
