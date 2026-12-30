import type { OutgoingMessage } from 'node:http';
import type { EventBus } from '@stelaxis/core';
import type { StelaxisEvent } from '@stelaxis/plugin-sdk';
import type { FastifyInstance } from 'fastify';
import { isTrustedOrigin } from './loopbackAccess.js';

const MAX_CLIENT_BUFFER = 1024 * 1024;
const WINDOW_MS = 70;
const MAX_BATCH_BYTES = MAX_CLIENT_BUFFER / 4;

interface Frame { bytes: Buffer; progressKey?: string }
interface Connection {
  push(frames: readonly Frame[], combined: Buffer): void;
  close(): void;
}

export function registerEventStream(app: FastifyInstance, events: EventBus) {
  const connections = new Map<OutgoingMessage, Connection>();
  let maxPendingBytes = 0;
  let slowConsumers = 0;
  let timer: NodeJS.Timeout | undefined;
  let pending: Frame[] = [];
  let pendingBytes = 0;
  const progressSlots = new Map<string, number>();

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending.length) return;
    const frames = pending;
    const bytes = Buffer.concat(frames.map(frame => frame.bytes), pendingBytes);
    pending = [];
    pendingBytes = 0;
    progressSlots.clear();
    for (const client of connections.values()) client.push(frames, bytes);
  }

  function broadcast(event: StelaxisEvent) {
    if (!connections.size) return;
    const bytes = Buffer.from(`event: stelaxis\ndata: ${JSON.stringify(event)}\n\n`);
    if (event.type !== 'run.log' && event.type !== 'storage.download.progress') {
      flush();
      const frame = { bytes };
      for (const client of connections.values()) client.push([frame], bytes);
      return;
    }
    // Preserve completed/failed phase transitions. Only merge repetitions within a phase.
    const progressKey = event.type === 'storage.download.progress'
      ? JSON.stringify([event.runId, event.progress.taskId, event.progress.stage]) : undefined;
    const index = progressKey === undefined ? undefined : progressSlots.get(progressKey);
    if (index !== undefined) {
      pendingBytes -= pending[index]!.bytes.length;
      pending[index] = { bytes, progressKey };
    } else {
      if (progressKey !== undefined) progressSlots.set(progressKey, pending.length);
      pending.push({ bytes, progressKey });
    }
    pendingBytes += bytes.length;
    if (pendingBytes >= MAX_BATCH_BYTES || pending.length >= 128) flush();
    else timer ??= setTimeout(flush, WINDOW_MS).unref();
  }

  const subscription = events.subscribeAll(broadcast);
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

    const deferred = new Map<string, Buffer>();
    const write = (bytes: Buffer) => {
      if (stream.destroyed || stream.writableEnded) return;
      if (stream.writableLength + bytes.length > MAX_CLIENT_BUFFER) {
        slowConsumers++;
        stream.destroy();
        close();
        return;
      }
      stream.write(bytes);
      maxPendingBytes = Math.max(maxPendingBytes, stream.writableLength);
    };
    const push = (frames: readonly Frame[], combined: Buffer) => {
      if (stream.destroyed || stream.writableEnded) return;
      try {
        if (!deferred.size && stream.writableLength + combined.length <= MAX_CLIENT_BUFFER / 2) {
          write(combined);
          return;
        }
        for (const { bytes, progressKey } of frames) {
          if (progressKey === undefined) write(bytes);
          else if (bytes.length <= 4096 && (deferred.size < 64 || deferred.has(progressKey))) {
            deferred.set(progressKey, bytes);
          }
        }
        drain();
      } catch {
        stream.destroy();
        close();
      }
    };
    const drain = () => {
      for (const [key, bytes] of deferred) {
        if (stream.writableLength + bytes.length > MAX_CLIENT_BUFFER / 2) break;
        deferred.delete(key);
        write(bytes);
      }
    };
    const ping = setInterval(() => {
      if (stream.writableLength < MAX_CLIENT_BUFFER / 2) write(Buffer.from(`: heartbeat ${Date.now()}\n\n`));
    }, 20_000);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      connections.delete(stream);
      deferred.clear();
      clearInterval(ping);
      stream.off('drain', drain);
      stream.off('close', close);
      req.raw.off('aborted', close);
      if (!stream.destroyed && !stream.writableEnded) stream.end();
    };
    connections.set(stream, { push, close });
    stream.on('drain', drain);
    stream.once('close', close);
    req.raw.once('aborted', close);
  });

  return {
    close: async () => {
      subscription.dispose();
      flush();
      const ended = Array.from(connections, ([stream, client]) => new Promise<void>((resolve) => {
        if (stream.destroyed || stream.writableFinished) {
          client.close();
          resolve();
          return;
        }
        const timeout = setTimeout(() => stream.destroy(), 250).unref();
        const complete = () => {
          clearTimeout(timeout);
          stream.off('finish', complete);
          stream.off('close', complete);
          resolve();
        };
        stream.once('finish', complete);
        stream.once('close', complete);
        client.close();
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
