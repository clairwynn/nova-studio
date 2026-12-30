import net from 'node:net';

export const DEFAULT_COMFY_PORT = 8188;
export const RESERVED_COMFY_PORTS: ReadonlySet<number> = new Set([8080]);
export const MIN_FORWARD_PORT = 1024;
export const MAX_FORWARD_PORT = 65535;

export type PortOccupiedChecker = (port: number) => Promise<boolean>;

export interface PortValidationResult {
  ok: boolean;
  error?: string;
}

export interface PortCheckResult {
  port: number;
  valid: boolean;
  occupied: boolean;
  available: boolean;
  suggestedPort: number | null;
  managedByComfy: boolean;
  error?: string;
}

export function validateForwardPort(port: number): PortValidationResult {
  if (!Number.isInteger(port) || port < MIN_FORWARD_PORT || port > MAX_FORWARD_PORT) {
    return { ok: false, error: '端口必须是 1024~65535 之间的整数' };
  }
  if (RESERVED_COMFY_PORTS.has(port)) {
    return { ok: false, error: '端口 8080 为 Colab 系统保留端口，请使用 8188 等其他端口' };
  }
  return { ok: true };
}

export function isLocalPortOccupied(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const done = (inUse: boolean) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(inUse);
    };
    sock.setTimeout(500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

export async function suggestAvailablePort(
  preferredPort: number,
  isOccupied: PortOccupiedChecker = isLocalPortOccupied,
  opts?: { maxScan?: number; excludePorts?: ReadonlySet<number> },
): Promise<number | null> {
  const maxScan = Math.max(1, Math.min(opts?.maxScan ?? 100, 1000));
  const startPort =
    Number.isInteger(preferredPort) && preferredPort >= MIN_FORWARD_PORT && preferredPort <= MAX_FORWARD_PORT
      ? preferredPort
      : DEFAULT_COMFY_PORT;

  for (let offset = 0; offset < maxScan; offset++) {
    const candidate =
      startPort + offset <= MAX_FORWARD_PORT
        ? startPort + offset
        : MIN_FORWARD_PORT + ((startPort + offset - MAX_FORWARD_PORT - 1) % (MAX_FORWARD_PORT - MIN_FORWARD_PORT + 1));
    if (!validateForwardPort(candidate).ok) continue;
    if (opts?.excludePorts?.has(candidate)) continue;
    const busy = await isOccupied(candidate);
    if (!busy) return candidate;
  }
  return null;
}

export async function checkPortAvailability(
  port: number,
  opts?: { isPortOccupied?: PortOccupiedChecker; managedPorts?: ReadonlySet<number>; maxScan?: number },
): Promise<PortCheckResult> {
  const checker = opts?.isPortOccupied ?? isLocalPortOccupied;
  const validation = validateForwardPort(port);
  if (!validation.ok) {
    const fallbackBase = port === 8080 ? DEFAULT_COMFY_PORT : DEFAULT_COMFY_PORT;
    const suggestedPort = await suggestAvailablePort(fallbackBase, checker, { maxScan: opts?.maxScan });
    return {
      port,
      valid: false,
      occupied: false,
      available: false,
      suggestedPort,
      managedByComfy: false,
      error: validation.error,
    };
  }

  if (opts?.managedPorts?.has(port)) {
    return {
      port,
      valid: true,
      occupied: false,
      available: true,
      suggestedPort: null,
      managedByComfy: true,
    };
  }

  const occupied = await checker(port);
  if (!occupied) {
    return {
      port,
      valid: true,
      occupied: false,
      available: true,
      suggestedPort: null,
      managedByComfy: false,
    };
  }

  const suggestedPort = await suggestAvailablePort(port + 1, checker, {
    maxScan: opts?.maxScan,
    excludePorts: new Set([port]),
  });
  return {
    port,
    valid: true,
    occupied: true,
    available: false,
    suggestedPort,
    managedByComfy: false,
    error: suggestedPort
      ? `本机端口 :${port} 已被占用，可切换至空闲端口 :${suggestedPort}`
      : `本机端口 :${port} 已被占用，请更换其他空闲端口`,
  };
}
