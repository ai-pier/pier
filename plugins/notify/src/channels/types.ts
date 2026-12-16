import type { PluginSubject } from '@ai-pier/core/plugin';
import type { NotifyEventPayload } from '../model.ts';

export interface ChannelDeliveryResult {
  delivered: boolean;
  externalMessageId?: string;
  error?: string;
  skipped?: boolean;
}

/**
 * Pluggable outbound notification channel contract.
 * First-party implementations ship Web Push and Feishu; future channels (Telegram, Slack, etc.)
 * implement the same interface without changing router or storage semantics.
 */
export interface NotifyChannel {
  readonly id: string;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
  isConfiguredFor(principalId: string): boolean;
  send(notification: NotifyEventPayload): Promise<ChannelDeliveryResult>;
  sendTest(
    principalId: string,
    subject: PluginSubject,
    sessionId?: string,
  ): Promise<ChannelDeliveryResult>;
}
