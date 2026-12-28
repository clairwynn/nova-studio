export const MAX_PENDING_LINE_CHARS = 262_144;
export const PENDING_TAIL_KEEP_CHARS = 8_192;

export function buildPollScript(remoteRunDir: string, logOffset: number): string {
  return `python3 - <<'PY'
import json, os
log_p = ${JSON.stringify(`${remoteRunDir}/train.log`)}
pid_p = ${JSON.stringify(`${remoteRunDir}/train.pid`)}
exit_p = ${JSON.stringify(`${remoteRunDir}/train.exit`)}
off = ${logOffset}
alive = False
if os.path.exists(pid_p):
    try:
        pid = int(open(pid_p).read().strip())
        os.kill(pid, 0)
        alive = True
    except Exception:
        alive = False
rc = None
if os.path.exists(exit_p):
    try:
        rc = int(open(exit_p).read().strip())
    except Exception:
        rc = 1
chunk = ''
new_off = off
sz = 0
partial = False
if os.path.exists(log_p):
    sz = os.path.getsize(log_p)
    if off < sz:
        with open(log_p, 'rb') as f:
            f.seek(off)
            raw = f.read(65536)
            has_more = (off + len(raw)) < sz
            if has_more or alive:
                nl = max(raw.rfind(b'\\n'), raw.rfind(b'\\r'))
                if nl >= 0:
                    raw = raw[:nl + 1]
                elif len(raw) == 65536:
                    i = len(raw) - 1
                    while i > 0 and (raw[i] & 0xC0) == 0x80 and (len(raw) - 1 - i) < 3:
                        i -= 1
                    b = raw[i]
                    need = 2 if 0xC0 <= b < 0xE0 else 3 if 0xE0 <= b < 0xF0 else 4 if 0xF0 <= b < 0xF8 else 1
                    if (len(raw) - i) < need and i > 0:
                        raw = raw[:i]
                elif alive:
                    raw = b''
                if nl < 0 and len(raw) > 0 and ((off + len(raw)) < sz or alive):
                    partial = True
            new_off = off + len(raw)
            chunk = raw.decode('utf-8', errors='replace')
print("STELAXIS_POLL:" + json.dumps({"offset": new_off, "size": sz, "alive": alive, "rc": rc, "chunk": chunk, "partial": partial}))
PY`;
}

export function appendPartialLine(pendingLine: string, chunk: string, appendInfo: (line: string) => void): string {
  const next = pendingLine + chunk;
  if (next.length <= MAX_PENDING_LINE_CHARS) return next;
  let splitAt = next.length - PENDING_TAIL_KEEP_CHARS;
  if (splitAt > 0) {
    const prevCode = next.charCodeAt(splitAt - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) splitAt -= 1;
  }
  const overflowPrefix = next.slice(0, splitAt).trim();
  if (overflowPrefix) appendInfo(overflowPrefix);
  return next.slice(splitAt);
}

export function sleepAbortableOrWake(ms: number, signal: AbortSignal, registerWake: (wake: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    let settled = false;
    const finish = () => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    registerWake(finish);
  });
}
