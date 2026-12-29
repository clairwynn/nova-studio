import { createServer } from 'node:net';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { listenLoopback } from '../src/listenLoopback.js';

it('falls back only for an opted-in desktop and leaves the occupied port alone', async () => {
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  const address = other.address();
  if (!address || typeof address === 'string') throw new Error('Failed to allocate fixture port');
  const desktop = Fastify({ logger: false });
  const strict = Fastify({ logger: false });
  desktop.get('/api/core/health', () => ({ product: 'Stelaxis' }));
  try {
    const port = await listenLoopback(desktop, '127.0.0.1', address.port, true);
    expect(port).not.toBe(address.port);
    expect(other.address()).toEqual(address);
    const response = await fetch(`http://127.0.0.1:${port}/api/core/health`);
    expect(await response.json()).toEqual({ product: 'Stelaxis' });
    await expect(listenLoopback(strict, '127.0.0.1', address.port, false))
      .rejects.toMatchObject({ code: 'EADDRINUSE' });
  } finally {
    await Promise.all([desktop.close(), strict.close(), new Promise<void>(resolve => other.close(() => resolve()))]);
  }
});
