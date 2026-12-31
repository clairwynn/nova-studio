#!/usr/bin/env node
/**
 * Stelaxis Stdio MCP Server (`stelaxis-mcp.mjs`, zero external dependencies).
 * Exposes provider-agnostic Stelaxis kernel & compute control tools over JSON-RPC 2.0 stdio,
 * gated by Stelaxis's two-stage external control switches in System Settings.
 */
import readline from 'node:readline';
import packageMeta from '../package.json' with { type: 'json' };
import { publicControlError, requestControl } from './lib/control-target.mjs';

const TOOLS = [
  { name: 'stelaxis_status', method: 'GET', path: 'status', description: 'Get Stelaxis kernel, installed plugins, active compute providers, and active provider status (works even with 0 plugins)', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'stelaxis_accounts', method: 'GET', path: 'accounts', description: 'List saved accounts for the active (or specified) compute provider', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'stelaxis_sessions', method: 'GET', path: 'sessions', description: 'List active cloud compute sessions and port forwards', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'stelaxis_usage', method: 'GET', path: 'usage', description: 'Fetch fresh compute unit / quota balances and burn rates across saved accounts', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'stelaxis_refresh', method: 'POST', path: 'refresh', description: 'Force refresh accounts, sessions, and usage for the active compute provider', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  {
    name: 'stelaxis_start',
    method: 'POST',
    path: 'start',
    description: 'Provision a new Colab GPU/TPU session',
    inputSchema: {
      type: 'object',
      properties: {
        hardware: { type: 'string' },
        sessionName: { type: 'string' },
        highMem: { type: 'boolean' },
        minVramMib: { type: 'number' },
        maxRuntimeSec: { type: 'number' },
        maxSpendCu: { type: 'number' },
        minBalanceCu: { type: 'number' },
        idleTimeoutSec: { type: 'number' },
        maxAttempts: { type: 'number' },
        retryIntervalSec: { type: 'number' },
      },
      required: ['hardware'],
    },
  },
  {
    name: 'stelaxis_stop',
    method: 'POST',
    path: 'stop',
    description: 'Stop a verified non-G4 Colab session using its current account and endpoint',
    inputSchema: {
      type: 'object',
      properties: { sessionName: { type: 'string' }, endpoint: { type: 'string' }, accountId: { type: 'string' } },
      required: ['accountId', 'endpoint'],
    },
  },
  {
    name: 'stelaxis_extend',
    method: 'POST',
    path: 'extend',
    description: 'Extend auto-stop deadline for a managed Colab session',
    inputSchema: {
      type: 'object',
      properties: {
        sessionName: { type: 'string' },
        endpoint: { type: 'string' },
        accountId: { type: 'string' },
        bySec: { type: 'number' },
      },
      required: ['sessionName'],
    },
  },
  {
    name: 'stelaxis_set_auto_stop',
    method: 'POST',
    path: 'set-auto-stop',
    description: 'Arm auto-stop watchdog deadline in seconds',
    inputSchema: {
      type: 'object',
      properties: {
        sessionName: { type: 'string' },
        endpoint: { type: 'string' },
        accountId: { type: 'string' },
        inSec: { type: 'number' },
      },
      required: ['sessionName', 'inSec'],
    },
  },
  {
    name: 'stelaxis_cancel_auto_stop',
    method: 'POST',
    path: 'cancel-auto-stop',
    description: 'Cancel scheduled auto-stop deadline while preserving idle watchdog if configured',
    inputSchema: {
      type: 'object',
      properties: { sessionName: { type: 'string' }, endpoint: { type: 'string' }, accountId: { type: 'string' } },
      required: ['sessionName'],
    },
  },
  {
    name: 'stelaxis_forward',
    method: 'POST',
    path: 'forward',
    description: 'Open OpenSSH local port forward to a Colab session (port 8080 blocked)',
    inputSchema: {
      type: 'object',
      properties: {
        sessionName: { type: 'string' },
        accountId: { type: 'string' },
        remotePort: { type: 'number' },
        localPort: { type: 'number' },
        healthPath: { type: 'string' },
      },
      required: ['sessionName', 'remotePort'],
    },
  },
  {
    name: 'stelaxis_close_forward',
    method: 'POST',
    path: 'close-forward',
    description: 'Close a local port forward',
    inputSchema: { type: 'object', properties: { localPort: { type: 'number' } }, required: ['localPort'] },
  },
  {
    name: 'stelaxis_switch_account',
    method: 'POST',
    path: 'switch-account',
    description: 'Switch active Google Colab account',
    inputSchema: { type: 'object', properties: { accountId: { type: 'string' } }, required: ['accountId'] },
  },
  {
    name: 'stelaxis_exec',
    method: 'POST',
    path: 'exec',
    description: 'Run Bash or Python code on a running Colab session',
    inputSchema: {
      type: 'object',
      properties: {
        sessionName: { type: 'string' },
        accountId: { type: 'string' },
        language: { type: 'string', enum: ['bash', 'python'] },
        code: { type: 'string' },
        timeoutSec: { type: 'number' },
      },
      required: ['sessionName', 'code'],
    },
  },
  {
    name: 'stelaxis_cancel',
    method: 'POST',
    path: 'cancel',
    description: 'Cancel an active provisioning task',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function callControl(tool, args) {
  const timeoutMs = tool.path === 'exec' || tool.path === 'start' ? 600_000 : 45_000;
  const queryStr =
    tool.method === 'GET' && args && typeof args.providerId === 'string' && args.providerId
      ? `?providerId=${encodeURIComponent(args.providerId)}`
      : '';
  const res = await requestControl(tool.path + queryStr, {
    method: tool.method,
    body: tool.method === 'POST' ? args ?? {} : undefined,
    timeoutMs,
  });
  const rawText = res.text;
  let data;
  try {
    data = rawText ? JSON.parse(rawText) : { ok: res.ok };
  } catch {
    data = { ok: res.ok, status: res.status, raw: rawText };
  }
  const isError = !res.ok || (typeof data === 'object' && data !== null && data.ok === false);
  return { isError, data };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const hasId = req && typeof req === 'object' && req.id !== undefined && req.id !== null;
  if (!hasId) {
    // JSON-RPC 2.0 notifications (e.g. notifications/initialized) require no response.
    return;
  }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'stelaxis', version: packageMeta.version },
      },
    });
  } else if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
  } else if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      },
    });
  } else if (req.method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === req.params?.name);
    if (!tool) {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Unknown tool: ${req.params?.name}` } });
      return;
    }
    try {
      const { isError, data } = await callControl(tool, req.params?.arguments ?? {});
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          ...(isError ? { isError: true } : {}),
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        },
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: publicControlError(err) }) }] },
      });
    }
  } else {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` } });
  }
});
