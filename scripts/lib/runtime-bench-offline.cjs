if (process.env.STELAXIS_RUNTIME_BENCH_TRACE === '1') {
  process.stdout.write('STELAXIS_BENCH_PHASE ' + JSON.stringify({ phase: 'preload', uptimeMs: process.uptime() * 1000 }) + '\n');
}

const childProcess = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns');
const dnsPromises = require('node:dns/promises');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');

const loopbacks = new Set(['127.0.0.1', '::1']);
const blocked = path.join(process.env.STELAXIS_DATA_DIR, 'bench-offline-attempts.log');
function deny(kind) {
  fs.appendFileSync(blocked, kind + '\n', 'utf8');
  throw new Error('Isolated runtime benchmark forbids external connections and subprocesses');
}

for (const name of ['exec', 'execFile', 'spawn', 'fork', 'execSync', 'execFileSync', 'spawnSync']) {
  childProcess[name] = () => deny('process');
}
dgram.createSocket = () => deny('udp');
// All requests are issued by the parent, so the sidecar has no reason to dial.
net.Socket.prototype.connect = () => deny('tcp');
for (const scope of [dns, dnsPromises, dns.Resolver.prototype, dnsPromises.Resolver.prototype]) {
  for (const name of ['lookup', 'lookupService', 'resolve', 'reverse', 'resolve4', 'resolve6', 'resolveAny',
    'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt']) {
    if (typeof scope[name] !== 'function') continue;
    const original = scope[name];
    scope[name] = function (hostname, ...args) {
      if (name !== 'lookup' || !loopbacks.has(hostname)) return deny('dns');
      return Reflect.apply(original, this, [hostname, ...args]);
    };
  }
}
syncBuiltinESMExports();
