import type { StelaxisEvent } from '@stelaxis/plugin-sdk';
import type { ConcreteWebhookFormat, WebhookFormat, WorkflowSettings } from './types.js';

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error';
export type NotificationEventType =
  | 'job_completed' | 'job_failed' | 'job_relayed' | 'queue_paused' | 'circuit_breaker' | 'budget_reached' | 'test';

export interface WorkflowNotificationEvent {
  level: NotificationLevel; title: string; body: string;
  eventType?: NotificationEventType;
  metadata?: Record<string, string | number | boolean | null>;
  timestamp?: number;
}

export interface WebhookTransportRequest {
  url: string; method: 'POST'; headers: Record<string, string>; body: string; timeoutMs: number;
}

export interface WebhookTransportResponse {
  ok: boolean; status: number; statusText?: string;
}

export type WebhookTransport = (req: WebhookTransportRequest) => Promise<WebhookTransportResponse>;
export interface WebhookValidationResult { ok: boolean; normalizedUrl?: string; error?: string; }

export interface NotifySendResult {
  desktopEmitted: boolean; webhookAttempted: boolean; webhookOk: boolean;
  webhookFormat?: ConcreteWebhookFormat; error?: string;
}

export interface WorkflowNotifierOptions {
  emitEvent: (event: StelaxisEvent) => void;
  getSettings: () => Pick<WorkflowSettings,'webhookUrl'|'webhookSecret'|'webhookFormat'|'desktopNotify'|'webhookEnabled'>;
  transport?: WebhookTransport;
  allowDefaultFetch?: boolean;
}

export interface WorkflowNotifierPort {
  notify(
    event: WorkflowNotificationEvent,
    override?: Partial<Pick<WorkflowSettings, 'webhookUrl' | 'webhookSecret' | 'webhookFormat' | 'webhookEnabled' | 'desktopNotify'>>,
  ): Promise<NotifySendResult>;
  validateWebhookUrl(rawUrl: string): WebhookValidationResult;
  redactSensitiveText(text: string, extraSecrets?: readonly string[]): string;
}
