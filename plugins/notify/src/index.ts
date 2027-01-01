import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pluginProtocolVersion, type PierPlugin } from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import { registerNotifyServer, type NotifyPluginOptions } from './server.ts';

export {
  DEFAULT_ACTION_TTL_MS,
  DEFAULT_PAIR_CODE_TTL_MS,
  DEFAULT_PRESENCE_TTL_MS,
  defaultNotifyPreferences,
  feishuDomainValues,
  isStandaloneLocalAdminSubject,
  maskSecretIdentifier,
  mergeNotifyPreferences,
  normalizeBackgroundSubject,
  notifyCategories,
  notifyPrincipalKey,
  type FeishuAppConfigPublic,
  type FeishuBindingPublic,
  type FeishuConfigPatch,
  type FeishuDispatchTarget,
  type FeishuDomain,
  type NotifyApprovalDetail,
  type NotifyCategory,
  type NotifyEscalationDetail,
  type NotifyEventPayload,
  type NotifyOutboundChannelId,
  type NotifyPreferences,
  type NotifyPreferencesPatch,
  type NotifyQuestionDetail,
  type NotifySilentGapWarning,
  type NotifyStatusSnapshot,
  type NotifyTurnTerminalDetail,
  type PresenceInput,
  type TestNotificationInput,
  type WebPushSubscriptionInput,
  type WebPushSubscriptionPublic,
} from './model.ts';
export * from './client.ts';
export { PresenceTracker } from './presence.ts';
export { NotifyStore, notifyDatabase, hashEndpoint } from './store.ts';
export type {
  DedupeMarkInput,
  FeishuSessionAnchorKey,
  StoredFeishuAction,
  StoredFeishuBinding,
  StoredFeishuSessionAnchor,
  StoredFeishuSessionSnapshotItem,
  StoredFeishuThread,
  StoredWebPushSubscription,
} from './store.ts';
export type { ChannelDeliveryResult, NotifyChannel } from './channels/types.ts';
export {
  DEFAULT_WEB_PUSH_TIMEOUT_MS,
  WebPushChannel,
  buildSanitizedWebPushPayload,
  validateWebPushEndpoint,
  validateWebPushKeys,
  type VapidKeyPair,
  type WebPushSendInput,
  type WebPushSender,
} from './channels/web-push.ts';
export {
  FeishuChannel,
  assertLarkApiSuccess,
  createSanitizedLarkLogger,
  extractFeishuErrorCode,
  FEISHU_STALE_ANCHOR_ERROR_CODES,
  resolveUnsupportedEnvProxy,
  type FeishuCardActionEvent,
  type FeishuCardCallbackResponse,
  type FeishuChannelOptions,
  type FeishuCredentials,
  type FeishuInboundMessageEvent,
  type FeishuReplyOptions,
  type FeishuSentMessage,
  type FeishuTransport,
  type FeishuTransportFactory,
  type FeishuTransportHandlers,
  type LarkApiResponseLike,
} from './channels/feishu.ts';
export {
  APPROVAL_DESCRIPTION_MAX_CHARS,
  buildActionStatusCard,
  buildApprovalCard,
  buildEscalationCard,
  buildQuestionCard,
  buildSessionDisambiguateCard,
  buildSessionPickerCard,
  buildTurnTerminalCard,
  evaluateApprovalCardSafety,
  isSimpleSingleSelectQuestion,
  scrubSensitiveTokens,
  type ApprovalCardRenderResult,
  type FeishuCardJson,
} from './channels/feishu-cards.ts';
export { parseFeishuSlashCommand } from './channels/feishu-sessions.ts';
export { NotifyRouter, WATCHED_EVENT_TYPES, extractTurnFinalText } from './router.ts';
export {
  registerNotifyServer,
  type NotifyPluginOptions,
  type NotifyRuntimeHandle,
} from './server.ts';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
  pierWeb: string;
};
const webRoot = new URL(manifest.pierWeb, import.meta.url);

export function createNotifyPlugin(options: NotifyPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'notify',
    name: 'Proactive Notify',
    description:
      'Proactive notifications with app-wide presence silencing, PWA Web Push, and Feishu WSClient interactive cards.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    server(host) {
      return registerNotifyServer(host, options);
    },
  };
}

export const notifyPlugin = createNotifyPlugin();
export default notifyPlugin;
