import type { FastifyReply } from 'fastify';

interface ControlResponse {
  readonly sent: boolean;
  code(value: number): ControlResponse;
  status(value: number): ControlResponse;
  send(value: unknown): void;
}

// External control authenticates at the host. Keep raw sockets, the request
// and all of its authorization headers out of the provider route.
export function controlReply(reply: FastifyReply, signal: AbortSignal) {
  let closed = false;
  let status = 200;
  const code = (value: number): ControlResponse => {
    if (!Number.isInteger(value) || value < 200 || value > 599) throw new Error('响应状态码无效');
    status = value;
    return response;
  };
  const response = Object.freeze({
    code, status: code,
    get sent() { return reply.sent; },
    send(value: unknown) {
      if (closed || reply.sent || signal.aborted) throw new Error('控制请求已经结束');
      // Do not return FastifyReply from send(), including for chained calls.
      closed = true;
      void reply.code(status).send(value);
    },
  });
  return { response, close() { closed = true; } };
}
