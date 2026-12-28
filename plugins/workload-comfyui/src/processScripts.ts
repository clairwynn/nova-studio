import type {ComfyCustomNodeSpec} from './comfyPresets.js';
import {shQuote} from './helpers.js';

export function buildInstallScript(
  comfyRef: string,
  nodes: ComfyCustomNodeSpec[],
  extraPip: string[],
  driveOutDir?: string,
): string {
  const lines = [
    'set -euo pipefail',
    'if [ ! -d /content/ComfyUI/.git ]; then',
    '  git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git /content/ComfyUI',
    'fi',
    'cd /content/ComfyUI',
    `git fetch --depth 1 -- origin ${shQuote(comfyRef)}`,
    'git checkout FETCH_HEAD',
    'pip install -q -r requirements.txt',
    `mkdir -p /content/ComfyUI/user/default/workflows /content/ComfyUI/models/loras/stelaxis /content/ComfyUI/models /content/ComfyUI/custom_nodes${driveOutDir ? ` ${shQuote(driveOutDir)}` : ''}`,
  ];
  for (const node of nodes) {
    const dir = shQuote(`/content/ComfyUI/custom_nodes/${node.name}`);
    const repo = shQuote(node.repoUrl);
    const ref = shQuote(node.ref);
    lines.push(
      `if [ ! -d ${dir}/.git ]; then git clone --depth 1 -- ${repo} ${dir}; fi`,
      `git -C ${dir} fetch --depth 1 -- origin ${ref}`,
      `git -C ${dir} checkout FETCH_HEAD`,
    );
    if (node.installRequirements !== false) {
      lines.push(`if [ -f ${dir}/requirements.txt ]; then pip install -q -r ${dir}/requirements.txt; fi`);
    }
  }
  if (extraPip.length > 0) lines.push(`pip install -q -- ${extraPip.map(shQuote).join(' ')}`);
  return lines.join('\n');
}

export function buildStartComfyScript(driveOutDir?: string, fresh=false): string {
  const guard=fresh?
    'if curl -fsS --max-time 3 http://127.0.0.1:8188/system_stats >/dev/null 2>&1; then echo COMFY_READY; exit 0; fi':
    `python3 -I -B - <<'STELAXIS_PID'
from pathlib import Path
import os,signal
pid=Path('/content/comfyui.pid')
if pid.is_file() and not pid.is_symlink():
    raw=pid.read_text().strip()
    if raw.isdecimal() and 1<int(raw)<2**31:
        process=Path('/proc')/raw
        if process.exists():
            args=(process/'cmdline').read_bytes().split(bytes([0]))
            if (process/'cwd').resolve()!=Path('/content/ComfyUI') or args[1:6]!=[b'main.py',b'--listen',b'127.0.0.1',b'--port',b'8188']:
                raise SystemExit('未确认进程归属，保留现有服务')
            if b'STELAXIS_MANAGED_COMFY=1' not in (process/'environ').read_bytes().split(bytes([0])):
                raise SystemExit('非本应用启动的服务，禁止重启')
            os.kill(int(raw),signal.SIGTERM)
STELAXIS_PID
if curl -fsS --max-time 3 http://127.0.0.1:8188/system_stats >/dev/null 2>&1; then
  for i in $(seq 1 15); do
    if ! curl -fsS --max-time 2 http://127.0.0.1:8188/system_stats >/dev/null 2>&1; then break; fi
    if [ "$i" = "15" ]; then exit 1; fi
    sleep 1
  done
fi`;
  const outputArg = driveOutDir ? `--output-directory ${shQuote(driveOutDir)}` : '';
  return `set -euo pipefail
${guard}
cat <<'SH' > /content/_start_comfy.sh
#!/usr/bin/env bash
trap 'rm -f /content/comfy_secrets.env' EXIT
if [ -f /content/comfy_secrets.env ]; then
  chmod 600 /content/comfy_secrets.env
  set -a; source /content/comfy_secrets.env; set +a
  rm -f /content/comfy_secrets.env
fi
cd /content/ComfyUI
if [ -x /content/.stelaxis/comfy-venv/bin/python3 ]; then export PATH=/content/.stelaxis/comfy-venv/bin:$PATH; fi
export STELAXIS_MANAGED_COMFY=1
exec python3 main.py --listen 127.0.0.1 --port 8188 ${outputArg}
SH
chmod +x /content/_start_comfy.sh
setsid bash /content/_start_comfy.sh > /content/comfyui.log 2>&1 < /dev/null &
echo $! > /content/comfyui.pid
for i in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8188/system_stats >/dev/null 2>&1; then echo "COMFY_READY"; exit 0; fi
  sleep 2
done
echo "COMFY_TIMEOUT" >&2
exit 1`;
}
