import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { StelaxisEvent, RunEventRecord } from '@stelaxis/plugin-sdk';
import { getApiBase, sendDesktopNotification } from './desktopBridge.js';
import { useToast } from './toast.js';
import type { PluginsApiResponse } from './hostDiscovery.js';

type EventListener = (event: StelaxisEvent) => void;

interface EventStreamCtxValue {
  connected: boolean;
  subscribe: (listener: EventListener) => () => void;
}

const EventStreamCtx = createContext<EventStreamCtxValue>({
  connected: false,
  subscribe: () => () => {},
});

export function useEventStream(): EventStreamCtxValue {
  return useContext(EventStreamCtx);
}

export const EventStreamProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [connected, setConnected] = useState(false);
  const listenersRef = useRef<Set<EventListener>>(new Set());

  const subscribe = useCallback((listener: EventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    const url = `${getApiBase()}/api/core/events`;
    let closed = false;
    let hasConnectedOnce = false;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let catalogTimer: ReturnType<typeof setTimeout> | null = null;
    let catalogRevision = 0;
    let failures = 0;
    let invalidateTimer: ReturnType<typeof setTimeout> | undefined;
    const invalidations = new Map<string, string[]>();
    const enqueueInvalidation = (...key: string[]) => {
      invalidations.set(JSON.stringify(key), key);
      invalidateTimer ??= setTimeout(() => {
        invalidateTimer = undefined;
        for (const queryKey of invalidations.values()) void queryClient.invalidateQueries({ queryKey });
        invalidations.clear();
      }, 200);
    };
    let animation: number | undefined;
    let logTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelLogFlush = () => {
      if (animation !== undefined) cancelAnimationFrame(animation);
      clearTimeout(logTimer);
      animation = undefined;
      logTimer = undefined;
    };
    const pendingLogs = new Map<string, Map<number, RunEventRecord>>();
    const flushLogs = () => {
      cancelLogFlush();
      for (const [runId, batch] of pendingLogs) {
        queryClient.setQueryData<{ run: unknown; logs: RunEventRecord[] }>(['run-detail', runId], (previous) => {
          if (!previous) return previous;
          const seqs = new Set(previous.logs.map(entry => entry.seq));
          const added = Array.from(batch.values()).filter(entry => !seqs.has(entry.seq));
          if (!added.length) return previous;
          return { ...previous, logs: [...previous.logs, ...added].sort((a, b) => a.seq - b.seq).slice(-600) };
        });
      }
      pendingLogs.clear();
    };
    const enqueueLog = (runId: string, entry: RunEventRecord) => {
      if (!queryClient.getQueryState(['run-detail', runId])) return;
      const batch = pendingLogs.get(runId) ?? new Map<number, RunEventRecord>();
      batch.set(entry.seq, entry);
      if (batch.size > 600) batch.delete(batch.keys().next().value!);
      pendingLogs.set(runId, batch);
      if (animation === undefined && typeof requestAnimationFrame === 'function') {
        animation = requestAnimationFrame(flushLogs);
      }
      // WebView pauses animation callbacks in the background, but its cache
      // still needs to ingest log frames while the window is in the tray.
      logTimer ??= setTimeout(flushLogs, 100);
    };

    const refreshCatalog = () => {
      void queryClient.invalidateQueries({ queryKey: ['plugins'] });
      void queryClient.invalidateQueries({ queryKey: ['capabilities'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard-business'] });
    };

    const refreshEnvironment = () => {
      void queryClient.cancelQueries({ queryKey: ['desktop-environment'] });
      void queryClient.invalidateQueries({ queryKey: ['desktop-environment'] });
    };

    const connect = () => {
      if (closed) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      const stream = new EventSource(url);
      es = stream;
      stream.addEventListener('connected', () => {
        if (closed || es !== stream) return;
        setConnected(true);
        failures = 0;
        catalogRevision = 0;
        // Bootstrap again after the stream is subscribed so a transition before connection cannot be missed.
        void queryClient.cancelQueries({ queryKey: ['plugins'] });
        void queryClient.cancelQueries({ queryKey: ['capabilities'] });
        void queryClient.cancelQueries({ queryKey: ['dashboard-business'] });
        refreshCatalog();
        if (hasConnectedOnce) {
          refreshEnvironment();
          queryClient.invalidateQueries({ queryKey: ['runs'] });
          queryClient.invalidateQueries({ queryKey: ['settings'] });
          queryClient.invalidateQueries({ queryKey: ['datasets'] });
        }
        hasConnectedOnce = true;
      });
      stream.addEventListener('stelaxis', (ev) => {
        if (closed || es !== stream) return;
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as StelaxisEvent;
          if (parsed.type === 'plugin.changed') {
            if (!Array.isArray(parsed.plugins)) return;
            if (typeof parsed.revision === 'number' && Number.isSafeInteger(parsed.revision)) {
              if (parsed.revision <= catalogRevision) return;
              catalogRevision = parsed.revision;
            }
            void queryClient.cancelQueries({ queryKey: ['plugins'] });
            void queryClient.cancelQueries({ queryKey: ['capabilities'] });
            void queryClient.cancelQueries({ queryKey: ['dashboard-business'] });
            queryClient.setQueryData<PluginsApiResponse>(['plugins'], previous => ({ ...previous, plugins: parsed.plugins }));
            if (catalogTimer) clearTimeout(catalogTimer);
            catalogTimer = setTimeout(() => {
              catalogTimer = null;
              refreshCatalog();
              refreshEnvironment();
              void queryClient.invalidateQueries({ queryKey: ['settings'] });
            }, 100);
          } else if (parsed.type === 'workflow.queue.updated' || parsed.type === 'compute.changed' || parsed.type === 'storage.cache.changed') {
            enqueueInvalidation('dashboard-business');
          } else if (parsed.type === 'run.updated') {
            enqueueInvalidation('runs');
            enqueueInvalidation('run-detail', parsed.run.id);
          } else if (parsed.type === 'run.log') {
            enqueueLog(parsed.runId, parsed.entry);
          } else if (parsed.type === 'settings.changed') {
            queryClient.invalidateQueries({ queryKey: ['settings'] });
            refreshEnvironment();
          } else if (parsed.type === 'dataset.changed') {
            queryClient.invalidateQueries({ queryKey: ['datasets'] });
          } else if (parsed.type === 'notification') {
            toast(parsed.level, parsed.title, parsed.body);
            sendDesktopNotification(parsed.title, parsed.body);
          }
          for (const fn of listenersRef.current) {
            try {
              fn(parsed);
            } catch {
              // isolate plugin subscriber errors
            }
          }
        } catch {
          // ignore malformed SSE frame
        }
      });
      stream.onerror = () => {
        if (closed || es !== stream) return;
        setConnected(false);
        stream.close();
        es = null;
        if (!closed && !retryTimer) {
          const delay = Math.min(15000, 1000 * 2 ** Math.min(failures++, 4));
          retryTimer = setTimeout(connect, Math.min(15000, Math.round(delay * (0.85 + Math.random() * 0.30))));
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (catalogTimer) clearTimeout(catalogTimer);
      if (invalidateTimer) clearTimeout(invalidateTimer);
      cancelLogFlush();
      es?.close();
    };
  }, [queryClient, toast]);

  const value = useMemo(() => ({ connected, subscribe }), [connected, subscribe]);
  return (
    <EventStreamCtx.Provider value={value}>{children}</EventStreamCtx.Provider>
  );
};
