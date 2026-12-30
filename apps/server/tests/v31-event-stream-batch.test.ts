import { get, type IncomingMessage } from 'node:http';
import Fastify from 'fastify';
import { EventBus } from '@stelaxis/core';
import type { StelaxisEvent } from '@stelaxis/plugin-sdk';
import { expect, it } from 'vitest';
import { registerEventStream } from '../src/eventStream.js';

function connect(port: number, signal: AbortSignal) {
  return new Promise<{ stream: IncomingMessage; frames: StelaxisEvent[] }>((resolve, reject) => {
    get({ host: '127.0.0.1', port, path: '/api/core/events', signal }, (stream) => {
      let buffer = '';
      const frames: StelaxisEvent[] = [];
      stream.setEncoding('utf8');
      stream.on('data', (text: string) => {
        buffer += text;
        const segments = buffer.split('\n\n');
        buffer = segments.pop() ?? '';
        for (const segment of segments) {
          if (segment.startsWith('event: connected\n')) resolve({ stream, frames });
          if (segment.startsWith('event: stelaxis\ndata: ')) frames.push(JSON.parse(segment.slice(22)) as StelaxisEvent);
        }
      });
      stream.on('error', reject);
    }).on('error', reject);
  });
}

it('coalesces progress and delivers all log frames to each listener', async () => {
  const app = Fastify();
  const events = new EventBus();
  const stream = registerEventStream(app, events);
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 5000);
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('No isolated SSE port');
    const clients = await Promise.all([connect(address.port, controller.signal), connect(address.port, controller.signal)]);
    for (let index = 1; index <= 3; index++) {
      events.emit({
        type: 'run.log', runId: 'fixture', entry: {
          id: index, runId: 'fixture', seq: index, message: String(index), level: 'info',
          createdAt: 1, step: null, loss: null,
        },
      });
      events.emit({
        type: 'storage.download.progress', runId: 'fixture', progress: {
          taskId: 'offline', assetRole: 'model', sourceLabel: 'fixture', downloadedBytes: index,
          totalBytes: 10, speedBytesPerSec: 1, stage: 'downloading', cacheHit: false,
        },
      });
    }
    await expect.poll(() => clients.map(client => client.frames.length)).toEqual([4, 4]);
    expect(clients[1]?.frames).toEqual(clients[0]?.frames);
    expect(clients[0]?.frames.map(frame =>
      frame.type === 'run.log' ? frame.entry.seq : frame.type === 'storage.download.progress' ? frame.progress.downloadedBytes : -1,
    )).toEqual([1, 3, 2, 3]);
    for (const client of clients) client.stream.destroy();
  } finally {
    clearTimeout(deadline);
    await stream.close();
    controller.abort();
    await app.close();
  }
});
