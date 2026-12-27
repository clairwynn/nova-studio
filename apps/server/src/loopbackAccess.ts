import cors from '@fastify/cors';
import type { FastifyInstance } from 'fastify';

const trustedOrigins = new Set([
  'http://localhost:5173', 'http://127.0.0.1:5173',
  'http://localhost:8675', 'http://127.0.0.1:8675', 'http://[::1]:8675',
  'http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost',
]);

export function isLoopbackAuthority(host: string): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

export function isTrustedOrigin(origin: string | undefined, host?: string): boolean {
  if (!origin) return false;
  if (trustedOrigins.has(origin)) return true;
  if (!host || !isLoopbackAuthority(host)) return false;
  const sameOrigin = `http://${host.toLowerCase()}`;
  return origin.toLowerCase() === sameOrigin || origin.toLowerCase() === sameOrigin + '/';
}

export async function registerLoopbackAccess(app: FastifyInstance, isReady: () => boolean): Promise<void> {
  app.addHook('onRequest', async (req, reply) => {
    const host = typeof req.headers.host === 'string' ? req.headers.host : '';
    if (!isLoopbackAuthority(host)) {
      return reply.code(403).send({ ok: false, error: { code: 'forbidden_host', message: '拒绝非本机 Host 访问' } });
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const trusted = isTrustedOrigin(origin, host);
    if (origin !== undefined && !trusted) {
      return reply.code(403).send({ ok: false, error: { code: 'forbidden_origin', message: '拒绝跨站 Origin 访问' } });
    }
    if (req.method === 'OPTIONS' && req.headers['access-control-request-private-network'] === 'true' && trusted) {
      reply.header('Access-Control-Allow-Private-Network', 'true');
    }
    const isSafe = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
    const bearerControl = req.url.startsWith('/api/control/') &&
      typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ');
    if (!isSafe && req.headers['sec-fetch-site'] === 'cross-site' && !trusted && !bearerControl) {
      return reply.code(403).send({ ok: false, error: { code: 'csrf_blocked', message: '拒绝跨站写操作请求' } });
    }
    if (!isReady()) {
      return reply.code(503).send({ ok: false, error: { code: 'kernel_unavailable', message: '微内核尚未就绪' } });
    }
  });

  await app.register(cors, {
    delegator: (request, done) => {
      const host = typeof request.headers.host === 'string' ? request.headers.host : undefined;
      const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
      done(null, {
        origin: isTrustedOrigin(origin, host) ? origin : false,
        methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      });
    },
  });
}
