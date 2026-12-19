#!/usr/bin/env node
/**
 * Nova Studio 2.0 Stdio MCP Server (`nova-mcp.mjs`, zero external dependencies).
 * Exposes 14 Google Colab compute tools over JSON-RPC 2.0 stdio, gated by Nova Studio's
 * two-stage external control switches in System Settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.NOVA_DATA_DIR
  ? path.resolve(process.env.NOVA_DATA_DIR)
  : path.resolve(__dirname, '..', 'data');
const tokenFile = path.join(dataDir, 'control-token.json');

const TOOLS = [
  { name: 'nova_status', method: 'GET', path: 'status', description: 'Get Nova Studio Colab environment, accounts, sessions, and guard status', inputSchema: { type: 'object', properties: {} } },
  { name: 'nova_accounts', method: 'GET', path: 'accounts', description: 'List saved Google Colab accounts and active account', inputSchema: { type: 'object', properties: {} } },
  { name: 'nova_sessions', method: 'GET', path: 'sessions', description: 'List active Colab GPU/TPU sessions and port forwards', inputSchema: { type: 'object', properties: {} } },
  { name: 'nova_usage', method: 'GET', path: 'usage', description: 'Fetch fresh Compute Unit (CU) balances and burn rates across saved accounts', inputSchema: { type: 'object', properties: {} } },
  { name: 'nova_refresh', method: 'POST', path: 'refresh', description: 'Force refresh accounts, sessions, and CU usage', inputSchema: { type: 'object', properties: {} } },
  { name: 'nova_start', method: 'POST', path: 'start', description: 'Provision a new Colab GPU/TPU session', inputSchema: { type: 'object', properties: { hardware: { type: 'string' }, sessionName: { type: 'string' }, highMem: { type: 'boolean' }, minVramMib: { type: 'number' } }, required: ['hardware'] } },
  { name: 'nova_stop', method: 'POST', path: 'stop', description: 'Stop a running Colab session and end CU billing', inputSchema: { type: 'object', properties: { sessionName: { type: 'string' }, endpoint: { type: 'string' }, accountId: { type: 'string' } } } },
  { name: 'nova_extend', method: 'POST', path: 'extend', description: 'Extend auto-stop deadline for a managed Colab session', inputSchema: { type: 'object', properties: { sessionName: { type: 'string' }, bySec: { type: 'number' } }, required: ['sessionName'] } },
  { name: 'nova_set_auto_stop', method: 'POST', path: 'set-auto-stop', description: 'Arm auto-stop watchdog deadline in seconds', inputSchema: { type: 'object', properties: { sessionName: { type: 'string' }, inSec: { type: 'number' } }, required: ['sessionName', 'inSec'] } },
  { name: 'nova_forward', method: 'POST', path: 'forward', description: 'Open OpenSSH local port forward to a Colab session (port 8080 blocked)', inputSchema: { type: 'object', properties: { sessionName: { type: 'string' }, remotePort: { type: 'number' }, localPort: { type: 'number' }, healthPath: { type: 'string' } }, required: ['sessionName', 'remotePort'] } },
  { name: 'nova_close_forward', method: 'POST', path: 'close-forward', description: 'Close a local port forward', inputSchema: { type: 'object', properties: { localPort: { type: 'number' } }, required: ['localPort'] } },
  { name: 'nova_switch_account', method: 'POST', path: 'switch-account', description: 'Switch active Google Colab account', inputSchema: { type: 'object', properties: { accountId: { type: 'string' } }, required: ['accountId'] } },
  { name: 'nova_exec', method: 'POST', path: 'exec', description: 'Run Bash or Python code on a running Colab session', inputSchema: { type: 'object', properties: { sessionName: { type: 'string' }, language: { type: 'string', enum: ['bash', 'python'] }, code: { type: 'string' } }, required: ['sessionName', 'code'] } },
  { name: 'nova_cancel', method: 'POST', path: 'cancel', description: 'Cancel an active provisioning task', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] } },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function callControl(tool, args) {
  if (!fs.existsSync(tokenFile)) {
    return { ok: false, error: 'Nova Studio desktop kernel is not running' };
  }
  const meta = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  const res = await fetch(`http://127.0.0.1:${meta.port || 8675}/api/control/${tool.path}`, {
    method: tool.method,
    headers: {
      Authorization: `Bearer ${meta.token}`,
      ...(tool.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    body: tool.method === 'POST' ? JSON.stringify(args ?? {}) : undefined,
  });
  return res.json();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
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
      const data = await callControl(tool, req.params?.arguments ?? {});
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: { isError: true, content: [{ type: 'text', text: err.message }] },
      });
    }
  }
});
