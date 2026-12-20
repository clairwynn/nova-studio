import type {
  ComputeProvider,
  ComputeSession,
  PluginContext,
  RunRecord,
  TrainingEngine,
  TrainProgressEvent,
} from '@nova/plugin-sdk';
import { isDownloadNonEmpty, shouldAutoStopAfterFinish, shQuote } from './policy.js';

export interface ActiveRunControl {
  runId: string;
  abort: AbortController;
  cancelled: boolean;
  pluginDisposing?: boolean;
  stopSessionRequested: boolean;
  confirmDriveAuth?: () => void;
  extendTimer?: ReturnType<typeof setInterval>;
  driveBackupTimer?: ReturnType<typeof setInterval>;
}

export interface MonitorOptions {
  ctx: PluginContext;
  run: RunRecord;
  ctrl: ActiveRunControl;
  provider: ComputeProvider;
  engine: TrainingEngine;
  session: ComputeSession;
  remoteRunDir: string;
  remoteOutputDir: string;
  useDrive: boolean;
  driveOutputDir?: string;
  localOutputDir: string;
  pollIntervalMs?: number;
}

export async function monitorRemoteAndFinish(opts: MonitorOptions): Promise<void> {
  const { ctx, run, ctrl, provider, engine, session, remoteRunDir, remoteOutputDir } = opts;
  const pollIntervalMs = opts.pollIntervalMs ?? 12_000;

  // 15-minute watchdog auto-extend
  ctrl.extendTimer = setInterval(() => {
    provider
      .extend(session)
      .then((r) => {
        if (r.ok) ctx.runs.appendLog(run.id, 'info', '[*] 15m 看门狗自动续期成功');
      })
      .catch(() => {});
  }, 15 * 60 * 1000);

  // 15-minute incremental Drive backup (cp -ru && sync, NEVER unmount during training!)
  let driveBackupPromise: Promise<void> | null = null;
  if (opts.useDrive && opts.driveOutputDir) {
    const driveDir = opts.driveOutputDir;
    let backupBusy = false;
    ctrl.driveBackupTimer = setInterval(() => {
      if (backupBusy || ctrl.cancelled) return;
      backupBusy = true;
      driveBackupPromise = provider
        .exec(
          session,
          `mkdir -p ${shQuote(driveDir)} && cp -ru ${shQuote(`${remoteOutputDir}/.`)} ${shQuote(`${driveDir}/`)} && sync`,
          { timeoutMs: 120_000, signal: ctrl.abort.signal },
        )
        .then((r) => {
          if (r.ok) ctx.runs.appendLog(run.id, 'info', '[*] 15m 增量备份至 Google Drive 完成');
        })
        .catch(() => {})
        .finally(() => {
          backupBusy = false;
        });
    }, 15 * 60 * 1000);
  }

  const clearTimers = () => {
    if (ctrl.extendTimer) {
      clearInterval(ctrl.extendTimer);
      ctrl.extendTimer = undefined;
    }
    if (ctrl.driveBackupTimer) {
      clearInterval(ctrl.driveBackupTimer);
      ctrl.driveBackupTimer = undefined;
    }
  };

  let logOffset = run.logOffset || 0;
  let consecutivePollErrs = 0;
  let consecutiveMissingExit = 0;
  const maxPollErrs = 20;
  let exitCode: number | null = null;

  try {
    while (true) {
      if (ctrl.pluginDisposing) {
        return;
      }
      if (ctrl.cancelled) {
        ctx.runs.appendLog(run.id, 'warn', '[*] 正在优雅终止云端训练进程组 (kill -TERM)...');
        // CRITICAL: ignoreCancel=true so cancel flag never kills our own kill -TERM command!
        await provider
          .exec(
            session,
            `if [ -f ${shQuote(`${remoteRunDir}/train.pid`)} ]; then
  P=$(cat ${shQuote(`${remoteRunDir}/train.pid`)} 2>/dev/null | tr -dc '0-9')
  if [ -n "$P" ]; then
    kill -TERM -- -"$P" 2>/dev/null || kill -TERM "$P" 2>/dev/null || true
    sleep 2
    if kill -0 "$P" 2>/dev/null; then
      kill -KILL -- -"$P" 2>/dev/null || kill -KILL "$P" 2>/dev/null || true
    fi
  fi
fi`,
            { timeoutMs: 20_000, ignoreCancel: true },
          )
          .catch((err) => {
            ctx.runs.appendLog(
              run.id,
              'warn',
              `[!] 终止远端训练进程组时返回警告：${err instanceof Error ? err.message : String(err)}`,
            );
          });
        break;
      }

      const pollScript = `python3 - <<'PY'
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
if os.path.exists(log_p):
    sz = os.path.getsize(log_p)
    if off < sz:
        with open(log_p, 'rb') as f:
            f.seek(off)
            raw = f.read(65536)
            if alive and (off + len(raw)) < sz:
                nl = max(raw.rfind(b'\\n'), raw.rfind(b'\\r'))
                if nl >= 0:
                    raw = raw[:nl + 1]
            new_off = off + len(raw)
            chunk = raw.decode('utf-8', errors='replace')
print("NOVA_POLL:" + json.dumps({"offset": new_off, "size": sz, "alive": alive, "rc": rc, "chunk": chunk}))
PY`;

      const pollRes = await provider.exec(session, pollScript, { timeoutMs: 45_000, signal: ctrl.abort.signal });
      if (ctrl.pluginDisposing) return;
      if (ctrl.cancelled) continue;
      if (!pollRes.ok) {
        consecutivePollErrs++;
        ctx.runs.appendLog(
          run.id,
          'warn',
          `[!] 远端日志轮询网络抖动（${consecutivePollErrs}/${maxPollErrs}，云端训练进程不受影响）：${pollRes.error || ''}`,
        );
        if (consecutivePollErrs >= maxPollErrs) {
          throw new Error(`连续 ${maxPollErrs} 次无法连接云端训练会话`);
        }
        await sleepAbortable(Math.min(20_000, 3000 * consecutivePollErrs), ctrl.abort.signal);
        continue;
      }

      const m = pollRes.stdout.match(/NOVA_POLL:(\{.*\})/);
      let parsed: { offset: number; size?: number; alive: boolean; rc: number | null; chunk: string } | null = null;
      if (m) {
        try {
          parsed = JSON.parse(m[1]!) as { offset: number; size?: number; alive: boolean; rc: number | null; chunk: string };
        } catch {
          parsed = null;
        }
      }
      if (!parsed) {
        consecutivePollErrs++;
        ctx.runs.appendLog(
          run.id,
          'warn',
          `[!] 远端日志轮询载荷解析异常（${consecutivePollErrs}/${maxPollErrs}），将在重试中恢复`,
        );
        if (consecutivePollErrs >= maxPollErrs) {
          throw new Error(`连续 ${maxPollErrs} 次远端日志轮询载荷异常`);
        }
        await sleepAbortable(Math.min(20_000, 3000 * consecutivePollErrs), ctrl.abort.signal);
        continue;
      }
      consecutivePollErrs = 0;

      logOffset = parsed.offset;
      let latestMetric: TrainProgressEvent = {};
      let hasMetric = false;

      if (parsed.chunk) {
        for (const rawLine of parsed.chunk.split(/\r|\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const metric = engine.parseLogLine(line);
          if (metric) {
            hasMetric = true;
            latestMetric = {
              step: metric.step ?? latestMetric.step,
              totalSteps: metric.totalSteps ?? latestMetric.totalSteps,
              loss: metric.loss ?? latestMetric.loss,
              speedText: metric.speedText ?? latestMetric.speedText,
            };
            ctx.runs.appendLog(run.id, 'metric', line, { step: metric.step, loss: metric.loss });
          } else {
            ctx.runs.appendLog(run.id, 'info', line);
          }
        }
      }

      // Batch run update ONCE per poll cycle to avoid SQLite/SSE storms
      if (hasMetric) {
        ctx.runs.updateRun(run.id, {
          logOffset,
          metrics: {
            step: latestMetric.step,
            totalSteps: latestMetric.totalSteps,
            loss: latestMetric.loss,
            speedText: latestMetric.speedText,
            message: `训练中：${latestMetric.step ?? '?'}/${latestMetric.totalSteps ?? '?'}${latestMetric.speedText ? ` (${latestMetric.speedText})` : ''}`,
          },
        });
      } else {
        ctx.runs.updateRun(run.id, { logOffset });
      }

      const hasMoreLogToDrain = typeof parsed.size === 'number' && parsed.offset < parsed.size;
      if (!parsed.alive && parsed.rc !== null) {
        if (hasMoreLogToDrain) {
          continue;
        }
        exitCode = parsed.rc;
        break;
      }
      if (!parsed.alive && parsed.rc === null) {
        if (hasMoreLogToDrain) {
          continue;
        }
        consecutiveMissingExit++;
        if (consecutiveMissingExit >= 2) {
          throw new Error('云端训练进程已异常退出且未写入 train.exit（可能被 OOM Killer / SIGKILL 终止）');
        }
      } else {
        consecutiveMissingExit = 0;
      }
      if (hasMoreLogToDrain) {
        continue;
      }
      await sleepAbortable(pollIntervalMs, ctrl.abort.signal);
    }
  } finally {
    clearTimers();
    if (driveBackupPromise) {
      await driveBackupPromise.catch(() => {});
    }
  }

  if (ctrl.pluginDisposing) {
    return;
  }

  if (ctrl.cancelled) {
    const stopCard = shouldAutoStopAfterFinish({
      autoStop: run.autoStop,
      reused: Boolean(session.reused),
      downloadedLocal: false,
      syncedDrive: false,
      cancelledByUser: true,
      stopSessionOnCancel: ctrl.stopSessionRequested,
    });
    let releasedOk = false;
    if (stopCard) {
      try {
        await provider.release(session);
        releasedOk = true;
      } catch (err) {
        ctx.runs.appendLog(
          run.id,
          'warn',
          `[!] 停止训练后释放云卡失败，请前往云端算力页手动确认：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    ctx.runs.updateRun(run.id, {
      status: 'stopped',
      metrics: {
        message: stopCard
          ? releasedOk
            ? '已停止训练并释放云卡'
            : '已停止训练（释放云卡时出现警告，请核查）'
          : '已停止训练进程（保留云卡）',
        autoStopped: releasedOk,
        authUrl: undefined,
        authAccountEmail: undefined,
      },
    });
    return;
  }

  if (exitCode !== 0) {
    throw new Error(`云端训练异常退出（退出码 ${exitCode}）`);
  }

  // Step F: Decoupled artifact recovery + zero-data-loss auto-stop guard
  ctx.runs.updateRun(run.id, {
    status: 'finishing',
    metrics: { message: '训练完成，正在安全回传产物...', authUrl: undefined, authAccountEmail: undefined },
  });
  let downloadedLocal = false;
  let syncedDrive = false;

  if (opts.useDrive && opts.driveOutputDir && !ctrl.cancelled) {
    const qOutDir = shQuote(remoteOutputDir);
    const qOut = shQuote(`${remoteOutputDir}/.`);
    const qDrive = shQuote(opts.driveOutputDir);
    const flushSnippet = session.reused
      ? 'sync'
      : `sync
python3 - <<'PY'
try:
    from google.colab import drive
    drive.flush_and_unmount()
    print('[+] Drive flush_and_unmount 完成')
except Exception as e:
    print('[!] Drive flush 提示（cp + sync 已完成）:', e)
PY`;
    const syncRes = await provider.exec(
      session,
      `set -euo pipefail
FIRST_FILE=$(find ${qOutDir} -type f 2>/dev/null | head -n 1 || true)
if [ -z "$FIRST_FILE" ]; then
  echo "NOVA_DRIVE_EMPTY"
  exit 0
fi
mkdir -p ${qDrive}
cp -ru ${qOut} ${shQuote(`${opts.driveOutputDir}/`)}
${flushSnippet}
echo "NOVA_DRIVE_SYNCED"`,
      { timeoutMs: 300_000, signal: ctrl.abort.signal },
    );
    const isEmpty = syncRes.stdout.includes('NOVA_DRIVE_EMPTY');
    syncedDrive = syncRes.ok && !isEmpty && syncRes.stdout.includes('NOVA_DRIVE_SYNCED');
    ctx.runs.appendLog(
      run.id,
      syncedDrive ? 'info' : 'warn',
      syncedDrive
        ? '[+] 产物已同步至 Google Drive'
        : isEmpty
          ? '[!] 远端输出目录无产物文件，跳过 Drive 同步（未计入有效回传）'
          : `[!] Drive 同步失败：${syncRes.error || ''}`,
    );
  }

  if (provider.downloadAndExtractDir && !ctrl.cancelled) {
    try {
      const dl = await provider.downloadAndExtractDir(session, remoteOutputDir, opts.localOutputDir, {
        signal: ctrl.abort.signal,
        onProgress: (p) => {
          ctx.runs.updateRun(run.id, {
            metrics: {
              message: `正在分片下载产物：${(p.transferredBytes / (1024 * 1024)).toFixed(1)} / ${(p.totalBytes / (1024 * 1024)).toFixed(1)} MB`,
            },
          });
        },
      });
      downloadedLocal = isDownloadNonEmpty(dl);
      if (downloadedLocal) {
        ctx.runs.appendLog(
          run.id,
          'info',
          `[+] 产物已安全下载并 SHA-256 校验通过（${dl.fileCount} 个文件）：${opts.localOutputDir}`,
        );
      } else {
        ctx.runs.appendLog(run.id, 'warn', '[!] 远端输出目录为空（0 个产出文件），未计入有效回传');
      }
    } catch (err) {
      ctx.runs.appendLog(run.id, 'error', `[!] 本地分片下载失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (ctrl.cancelled) {
    const stopCard = shouldAutoStopAfterFinish({
      autoStop: run.autoStop,
      reused: Boolean(session.reused),
      downloadedLocal,
      syncedDrive,
      cancelledByUser: true,
      stopSessionOnCancel: ctrl.stopSessionRequested,
    });
    if (stopCard) await provider.release(session).catch(() => {});
    ctx.runs.updateRun(run.id, {
      status: 'stopped',
      metrics: {
        message: stopCard ? '回收阶段已中止并释放云卡' : '回收阶段已中止（保留云卡）',
        autoStopped: stopCard,
        authUrl: undefined,
        authAccountEmail: undefined,
      },
    });
    return;
  }

  const canAutoStop = shouldAutoStopAfterFinish({
    autoStop: run.autoStop,
    reused: Boolean(session.reused),
    downloadedLocal,
    syncedDrive,
    cancelledByUser: false,
    stopSessionOnCancel: false,
  });

  let autoStopped = false;
  if (canAutoStop) {
    try {
      await provider.release(session);
      autoStopped = true;
      ctx.runs.appendLog(run.id, 'info', '[+] 产物已确认落盘，自动停卡释放计费完成');
    } catch (err) {
      ctx.runs.appendLog(
        run.id,
        'warn',
        `[!] 产物已落盘，但自动停卡释放失败，请前往云端算力页手动停止：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (run.autoStop && !session.reused && !downloadedLocal && !syncedDrive) {
    ctx.runs.appendLog(
      run.id,
      'error',
      `[!] 零丢数据守卫生效：双路回传均未获得有效文件，已强制保留云卡 ${session.name}（产物位于 ${remoteOutputDir}）`,
    );
  }

  ctx.runs.updateRun(run.id, {
    status: 'completed',
    metrics: {
      message: downloadedLocal
        ? '训练完成，产物已回传本机'
        : syncedDrive
          ? '训练完成，产物已存 Drive'
          : '训练完成但回传失败（已保留云卡）',
      localOutputPath: downloadedLocal ? opts.localOutputDir : undefined,
      driveOutputPath: syncedDrive ? opts.driveOutputDir : undefined,
      autoStopped,
      authUrl: undefined,
      authAccountEmail: undefined,
    },
  });
  ctx.events.emit({
    type: 'notification',
    level: 'success',
    title: `训练完成：${run.title}`,
    body: downloadedLocal ? `产物已保存至 ${opts.localOutputDir}` : '请前往工坊查看结果',
  });
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
