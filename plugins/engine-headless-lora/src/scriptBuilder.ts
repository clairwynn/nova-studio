import type { RemoteTrainContext, TrainJobSpec } from '@nova/plugin-sdk';
import { parseOptionalSeed } from './configValidation.js';
import { shQuote, validateGitRef, validateRepoUrl } from './security.js';

export const GRACEFUL_STOP_MARKER = '/content/.nova_graceful_stop';
export const GRACEFUL_STOP_WAIT_SEC = 90;

export function buildInstallScriptText(
  repoUrl: string,
  pinnedRef: string,
  goodRef: string,
  uvTimeout: number,
): string {
  const repo = shQuote(validateRepoUrl(repoUrl));
  const ref = shQuote(validateGitRef(pinnedRef));
  const fallbackGood = shQuote(validateGitRef(goodRef));
  return `set -euo pipefail
export UV_HTTP_TIMEOUT=${uvTimeout}
if [ ! -d /content/nova_trainer_kernel/.git ]; then
  git clone --depth 1 ${repo} /content/nova_trainer_kernel
fi
cd /content/nova_trainer_kernel
git remote set-url origin ${repo}
if ! (git fetch --depth 1 origin ${ref} && (git checkout ${ref} || git checkout FETCH_HEAD)); then
  echo "[!] NOVA_INSTALL_REF_FAILED ref="${ref}" last_known_good="${fallbackGood} >&2
  exit 1
fi
python3 - <<'PY'
import sys
sys.path.insert(0, '/content/nova_trainer_kernel')
from manager import detect, env, ffmpeg, spec as spec_mod, uvbin
det = detect.detect()
sp = spec_mod.build_spec(det)
uv = uvbin.ensure_uv()
env.ensure_venv(uv, sp)
ffmpeg.ensure_ffmpeg()
print('[+] 无头训练内核安装完成 (manager.spec.build_spec)')
PY`;
}

export function buildLaunchScriptText(runCtx: RemoteTrainContext, spec?: TrainJobSpec): string {
  const qSecrets = shQuote(runCtx.remoteSecretsPath);
  const qCfg = shQuote(`${runCtx.remoteRunDir}/job_config.yaml`);
  const qExit = shQuote(`${runCtx.remoteRunDir}/train.exit`);
  const qStop = shQuote(GRACEFUL_STOP_MARKER);
  const seed = spec ? parseOptionalSeed(spec.extraConfig?.seed) : undefined;
  const seedLine = seed !== undefined ? `export PYTHONHASHSEED=${seed}\n` : '';
  return `#!/usr/bin/env bash
set -euo pipefail
rc_written=0
cleanup() {
  local st=$?
  rm -f ${qSecrets}
  if [ "$rc_written" -eq 0 ]; then
    echo "$st" > ${qExit}
  fi
}
trap cleanup EXIT
rm -f ${qStop}
if [ -f ${qSecrets} ]; then
  chmod 600 ${qSecrets}
  set -a
  source ${qSecrets}
  set +a
  rm -f ${qSecrets}
fi
cd /content/nova_trainer_kernel
${seedLine}set +e
.venv/bin/python run.py ${qCfg}
rc=$?
echo "$rc" > ${qExit}
rc_written=1
exit $rc`;
}

