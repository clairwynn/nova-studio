import type { RunEventRecord, RunRecord } from '@stelaxis/plugin-sdk';
import type { DeliverySelection } from '../../src/comfySelectionTypes.js';
import type { ComfyMetaResponse, RecentTrainedLora } from '../../src/ui/comfyTypes.js';

export interface ComfyRunningPanelProps {
  run: RunRecord;
  meta: ComfyMetaResponse | null;
  logs: RunEventRecord[];
  readyUrl: string | null;
  recentTrainedLoras: RecentTrainedLora[];
  dismissedBanner: boolean;
  onDismissBanner: () => void;
  onOpenExternal: (url: string) => void;
  onSyncLoras: (loraPaths: string[], deliveries?: DeliverySelection[]) => Promise<boolean>;
  onRestartService: () => Promise<void | boolean>;
  onStop: (stopSession: boolean) => Promise<void | boolean>;
  onConfirmDrive: () => Promise<void>;
  onLaunchDesktop: () => Promise<void>;
  onRetry: () => void;
  onBackToLauncher: () => void;
  busy: boolean;
  restarting: boolean;
  syncing: boolean;
  confirmingDrive: boolean;
  launchingDesktop: boolean;
}
