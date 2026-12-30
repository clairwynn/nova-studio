import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { PluginContext } from '@stelaxis/plugin-sdk';
import { z } from 'zod';
import type { ColabDriver } from './driverTypes.js';
import { withManualSession } from './manualSessionRoute.js';
import { execWrite, invalidWrite } from './writeSchemas.js';

interface StreamReply {
  header(name: string, value: string): unknown;
  send(body: PassThrough): unknown;
}
function streamReply(value: unknown): value is StreamReply {
  return value !== null && typeof value === 'object' && 'header' in value && typeof value.header === 'function'
    && 'send' in value && typeof value.send === 'function';
}
const streamInput = z.object({ ticket: z.string().uuid() }).strict();
type Command = z.output<typeof execWrite>;
const TICKET_LIFETIME_MS = 15_000;

export function registerExecStreamRoutes(ctx: PluginContext, driver: ColabDriver, manualCommands: Map<string, AbortController>) {
  const tickets = new Map<string, { input: Command; expires: number }>();
  ctx.registerRoute({
    method: 'POST', path: '/exec/prepare',
    handler: (req) => {
      const parsed = execWrite.safeParse(req.body);
      if (!parsed.success) return invalidWrite('会话或命令参数无效');
      const now = Date.now();
      for (const [key, value] of tickets) if (value.expires <= now) tickets.delete(key);
      if (tickets.size >= 8 || manualCommands.size >= 8) return { status: 429, body: { ok: false, error: '命令执行槽位已满' } };
      const ticket = randomUUID();
      tickets.set(ticket, { input: parsed.data, expires: now + TICKET_LIFETIME_MS });
      return { body: { ok: true, ticket } };
    },
  });
  ctx.registerRoute({
    method: 'POST', path: '/exec/stream',
    handler: async (req) => {
      const parsed = streamInput.safeParse(req.body);
      if (!parsed.success) return invalidWrite('命令请求标识无效');
      const { ticket } = parsed.data;
      const command = tickets.get(ticket);
      tickets.delete(ticket);
      if (!command || command.expires <= Date.now()) return { status: 409, body: { ok: false, error: '命令请求已过期' } };
      const reply = req.rawReply;
      if (!streamReply(reply)) return { status: 501, body: { ok: false, error: '当前接口无法传输实时输出' } };
      const controller = new AbortController();
      manualCommands.set(ticket, controller);
      const signal = AbortSignal.any([req.signal, controller.signal]);
      try {
        const claimed = await withManualSession(ctx, driver, command.input, '快速执行', async (_target, session) => {
          if (!session || signal.aborted) return { ok: false, error: '无法确认当前会话' };
          const output = new PassThrough();
          const write = (row: unknown) => {
            if (!output.destroyed) output.write(JSON.stringify(row) + '\n');
          };
          reply.header('content-type', 'application/x-ndjson; charset=utf-8');
          reply.header('cache-control', 'no-store');
          reply.send(output);
          try {
            const { code, timeoutSec, language } = command.input;
            const result = await driver.exec(session, code, {
              timeoutMs: timeoutSec * 1000, signal, onOutput: (chunk) => write({ type: 'output', chunk }),
            }, language);
            write({ type: 'result', ...result });
          } catch {
            write({ type: 'result', ok: false, exitCode: null, error: '命令执行失败' });
          } finally {
            output.end();
          }
          return null;
        });
        return claimed.body === null ? { handled: true } : claimed;
      } finally {
        manualCommands.delete(ticket);
      }
    },
  });
}
