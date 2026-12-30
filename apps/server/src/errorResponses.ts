import type { FastifyInstance } from 'fastify';
import { sanitizeLifecycleMessage } from '@stelaxis/core';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value);
const safeCode = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(v) ? v : null;

function fallback(status: number) {
  if (status === 400) return '请求格式或字段无效';
  if (status === 401 || status === 403) return '此请求未获授权';
  if (status === 404) return '请求的资源不存在';
  if (status === 409) return '状态已改变，请刷新后重试';
  if (status === 413) return '提交的内容超过大小限制';
  if (status === 415) return '请求格式不受支持';
  if (status === 429) return '请求过于频繁，请稍后重试';
  return status >= 500 ? '本机服务未完成此次请求' : '操作未完成';
}

// Keep the original error shape for existing callers. New clients can always read code and message.
export function errorBody(payload: unknown, status: number): unknown {
  if (!record(payload) || (status < 400 && payload.ok !== false)) return payload;
  const nested = record(payload.error) ? payload.error : undefined;
  const code = safeCode(payload.code) ?? safeCode(nested?.code) ??
    (status >= 400 ? 'HTTP_' + status : 'OPERATION_FAILED');
  const candidate = [payload.message, nested?.message, payload.error, payload.fact]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const message = (candidate && sanitizeLifecycleMessage(candidate)) || fallback(status);
  const result = { ...payload, ok: false, code, message };
  if (nested) return { ...result, error: { ...nested, code, message } };
  return typeof payload.error === 'string' ? { ...result, error: message } : result;
}

export function registerErrorResponses(app: FastifyInstance) {
  app.setErrorHandler((error, req, reply) => {
    const problem = record(error) ? error : {};
    const value = problem.statusCode;
    const status = typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600 ? value : 500;
    const message = fallback(status);
    if (status >= 500) req.log.error({ code: 'SERVER_REQUEST_FAILED' });
    return reply.code(status).send({ ok: false, code: safeCode(problem.code) ?? 'HTTP_' + status, message, error: message });
  });
  app.addHook('preSerialization', async (req, reply, body: unknown) => {
    if (!req.url.startsWith('/api/')) return body;
    // A completed diagnostic report uses ok for the health of the checks.
    if (reply.statusCode === 200 && req.routeOptions.url === '/api/core/diagnostics' &&
        record(body) && Array.isArray(body.checks)) return body;
    return errorBody(body, reply.statusCode);
  });
}
