import { afterEach, expect, it } from 'vitest';
import fastify from 'fastify';
import { errorBody, registerErrorResponses } from '../src/errorResponses.js';
import { registerLoopbackAccess } from '../src/loopbackAccess.js';

const apps: ReturnType<typeof fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

it('preserves ordinary data and keeps V3 and legacy error fields in sync', () => {
  const regular = { ok: true, message: '完成' };
  expect(errorBody(regular, 200)).toBe(regular);
  const bytes = Buffer.from('private contents');
  expect(errorBody(bytes, 200)).toBe(bytes);
  expect(errorBody({ ok: false, fact: '资源已被引用', activeRuns: ['job'] }, 200)).toMatchObject({
    code: 'OPERATION_FAILED', message: '资源已被引用', activeRuns: ['job'],
  });
  const old = errorBody({ error: '模型包缺少 config.json' }, 400);
  expect(old).toEqual({ ok: false, code: 'HTTP_400', error: '模型包缺少 config.json', message: '模型包缺少 config.json' });
});

it('normalizes API denials, body parsing and exceptions without forwarding private arguments', async () => {
  const app = fastify({ logger: false });
  apps.push(app);
  registerErrorResponses(app);
  await registerLoopbackAccess(app, () => true);
  app.post('/api/test', () => { throw new Error('private-exception-value'); });
  app.get('/api/rejected', (_req, reply) =>
    reply.code(409).send({ error: '配置冲突 token=private-form-value', code: 'IN_USE', references: ['one'] }));
  const headers = { host: '127.0.0.1:8675', 'content-type': 'application/json' };
  const denied = await app.inject({ url: '/api/test', method: 'POST',
    headers: { ...headers, origin: 'https://example.invalid' }, payload: {} });
  expect(denied.statusCode).toBe(403);
  expect(denied.json()).toMatchObject({
    ok: false, code: 'forbidden_origin', message: '拒绝跨站 Origin 访问',
    error: { code: 'forbidden_origin', message: '拒绝跨站 Origin 访问' },
  });
  const invalid = await app.inject({ url: '/api/test', method: 'POST', headers, payload: '{"private-body-value":' });
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json()).toMatchObject({ ok: false, message: '请求格式或字段无效' });
  const failure = await app.inject({ url: '/api/test', method: 'POST', headers, payload: {} });
  expect(failure.statusCode).toBe(500);
  expect(failure.json()).toMatchObject({ ok: false, code: 'HTTP_500' });
  const conflict = await app.inject({ url: '/api/rejected', headers: { host: headers.host } });
  expect(conflict.json()).toMatchObject({ ok: false, code: 'IN_USE', references: ['one'] });
  for (const response of [denied, invalid, failure, conflict]) {
    expect(response.body).not.toContain('private-');
    expect(response.json().message).toBeTruthy();
  }
});
