import type { FastifyInstance } from 'fastify';

export async function listenLoopback(
  app: FastifyInstance, host: string, preferredPort: number, allowFallback: boolean,
): Promise<number> {
  try {
    await app.listen({ host, port: preferredPort });
  } catch (error) {
    if (!allowFallback || !preferredPort || !(error instanceof Error) ||
      !('code' in error) || error.code !== 'EADDRINUSE') throw error;
    await app.listen({ host, port: 0 });
  }
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('微内核未绑定有效地址');
  return address.port;
}
