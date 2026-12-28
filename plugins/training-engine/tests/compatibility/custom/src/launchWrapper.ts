import type { RemoteTrainContext, TrainJobSpec } from '@stelaxis/plugin-sdk';
import { renderEnvExports, shQuote } from './envBuilder.js';

const OPTIONAL_STRING_EXTRA_KEYS: readonly (readonly [string, string])[] = [
  ['trainEntrypoint', 'STELAXIS_TRAIN_ENTRYPOINT'],
  ['diffusersScript', 'STELAXIS_DIFFUSERS_SCRIPT'],
  ['kohyaScript', 'STELAXIS_KOHYA_SCRIPT'],
  ['sdScriptsDir', 'STELAXIS_SD_SCRIPTS_DIR'],
  ['launcherBin', 'STELAXIS_LAUNCHER_BIN'],
  ['baseModel', 'STELAXIS_BASE_MODEL'],
  ['pythonBin', 'STELAXIS_PYTHON_BIN'],
  ['debugDir', 'STELAXIS_DEBUG_DIR'],
];

const MAX_EXTRA_ENV_VAL_LEN = 1024;

export function buildOptionalTemplateEnvVars(spec: Pick<TrainJobSpec, 'extraConfig'>): Record<string, string> {
  const out: Record<string, string> = {};
  const extra = spec.extraConfig;
  if (!extra || typeof extra !== 'object') return out;
  for (const [key, envName] of OPTIONAL_STRING_EXTRA_KEYS) {
    const raw = extra[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_EXTRA_ENV_VAL_LEN || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
      continue;
    }
    out[envName] = trimmed;
  }
  const rawGrace = extra.stopGraceSec;
  if (rawGrace !== undefined && rawGrace !== null && rawGrace !== '') {
    const grace = Number(rawGrace);
    if (Number.isFinite(grace) && grace >= 1 && grace <= 300) {
      out.STELAXIS_STOP_GRACE_SEC = String(Math.round(grace));
    }
  }
  return out;
}

export function assembleLaunchScript(opts: {
  runCtx: RemoteTrainContext;
  envVars: Record<string, string>;
  renderedCommand: string;
}): string {
  const { runCtx, envVars, renderedCommand } = opts;
  const qRunDir = shQuote(runCtx.remoteRunDir);
  const qSecrets = shQuote(runCtx.remoteSecretsPath);
  const qOut = shQuote(runCtx.remoteOutputDir);
  const qPid = shQuote(`${runCtx.remoteRunDir}/train.pid`);
  const qExit = shQuote(`${runCtx.remoteRunDir}/train.exit`);
  const qTermMarker = shQuote(`${runCtx.remoteRunDir}/.stelaxis_term_requested`);
  const envBlock = renderEnvExports(envVars).join('\n');

  return `#!/usr/bin/env bash
set -euo pipefail
rc_written=0
term_received=0
child_pid=""
cleanup() {
  local st=$?
  rm -f ${qSecrets} ${qTermMarker}
  if [ "$rc_written" -eq 0 ]; then
    mkdir -p ${qRunDir} 2>/dev/null || true
    echo "$st" > ${qExit}
  fi
}
forward_term() {
  term_received=1
  case "$(uname -s 2>/dev/null || true)" in
    MINGW*|MSYS*|CYGWIN*)
      mkdir -p ${qRunDir} 2>/dev/null || true
      printf 'term\\n' > ${qTermMarker} 2>/dev/null || true
      local i=0
      while [ "$i" -lt 20 ] && [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; do
        sleep 0.05
        i=$((i + 1))
      done
      if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
        kill -TERM "$child_pid" 2>/dev/null || true
      fi
      ;;
    *)
      if [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
        kill -TERM "$child_pid" 2>/dev/null || true
      fi
      ;;
  esac
}
trap cleanup EXIT
trap forward_term TERM INT
${envBlock}
if [ -f ${qSecrets} ]; then
  chmod 600 ${qSecrets}
  set -a
  source ${qSecrets}
  set +a
  rm -f ${qSecrets}
fi
mkdir -p ${qRunDir} ${qOut}
rm -f ${qTermMarker}
echo "$$" > ${qPid}
set +e
(
  set -euo pipefail
  ${renderedCommand}
) &
child_pid=$!
wait "$child_pid"
rc=$?
while [ "$term_received" -eq 1 ]; do
  term_received=0
  wait "$child_pid"
  rc=$?
done
echo "$rc" > ${qExit}
rc_written=1
exit $rc`;
}
