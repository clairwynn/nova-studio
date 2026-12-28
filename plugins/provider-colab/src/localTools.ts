import type { LocalComputeTools, PluginSettingsStore } from '@stelaxis/plugin-sdk';
import { buildColabResolveSnippet, listWslDistros } from './wslRuntime.js';
import { runWslScript } from './wslTransport.js';

const marker = 'STELAXIS_LOCAL_TOOLS:';
export function parseLocalTools(stdout: string): LocalComputeTools {
  const result = stdout.trim().split(/\r?\n/).at(-1)?.match(/^STELAXIS_LOCAL_TOOLS:([012]):([01])$/);
  if (!result) return { wsl2: null, colabCli: null };
  const wsl2 = result[1] === '0' ? null : result[1] === '2';
  return { wsl2, colabCli: wsl2 === true ? result[2] === '1' : null };
}

// The normal provider health check also tests connectivity and may apply CLI patches.
// This probe does not invoke the CLI, patch files, resolve accounts or connect to a proxy.
export async function inspectLocalTools(
  settings: Pick<PluginSettingsStore, 'get'>, signal: AbortSignal,
): Promise<LocalComputeTools> {
  signal.throwIfAborted();
  if (process.env.STELAXIS_SKIP_TOOL_PROBE === '1') return { wsl2: null, colabCli: null };
  const distro = settings.get<string>('wslDistro', 'Ubuntu-24.04').trim() || 'Ubuntu-24.04';
  const cli = settings.get<string>('colabPath', '').trim();
  signal.throwIfAborted();
  if (!(await listWslDistros()).includes(distro)) return { wsl2: false, colabCli: null };
  signal.throwIfAborted();
  const script = [
    buildColabResolveSnippet(cli),
    'kernel=$(uname -r 2>/dev/null | tr A-Z a-z)',
    'case "$kernel" in *wsl2*|*microsoft-standard*) wsl=2 ;; *microsoft*) wsl=1 ;; *) wsl=0 ;; esac',
    'cli=0',
    'if [ -f "$STELAXIS_COLAB" ] && [ -x "$STELAXIS_COLAB" ]; then cli=1; fi',
    'printf "\\n' + marker + '%s:%s\\n" "$wsl" "$cli"',
  ].join('\n');
  const result = await runWslScript(distro, script, { signal, timeoutMs: 6000 });
  if (!result.ok) return { wsl2: null, colabCli: null };
  return parseLocalTools(result.stdout);
}
