import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import {
  BridgeFrameDecoder,
  encodeBridgeFrame,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_OPEN,
  FRAME_READY,
  type DecodedBridgeFrame,
  type ParsedProxyEndpoint,
} from './proxyDisplay.js';
import { stripAnsi, winPathToWsl } from './wslTransport.js';

export interface ActiveProxyChild {
  child: ChildProcess;
  signature: string;
  scheme: string;
  port: number;
  isAlive: () => boolean;
  kill: () => void;
}

export interface SpawnProxyChildOpts {
  distro: string;
  pluginRootDir: string;
  upstream: ParsedProxyEndpoint;
  upstreamFailureThreshold: number;
  isEpochCurrent: () => boolean;
  onUpstreamFailuresReached: () => void;
  onUnexpectedExit: () => void;
  onFailureDetail?: (detail: string) => void;
}

export async function spawnProxyBridgeChild(opts: SpawnProxyChildOpts): Promise<ActiveProxyChild | null> {
  if (!opts.isEpochCurrent()) return null;
  const sig = `${opts.distro}|${opts.upstream.scheme}://${opts.upstream.host}:${opts.upstream.port}`;
  const scriptWsl = winPathToWsl(path.join(opts.pluginRootDir, 'scripts', 'stelaxis_wsl_proxy_bridge.py'));
  const child = spawn('wsl.exe', ['-d', opts.distro, '--', '/usr/bin/env', 'python3', '-u', scriptWsl], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, WSL_UTF8: '1' },
  });
  child.stdin?.on('error', () => {});
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-2_048); });
  const publishFailure = () => {
    const safe = stripAnsi(stderr)
      .replace(/:\/\/[^\s/@]+@/g, '://[已隐藏]@')
      .replace(/([?&])(token|access_token|api_?key|key|secret|password|auth|sig)(=)[^&#\s]+/gi, '$1$2$3[已隐藏]')
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [已隐藏]')
      .replace(/(?:authorization|proxy-authorization|access[_-]?token|refresh[_-]?token|password|cookie)\s*[:=][^\n\r]+/gi, '[已隐藏]')
      .replace(/\b(?:hf_|ghp_|sk-|AIza|ya29\.)[A-Za-z0-9._-]+/g, '[已隐藏]').trim();
    if (safe) opts.onFailureDetail?.(safe.slice(-300));
  };

  const sockets = new Map<number, net.Socket>();
  const decoder = new BridgeFrameDecoder();
  let killedByOwner = false;
  let consecutiveFailures = 0;

  const sendToWsl = (frame: Buffer) => {
    if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(frame);
    }
  };

  const closeSocket = (connId: number, notifyWsl: boolean) => {
    const s = sockets.get(connId);
    if (s) {
      sockets.delete(connId);
      s.destroy();
    }
    if (notifyWsl) sendToWsl(encodeBridgeFrame(FRAME_CLOSE, connId));
  };

  const kill = () => {
    killedByOwner = true;
    for (const sock of sockets.values()) sock.destroy();
    sockets.clear();
    try {
      child.stdin?.end();
      child.kill();
    } catch {
      // ignore
    }
  };

  const readyPort = await new Promise<number | null>((resolve) => {
    let settled = false;
    const done = (port: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(port);
    };
    const timer = setTimeout(() => done(null), 8_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      let frames: DecodedBridgeFrame[];
      try {
        frames = decoder.push(chunk);
      } catch {
        kill();
        done(null);
        return;
      }
      for (const f of frames) {
        if (f.type === FRAME_READY) {
          done(f.connId);
        } else if (f.type === FRAME_OPEN) {
          let connected = false;
          const sock = net.createConnection({ host: opts.upstream.host, port: opts.upstream.port });
          sock.setNoDelay(true);
          sockets.set(f.connId, sock);
          sock.once('connect', () => {
            connected = true;
            consecutiveFailures = 0;
          });
          sock.on('data', (data: Buffer) => sendToWsl(encodeBridgeFrame(FRAME_DATA, f.connId, data)));
          sock.once('close', () => closeSocket(f.connId, true));
          sock.once('error', () => {
            closeSocket(f.connId, true);
            if (!connected && !killedByOwner && opts.isEpochCurrent()) {
              consecutiveFailures += 1;
              if (consecutiveFailures >= opts.upstreamFailureThreshold) {
                consecutiveFailures = 0;
                opts.onUpstreamFailuresReached();
              }
            }
          });
        } else if (f.type === FRAME_DATA) {
          const sock = sockets.get(f.connId);
          if (sock && !sock.destroyed) sock.write(f.payload);
        } else if (f.type === FRAME_CLOSE) {
          closeSocket(f.connId, false);
        }
      }
    });

    const onDeath = () => {
      const wasReady = settled;
      done(null);
      if (!killedByOwner) {
        for (const sock of sockets.values()) sock.destroy();
        sockets.clear();
        if (wasReady && opts.isEpochCurrent()) {
          publishFailure();
          opts.onUnexpectedExit();
        }
      }
    };
    child.once('error', onDeath);
    child.once('exit', onDeath);
  });

  if (!readyPort || !opts.isEpochCurrent()) {
    if (opts.isEpochCurrent()) publishFailure();
    kill();
    return null;
  }

  return {
    child,
    signature: sig,
    scheme: opts.upstream.scheme,
    port: readyPort,
    isAlive: () => !killedByOwner && !child.killed && child.exitCode === null,
    kill,
  };
}
