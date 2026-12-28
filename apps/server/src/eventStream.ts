import type { OutgoingMessage } from 'node:http';
import type { EventBus } from '@stelaxis/core';
import type { FastifyInstance } from 'fastify';
import { isTrustedOrigin } from './loopbackAccess.js';

const MAX_CLIENT_BUFFER = 1024 * 1024;

export function registerEventStream(app: FastifyInstance, events: EventBus) {
  const connections = new Map<OutgoingMessage, () => void>();
  let maxPendingBytes = 0;
  let slowConsumers = 0;
  app.get('/api/core/events', (req, reply) => {
    reply.hijack();
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    };
    if (origin && isTrustedOrigin(origin, host)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }
    const stream = reply.raw;
    stream.writeHead(200, headers);
    stream.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

    const write = (message: string) => {
      try {
        if (stream.destroyed || stream.writableEnded) return;
        // Bound each client before adding another event. Closed clients reconnect.
        if (stream.writableLength + Buffer.byteLength(message) > MAX_CLIENT_BUFFER) {
          slowConsumers++;
          stream.destroy();
          cleanup();
          return;
        }
        stream.write(message);
        maxPendingBytes = Math.max(maxPendingBytes, stream.writableLength);
      } catch {
        stream.destroy();
        cleanup();
      }
    };
    const subscription = events.subscribeAll((event) => write(`event: stelaxis\ndata: ${JSON.stringify(event)}\n\n`));
    const ping = setInterval(() => write(`: heartbeat ${Date.now()}\n\n`), 20_000);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      connections.delete(stream);
      clearInterval(ping);
      subscription.dispose();
      stream.off('close', cleanup);
      req.raw.off('aborted', cleanup);
      if (!stream.destroyed && !stream.writableEnded) stream.end();
    };
    connections.set(stream, cleanup);
    stream.once('close', cleanup);
    req.raw.once('aborted', cleanup);
  });

  return {
    close: async () => {
      const ended = Array.from(connections, ([stream, cleanup]) => new Promise<void>((resolve) => {
        if (stream.destroyed || stream.writableFinished) {
          cleanup();
          resolve();
          return;
        }
        const complete = () => {
          stream.off('finish', complete);
          stream.off('close', complete);
          resolve();
        };
        stream.once('finish', complete);
        stream.once('close', complete);
        cleanup();
      }));
      await Promise.all(ended);
    },
    snapshot: () => ({
      connections: connections.size,
      pendingBytes: Array.from(connections.keys()).reduce((sum, stream) => sum + stream.writableLength, 0),
      maxPendingBytes,
      slowConsumers,
    }),
  };
}
