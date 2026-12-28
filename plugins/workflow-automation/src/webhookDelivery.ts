import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import type { WebhookTransport } from './types.js';

type Address = { address: string; family: number };
type Resolver = (host: string) => Promise<readonly Address[]>;

export function webhookDelivery(check: (url: string) => boolean,
  resolveHost: Resolver = host => lookup(host, { all: true })): WebhookTransport {
  return async req => {
    if (!check(req.url)) throw new Error('通知地址无效');
    const url = new URL(req.url);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const signal = AbortSignal.timeout(req.timeoutMs);
    const records = await Promise.race([resolveHost(host), new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('通知超时')), { once: true }))]);
    if (!records.length || records.some(({ address, family }) => !isIP(address) || isIP(address) !== family ||
        !check('https://' + (family === 6 ? '[' + address + ']' : address) + '/'))) {
      throw new Error('通知地址指向受限网络');
    }
    const pin = records.find(row => row.family === 4) ?? records[0]!;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const stream = request(url, { method: req.method, headers: req.headers, signal, family: pin.family, agent: false,
        lookup: (_name, _opts, done) => done(null, pin.address, pin.family) }, response => {
        const status = response.statusCode ?? 0;
        response.resume();
        resolve({ ok: status >= 200 && status < 300, status });
      });
      stream.once('error', () => reject(new Error('通知连接未完成')));
      stream.end(req.body);
    });
  };
}
