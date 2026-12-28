import { useEffect, useRef, type MutableRefObject } from 'react';
import type { PluginClientHost } from '@stelaxis/plugin-sdk';
import { getRunMetrics } from './monitorTypes.js';

export function useTrainerCatalogEvents(
  host: PluginClientHost, pluginId: string, loadCatalog: () => Promise<void>, clearPreflight: () => void,
  pendingDatasetRef: MutableRefObject<string>, catalogSeqRef: MutableRefObject<number>,
): void {
  const seenSmokeRunsRef = useRef(new Set<string>());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = host.subscribe((ev) => {
      if (ev.type === 'dataset.ready_for_train') { pendingDatasetRef.current = ev.datasetId; void loadCatalog(); }
      else if (ev.type === 'dataset.changed') void loadCatalog();
      else if (ev.type === 'plugin.changed') {
        catalogSeqRef.current++; clearPreflight(); clearTimeout(timer);
        timer = setTimeout(() => void loadCatalog(), 100);
      }
      else if (ev.type === 'run.updated' && ev.run.pluginId === pluginId) {
        const m = getRunMetrics(ev.run), smoke = m.smokeSummary ?? m.preflightReport?.smokeSummary;
        if (smoke?.executed && smoke.ok && (smoke.executedSteps ?? 1) >= 1 && !seenSmokeRunsRef.current.has(ev.run.id)) {
          seenSmokeRunsRef.current.add(ev.run.id); void loadCatalog();
        }
      }
    });
    return () => { off(); clearTimeout(timer); catalogSeqRef.current++; };
  }, [catalogSeqRef, clearPreflight, host, loadCatalog, pendingDatasetRef, pluginId]);
}
