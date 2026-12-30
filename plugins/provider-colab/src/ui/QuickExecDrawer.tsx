import { readExecStream } from './execStream.js';
import React, { useEffect, useRef, useState } from 'react';
import { Play, Square, Terminal } from 'lucide-react';
import type { ComputeSession, PluginClientHost } from '@stelaxis/plugin-sdk';
import { Badge, Button, InspectorDrawer, SegmentedControl, TerminalLog, Textarea } from '@stelaxis/ui';

interface QuickExecDrawerProps {
  session: ComputeSession | null;
  onClose: () => void;
  host: PluginClientHost;
  pluginId: string;
}

const PRESETS: { label: string; lang: 'bash' | 'python'; code: string }[] = [
  { label: 'nvidia-smi', lang: 'bash', code: 'nvidia-smi' },
  { label: '磁盘空间', lang: 'bash', code: 'df -h /content' },
  { label: '查看 /content', lang: 'bash', code: 'ls -lah /content' },
  { label: '内存占用', lang: 'bash', code: 'free -h' },
  { label: 'PyTorch CUDA 检测', lang: 'python', code: 'import torch\nprint("CUDA:", torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else "")' },
];

export const QuickExecDrawer: React.FC<QuickExecDrawerProps> = ({ session, onClose, host, pluginId }) => {
  const [language, setLanguage] = useState<'bash' | 'python'>('bash');
  const [code, setCode] = useState('nvidia-smi');
  const [running, setRunning] = useState(false);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [outputLines, setOutputLines] = useState<{ seq: number; level?: string; message: string }[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef<string | null>(null);

  const cancelRemote = (runId: string | null) => {
    if (!runId) return;
    void host.fetchJson<{ ok: boolean }>('/api/plugins/' + pluginId + '/exec/cancel', {
      method: 'POST', body: JSON.stringify({ runId }),
    }).catch(() => {});
  };

  useEffect(() => {
    cancelRemote(requestIdRef.current);
    requestIdRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setRunning(false);
    setExitCode(null);
    setOutputLines([]);
  }, [session?.name]);

  useEffect(() => {
    return () => {
      cancelRemote(requestIdRef.current);
      requestIdRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const handleCancel = async () => {
    const runId = requestIdRef.current;
    if (!runId) { abortRef.current?.abort(); return; }
    try {
      const result = await host.fetchJson<{ ok: boolean }>('/api/plugins/' + pluginId + '/exec/cancel', {
        method: 'POST', body: JSON.stringify({ runId }),
      });
      if (!result.ok) abortRef.current?.abort();
    } catch {
      abortRef.current?.abort();
    }
  };

  const handleRun = async () => {
    if (!session || !code.trim()) return;
    cancelRemote(requestIdRef.current);
    requestIdRef.current = null;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setRunning(true);
    setExitCode(null);
    setOutputLines([{ seq: 1, message: `[*] 正在 ${session.name} 上执行 ${language} 命令...` }]);
    let partial = '';
    try {
      const { ticket } = await host.fetchJson<{ ticket: string }>('/api/plugins/' + pluginId + '/exec/prepare', {
        method: 'POST', signal: ac.signal,
        body: JSON.stringify({ sessionName: session.name, accountId: session.accountId, language, code, timeoutSec: 120 }),
      });
      if (abortRef.current !== ac) return;
      requestIdRef.current = ticket;
      const res = await readExecStream({ host, pluginId, ticket, signal: ac.signal, onOutput: (output) => {
        if (abortRef.current !== ac) return;
        partial = (partial + output).slice(-200_000);
        setOutputLines(partial.split(/\r?\n/).map((message, index) => ({ seq: index + 1, message })));
      }});
      if (abortRef.current !== ac) return;
      setExitCode(res.exitCode);
      const body = [res.stdout, res.stderr].filter(Boolean).join('\n').trim() || partial.trim();
      const raw = [body, res.error].filter(Boolean).join('\n').trim() || '(无输出)';
      setOutputLines(
        raw.split(/\r?\n/).map((line, i) => ({
          seq: i + 1,
          level: res.ok ? 'info' : 'error',
          message: line,
        })),
      );
    } catch (err) {
      if (abortRef.current !== ac) return;
      const isAborted = ac.signal.aborted || (err instanceof Error && err.name === 'AbortError');
      const tail = isAborted ? '[!] 已中止云端命令执行' : err instanceof Error ? err.message : String(err);
      const prior = partial.trim() ? partial.trim().split(/\r?\n/).map((message, i) => ({ seq: i + 1, message })) : [];
      setOutputLines([...prior, { seq: prior.length + 1, level: isAborted ? 'warning' : 'error', message: tail }]);
    } finally {
      if (abortRef.current === ac) {
        abortRef.current = null;
        requestIdRef.current = null;
        setRunning(false);
      }
    }
  };

  return (
    <InspectorDrawer
      open={session !== null}
      title="云端快捷命令执行"
      subtitle={session ? `${session.name} · ${session.gpuName || session.hardware}` : undefined}
      onClose={() => {
        cancelRemote(requestIdRef.current);
        requestIdRef.current = null;
        abortRef.current?.abort();
        onClose();
      }}
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <SegmentedControl
            value={language}
            onChange={(v) => setLanguage(v as 'bash' | 'python')}
            options={[
              { value: 'bash', label: 'Bash' },
              { value: 'python', label: 'Python' },
            ]}
          />
          {exitCode !== null ? (
            <Badge tone={exitCode === 0 ? 'success' : 'danger'}>exit {exitCode}</Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                setLanguage(p.lang);
                setCode(p.code);
              }}
              style={{ background: 'var(--stelaxis-surface)', border: '1px solid var(--stelaxis-border)' }}
              className="px-2.5 py-1 rounded-lg text-[11px] hover:border-[var(--stelaxis-accent)] transition-colors cursor-pointer"
            >
              {p.label}
            </button>
          ))}
        </div>

        <Textarea
          rows={6}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="输入要在云端 VM /content 目录执行的 Bash 或 Python 代码..."
          className="font-mono text-xs"
        />

        <div className="flex items-center gap-2">
          <Button variant="primary" disabled={running || !code.trim()} onClick={handleRun} className="flex-1">
            {running ? <Terminal className="w-3.5 h-3.5 animate-pulse" /> : <Play className="w-3.5 h-3.5" />}
            {running ? '云端执行中...' : '立即执行'}
          </Button>
          {running ? (
            <Button variant="danger" onClick={() => void handleCancel()}>
              <Square className="w-3 h-3" />
              中止
            </Button>
          ) : null}
        </div>

        <TerminalLog lines={outputLines} maxHeightClass="max-h-[340px]" />
      </div>
    </InspectorDrawer>
  );
};
