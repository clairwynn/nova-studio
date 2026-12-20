#!/usr/bin/env node
/**
 * Nova Studio 2.0 Stdio MCP Server (`nova-mcp.mjs`, zero external dependencies).
 * Exposes provider-agnostic Nova Studio kernel & compute control tools over JSON-RPC 2.0 stdio,
 * gated by Nova Studio's two-stage external control switches in System Settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function resolveTokenFile() {
  if (process.env.NOVA_DATA_DIR) {
    return path.join(path.resolve(process.env.NOVA_DATA_DIR), 'control-token.json');
  }
  const candidates = [path.join(path.resolve(__dirname, '..', 'data'), 'control-token.json')];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'NovaStudio', 'data', 'control-token.json'));
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof meta.token === 'string' && meta.token && isPidAlive(meta.pid)) return file;
    } catch {
      // ignore
    }
  }
  return candidates.find((f) => fs.existsSync(f)) || candidates[0];
}

const TOOLS = [
  { name: 'nova_status', method: 'GET', path: 'status', description: 'Get Nova Studio kernel, installed plugins, active compute providers, and active provider status (works even with 0 plugins)', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'nova_accounts', method: 'GET', path: 'accounts', description: 'List saved accounts for the active (or specified) compute provider', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'nova_sessions', method: 'GET', path: 'sessions', description: 'List active cloud compute sessions and port forwards', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'nova_usage', method: 'GET', path: 'usage', description: 'Fetch fresh compute unit / quota balances and burn rates across saved accounts', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  { name: 'nova_refresh', method: 'POST', path: 'refresh', description: 'Force refresh accounts, sessions, and usage for the active compute provider', inputSchema: { type: 'object', properties: { providerId: { type: 'string' } } } },
  {
    name: 'nova_start',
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
    name: 'nova_stop',
    method: 'POST',
    path: 'stop',
    description: 'Stop a running Colab session and end CU billing',
    inputSchema: {
      type: 'object',
      properties: { sessionName: { type: 'string' }, endpoint: { type: 'string' }, accountId: { type: 'string' } },
    },
  },
  {
    name: 'nova_extend',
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
    name: 'nova_set_auto_stop',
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
    name: 'nova_cancel_auto_stop',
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
    name: 'nova_forward',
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
    name: 'nova_close_forward',
    method: 'POST',
    path: 'close-forward',
    description: 'Close a local port forward',
    inputSchema: { type: 'object', properties: { localPort: { type: 'number' } }, required: ['localPort'] },
  },
  {
    name: 'nova_switch_account',
    method: 'POST',
    path: 'switch-account',
    description: 'Switch active Google Colab account',
    inputSchema: { type: 'object', properties: { accountId: { type: 'string' } }, required: ['accountId'] },
  },
  {
    name: 'nova_exec',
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
    name: 'nova_cancel',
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
  const tokenFile = resolveTokenFile();
  if (!fs.existsSync(tokenFile)) {
    return { isError: true, data: { ok: false, error: { code: 'not_running', message: 'Nova Studio desktop kernel is not running' } } };
  }
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  } catch (err) {
    return { isError: true, data: { ok: false, error: { code: 'invalid_token_file', message: err.message } } };
  }
  const timeoutMs = tool.path === 'exec' || tool.path === 'start' ? 600_000 : 45_000;
  const queryStr =
    tool.method === 'GET' && args && typeof args.providerId === 'string' && args.providerId
      ? `?providerId=${encodeURIComponent(args.providerId)}`
      : '';
  const res = await fetch(`http://127.0.0.1:${meta.port || 8675}/api/control/${tool.path}${queryStr}`, {
    method: tool.method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${meta.token}`,
      ...(tool.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    body: tool.method === 'POST' ? JSON.stringify(args ?? {}) : undefined,
  });
  const rawText = await res.text();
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
        serverInfo: { name: 'nova-studio', version: '2.0.0' },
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
        result: { isError: true, content: [{ type: 'text', text: err.message }] },
      });
    }
  } else {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` } });
  }
});
