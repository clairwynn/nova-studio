import { expect, it, vi } from 'vitest';
import { createQuitGuardController, type QuitGuardDeps } from '../src/components/quitGuardCheck.js';

const sessionsPath = '/api/core/compute/sessions?fresh=1&includeRuns=1';
const healthPath = '/api/core/health';

function guard(late: unknown, early: unknown, complete = true) {
  const requests: string[] = [];
  const fetchJson: QuitGuardDeps['fetchJson'] = async <T>(url: string) => {
    requests.push(url);
    if (url === sessionsPath) return { sessions: [], errors: [], complete, runsActive: await late } as T;
    if (url === healthPath) return { ok: true, runsActive: early } as T;
    throw new Error(url);
  };
  const confirmQuit = vi.fn(async () => {});
  const onPrompt = vi.fn();
  const controller = createQuitGuardController({
    fetchJson, withRunSnapshot: true, confirmQuit, onPrompt,
    onDesktopQuitRequested: async () => () => {},
  });
  return { controller, requests, confirmQuit, onPrompt };
}

it.each([
  [0, 0, true, 'quit'], [0, 1, true, 'prompt'], [2, 0, true, 'prompt'], [0, 0, false, 'prompt'],
  [undefined, 0, true, 'prompt'], [-1, 0, true, 'prompt'], [0.2, 0, true, 'prompt'],
  ['0', 0, true, 'prompt'], [0, null, true, 'prompt'], [0, '0', true, 'prompt'],
] as const)('checks both counts and completeness (%s, %s, %s)', async (late, early, complete, action) => {
  const h = guard(late, early, complete);
  const pending = h.controller.checkBeforeQuit();
  expect(h.requests).toEqual([sessionsPath, healthPath]);
  expect((await pending)?.action).toBe(action);
  expect(h.confirmQuit).toHaveBeenCalledTimes(action === 'quit' ? 1 : 0);
  expect(h.onPrompt).toHaveBeenCalledTimes(action === 'prompt' ? 1 : 0);
});

it('drops both in-flight results when the parallel quit request is cancelled', async () => {
  let release!: () => void;
  const h = guard(new Promise<number>((resolve) => { release = () => resolve(0); }), 0);
  const pending = h.controller.checkBeforeQuit();
  expect(h.requests).toEqual([sessionsPath, healthPath]);
  h.controller.cancelQuit();
  release();
  expect(await pending).toBeNull();
  expect(h.confirmQuit).not.toHaveBeenCalled();
  expect(h.onPrompt).not.toHaveBeenCalled();
});
