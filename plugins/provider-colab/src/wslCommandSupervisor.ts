import { shellQuote } from './wslTransport.js';

// The supervisor owns a new session for this command only. Closing stdin cancels it even if
// the caller disconnects before the command starts. Its own deadline covers host failures.
const supervisor = `import os, select, shutil, signal, subprocess, sys, time
if select.select([sys.stdin], [], [], 0)[0]:
    print("STELAXIS_COMMAND_CANCELLED_BEFORE_START", file=sys.stderr, flush=True)
    sys.exit(77)
bash = shutil.which("bash")
if not bash:
    sys.exit(77)
child = subprocess.Popen([bash, "-c", sys.argv[2]], stdin=subprocess.DEVNULL, start_new_session=True)
deadline = time.monotonic() + int(sys.argv[1])
while True:
    # Observe exit without reaping the process-group leader before signalling.
    done = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
    if done:
        sys.exit(child.wait())
    remaining = deadline - time.monotonic()
    if remaining <= 0 or select.select([sys.stdin], [], [], min(0.1, remaining))[0]:
        try:
            os.killpg(child.pid, signal.SIGTERM)
            # Keep the group leader unreaped throughout the ten-second grace
            # period so this process group ID cannot be reassigned.
            time.sleep(10)
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
        print("STELAXIS_COMMAND_TERMINATED", file=sys.stderr, flush=True)
        sys.exit(124 if remaining <= 0 else 130)`;

export function superviseWslCommand(script: string, timeoutSec: number): string {
  return `exec python3 -I -B -c ${shellQuote(supervisor)} ${timeoutSec} ${shellQuote(script)}`;
}