export function buildSmokeTestScriptText(spec: TrainJobSpec, runCtx: RemoteTrainContext): string {
  const qSecrets = shQuote(runCtx.remoteSecretsPath);
  const qCfg = shQuote(`${runCtx.remoteRunDir}/job_config.yaml`);
  const qSmokeCfg = shQuote(`${runCtx.remoteRunDir}/smoke_config.yaml`);
  const qDataset = shQuote(runCtx.remoteDatasetDir);
  const qJob = shQuote(spec.jobName);
  return `#!/usr/bin/env bash
set -euo pipefail
cleanup() {
  rm -f ${qSecrets} ${qSmokeCfg}
}
trap cleanup EXIT
if [ -f ${qSecrets} ]; then
  chmod 600 ${qSecrets}
  set -a
  source ${qSecrets}
  set +a
  rm -f ${qSecrets}
fi
test -x /content/nova_trainer_kernel/.venv/bin/python
test -d ${qDataset}
test -f ${qCfg}
cd /content/nova_trainer_kernel
NOVA_CFG=${qCfg} NOVA_SMOKE_CFG=${qSmokeCfg} NOVA_JOB=${qJob} .venv/bin/python - <<'PY'
import os, torch, yaml
assert torch.cuda.is_available(), "CUDA GPU unavailable"
props = torch.cuda.get_device_properties(0)
print(f"[smoke] GPU={props.name} VRAM={props.total_memory / (1024**3):.1f}GB job={os.environ['NOVA_JOB']}")
with open(os.environ['NOVA_CFG'], 'r', encoding='utf-8') as f:
    doc = yaml.safe_load(f)
for proc in doc.get('config', {}).get('process', []):
    proc.setdefault('train', {})['steps'] = 2
    proc['train']['disable_sampling'] = True
    proc.setdefault('save', {})['save_every'] = 2
with open(os.environ['NOVA_SMOKE_CFG'], 'w', encoding='utf-8') as f:
    yaml.safe_dump(doc, f, sort_keys=False)
PY
.venv/bin/python run.py ${qSmokeCfg}
echo "[+] NOVA_SMOKE_TEST_OK"`;
}

export function buildGracefulStopScriptText(runCtx: RemoteTrainContext): string {
  const qGlobalFlag = shQuote(GRACEFUL_STOP_MARKER);
  const qRunFlag = shQuote(`${runCtx.remoteRunDir}/.nova_graceful_stop`);
  const qPid = shQuote(`${runCtx.remoteRunDir}/train.pid`);
  const qRunId = shQuote(runCtx.runId);
  return `#!/usr/bin/env bash
# Executed with ignoreCancel: true so cancellation never aborts graceful checkpoint save.
set -u
printf '%s\\n' ${qRunId} > ${qGlobalFlag}
printf '%s\\n' ${qRunId} > ${qRunFlag} 2>/dev/null || true
if [ -f ${qPid} ]; then
  P=$(cat ${qPid} 2>/dev/null | tr -dc '0-9')
  if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then
    kill -USR1 -- -"$P" 2>/dev/null || kill -USR1 "$P" 2>/dev/null || true
    for _i in $(seq 1 ${GRACEFUL_STOP_WAIT_SEC}); do
      if ! kill -0 "$P" 2>/dev/null; then
        break
      fi
      sleep 1
    done
    if kill -0 "$P" 2>/dev/null; then
      kill -TERM -- -"$P" 2>/dev/null || kill -TERM "$P" 2>/dev/null || true
      sleep 5
      if kill -0 "$P" 2>/dev/null; then
        kill -KILL -- -"$P" 2>/dev/null || kill -KILL "$P" 2>/dev/null || true
      fi
    fi
  fi
fi
rm -f ${qGlobalFlag}`;
}

export function buildOnDemandSampleScriptText(runCtx: RemoteTrainContext, prompt: string): string {
  const qReq = shQuote(`${runCtx.remoteRunDir}/on_demand_sample.json`);
  const qOut = shQuote(runCtx.remoteOutputDir);
  const qPrompt = shQuote(prompt);
  return `#!/usr/bin/env bash
set -euo pipefail
NOVA_SAMPLE_REQ=${qReq} NOVA_SAMPLE_OUT=${qOut} NOVA_SAMPLE_PROMPT=${qPrompt} python3 - <<'PY'
import json, os, time
payload = {"prompt": os.environ["NOVA_SAMPLE_PROMPT"], "outputDir": os.environ["NOVA_SAMPLE_OUT"], "ts": int(time.time())}
with open(os.environ["NOVA_SAMPLE_REQ"], "w", encoding="utf-8") as f:
    json.dump(payload, f, ensure_ascii=False)
print("[+] NOVA_SAMPLE_REQUESTED")
PY`;
}
