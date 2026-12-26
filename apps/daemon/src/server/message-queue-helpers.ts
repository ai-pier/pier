import {
  PierError,
  normalizeQueuedSenderLabel,
  type PeerMessageReplyMode,
  type QueuedMessageSender,
  type Receipt,
  type ReplySettings,
  type Session,
} from '@ai-pier/core';
import type { HumanSendLifecycleEvent } from '@ai-pier/core/plugin';
import type { PierService } from '@ai-pier/core/service';
import type { DeviceHub } from '../device-hub.ts';
import type { HubPrincipal } from '../hub-policy.ts';
import { BrokerDetachedError } from '../runtime-broker-protocol.ts';
import { stripEffortSetting } from '../provider-models.ts';
import type { ProviderStore } from '../provider-store.ts';
import type { RoutingService } from '../routing/service.ts';
import { isBusyActivityState, SessionQueueManager } from '../session-queue-manager.ts';
import type { EventStorage } from '../storage/event-types.ts';
import type { JournalStorage } from '../storage/types.ts';

function readPrincipalDisplayLabel(principal?: HubPrincipal): string | undefined {
  if (!principal) return undefined;
  const meta = principal.metadata;
  if (meta && typeof meta === 'object') {
    for (const key of ['displayName', 'name', 'nickname', 'email'] as const) {
      const value = (meta as Record<string, unknown>)[key];
      if (typeof value === 'string') {
        const clean = normalizeQueuedSenderLabel(value);
        if (clean) return clean;
      }
    }
  }
  if (principal.role === 'user' && principal.id && principal.id !== 'admin') {
    return normalizeQueuedSenderLabel(principal.id);
  }
  return undefined;
}

/**
 * Authoritatively derive the queued message sender metadata on the server.
 * Never trusts client-supplied display names or unverified internal headers.
 */
export function buildAuthoritativeQueuedSender(input: {
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  actor?: 'agent';
  isInternalAgentTool: boolean;
  isInternalAutomation: boolean;
  internalSenderMeta?: { kind?: QueuedMessageSender['kind']; label?: string };
  mcpCallerSessionId?: string;
  sessions: readonly Session[];
  localDeviceName: string;
  principal?: HubPrincipal;
}): QueuedMessageSender {
  if (input.fromSessionId) {
    const source = input.sessions.find((s) => s.id === input.fromSessionId);
    const label = normalizeQueuedSenderLabel(source?.title);
    const deviceName = normalizeQueuedSenderLabel(source?.device?.name ?? input.localDeviceName);
    return {
      kind: 'agent',
      sessionId: input.fromSessionId,
      ...(label && { label }),
      ...(source?.agent && { agent: source.agent }),
      ...(deviceName && { deviceName }),
      replyMode: input.replyMode ?? 'caller-waits',
    };
  }

  if (input.internalSenderMeta?.kind) {
    const internalLabel = normalizeQueuedSenderLabel(input.internalSenderMeta.label);
    if (input.internalSenderMeta.kind === 'user') {
      const principalLabel = readPrincipalDisplayLabel(input.principal);
      const label =
        principalLabel && internalLabel
          ? normalizeQueuedSenderLabel(`${principalLabel} · ${internalLabel}`)
          : (principalLabel ?? internalLabel);
      return {
        kind: 'user',
        ...(label && { label }),
      };
    }
    return {
      kind: input.internalSenderMeta.kind,
      ...(internalLabel && { label: internalLabel }),
    };
  }

  if (input.isInternalAutomation) {
    return { kind: 'plugin' };
  }

  if (input.actor === 'agent' || input.isInternalAgentTool) {
    const mcpSessionId = input.isInternalAgentTool ? input.mcpCallerSessionId?.trim() : undefined;
    const source = mcpSessionId ? input.sessions.find((s) => s.id === mcpSessionId) : undefined;
    const label = normalizeQueuedSenderLabel(source?.title);
    const deviceName = source
      ? normalizeQueuedSenderLabel(source.device?.name ?? input.localDeviceName)
      : undefined;
    return {
      kind: 'agent',
      ...(mcpSessionId && { sessionId: mcpSessionId }),
      ...(label && { label }),
      ...(source?.agent && { agent: source.agent }),
      ...(deviceName && { deviceName }),
      ...(input.replyMode && { replyMode: input.replyMode }),
    };
  }

  const label = readPrincipalDisplayLabel(input.principal);
  return {
    kind: 'user',
    ...(label && { label }),
  };
}

/**
 * Determine whether an incoming message should automatically enter the daemon FIFO
 * queue instead of dispatching immediately (active queue, in-flight send, or live busy state).
 */
export async function shouldAutoQueueBusyMessage(input: {
  targetSessionId: string;
  requestId: string;
  isRemoteMessage: boolean;
  receiver?: Session;
  peer: boolean;
  actor?: 'agent';
  queueIfBusy?: boolean;
  internal: boolean;
  isAutomation: boolean;
  journal: JournalStorage;
  hub?: DeviceHub;
  events: EventStorage;
  service: PierService;
  sessionQueue: SessionQueueManager;
}): Promise<boolean> {
  const {
    targetSessionId,
    requestId,
    isRemoteMessage,
    receiver,
    peer,
    actor,
    queueIfBusy,
    internal,
    isAutomation,
    journal,
    hub,
    events,
    service,
    sessionQueue,
  } = input;
  const alreadyRecorded =
    (await journal.hasOperation(requestId)) || Boolean(await hub?.store.operationRoute(requestId));
  if (alreadyRecorded) return false;
  if (await sessionQueue.hasActive(targetSessionId)) return true;
  if (await journal.hasActiveSend?.(targetSessionId)) return true;
  let busyState = isRemoteMessage
    ? receiver?.activity.state
    : await events.observedActivityState?.(targetSessionId);
  const shouldConfirmLiveState =
    !isRemoteMessage &&
    (isBusyActivityState(busyState) ||
      (!busyState &&
        (peer || actor === 'agent' || queueIfBusy === true || internal || isAutomation)));
  if (shouldConfirmLiveState) {
    try {
      const probed = await service.read(targetSessionId, {
        recentTurns: 1,
        toolBodies: 'on-demand',
      });
      busyState = probed.session.activity.state;
      if (probed.access.mode === 'read-only' && probed.access.reasonCode === 'session_in_use') {
        return true;
      }
    } catch {
      // Fall through to standard authorization/dispatch path to surface real error;
      // never trap a local send on a stale cached busyState when live state cannot be read.
      busyState = undefined;
    }
  }
  return isBusyActivityState(busyState);
}

/** Sanitize proxy effort settings for a local session, falling back to stripping effort on read errors. */
export async function sanitizeLocalProxyEffort(input: {
  targetSessionId: string;
  requestId: string;
  settings: ReplySettings;
  service: PierService;
  providerStore: ProviderStore;
  principal?: HubPrincipal;
  warn(fields: Record<string, unknown>, msg: string): void;
}): Promise<ReplySettings | undefined> {
  const { targetSessionId, requestId, settings, service, providerStore, principal, warn } = input;
  try {
    const detail = await service.read(targetSessionId, {
      recentTurns: 1,
      toolBodies: 'on-demand',
    });
    const boundProvider = detail.provider ?? detail.session.provider;
    if (!boundProvider) return settings;
    return await providerStore.sanitizeProxySettings(
      boundProvider,
      settings,
      detail.replySelection?.model,
      { principal },
    );
  } catch (error) {
    warn(
      {
        session: targetSessionId,
        operationId: requestId,
        code: error instanceof PierError ? error.code : 'session_read_failed',
      },
      'pier.send.proxy_effort_context_unavailable',
    );
    return stripEffortSetting(settings);
  }
}

export function createServerSessionQueue(
  hooks: Pick<
    import('../server.ts').HookContext,
    | 'service'
    | 'hub'
    | 'journal'
    | 'events'
    | 'eventBus'
    | 'directory'
    | 'providerStore'
    | 'enforceMessagePermissionCeiling'
    | 'applySendPromptContributors'
    | 'emitHumanSend'
    | 'humanSendLifecycleListeners'
    | 'readRecordedOperation'
    | 'runtimeBroker'
    | 'isDraining'
    | 'app'
  >,
  routingService: RoutingService,
): SessionQueueManager {
  return new SessionQueueManager({
    store: hooks.journal.sessionQueue,
    service: hooks.service,
    hub: hooks.hub,
    journal: hooks.journal,
    events: hooks.events,
    eventBus: hooks.eventBus,
    directory: hooks.directory,
    providerStore: hooks.providerStore,
    routingService,
    enforceMessagePermissionCeiling: (sid, settings, delivery) =>
      hooks.enforceMessagePermissionCeiling(sid, settings, delivery),
    applySendPromptContributors: hooks.applySendPromptContributors,
    emitHumanSend: hooks.emitHumanSend,
    humanSendLifecycleListeners: hooks.humanSendLifecycleListeners,
    readRecordedOperation: hooks.readRecordedOperation,
    ...(hooks.runtimeBroker?.onReconnected && {
      onBrokerReconnected: hooks.runtimeBroker.onReconnected,
    }),
    isDraining: hooks.isDraining,
    log: hooks.app.log,
  });
}

/**
 * Execute post-delivery plugin callbacks (ONLY when a new send actually executed,
 * never on idempotent replay) and restore archived session state.
 */
export async function commitMessageDelivered(input: {
  executed: boolean;
  onSendDelivered: ReadonlyArray<() => void | Promise<void>>;
  requestId: string;
  targetSessionId: string;
  isShareGrant: boolean;
  archiveScope?: string;
  journal: JournalStorage;
  events: EventStorage;
  log: {
    error(fields: Record<string, unknown>, msg: string): void;
    warn(fields: Record<string, unknown>, msg: string): void;
  };
}): Promise<void> {
  if (input.executed) {
    for (const cb of input.onSendDelivered) {
      try {
        await cb();
      } catch {
        input.log.error(
          { requestId: input.requestId, sessionId: input.targetSessionId },
          'pier.plugin.delivery_hook_failed',
        );
        throw new PierError(
          'plugin_delivery_hook_failed',
          '消息已投递，插件处理失败。请按操作标识核对回执。',
          500,
        );
      }
    }
  }
  if (input.isShareGrant || !input.archiveScope) return;
  try {
    if (await input.journal.isSessionArchived(input.targetSessionId, input.archiveScope)) {
      await input.journal.setSessionArchived(input.targetSessionId, false, input.archiveScope);
      await input.events.notifyDirectoryChange();
    }
  } catch (err) {
    input.log.warn(
      {
        session: input.targetSessionId,
        code: err instanceof PierError ? err.code : 'archive_restore_failed',
      },
      'pier.session.archive_restore_failed',
    );
  }
}

export async function runWithHumanSendLifecycle(
  input: {
    sessionId: string;
    requestId: string;
    principalId?: string;
    mode: 'start' | 'steer' | 'queue';
    rawText: string;
    isHumanSend: boolean;
    humanSendLifecycleListeners: ReadonlySet<unknown>;
    emitHumanSend(event: HumanSendLifecycleEvent): void;
  },
  send: (begin: () => void) => Promise<Receipt>,
): Promise<Receipt> {
  const target = {
    sessionId: input.sessionId,
    requestId: input.requestId,
    submissionId: input.requestId,
    ...(input.principalId && { principalId: input.principalId }),
  };
  let started = false;
  const begin = () => {
    if (!input.isHumanSend || !input.humanSendLifecycleListeners.size) return;
    started = true;
    input.emitHumanSend({
      ...target,
      phase: 'dispatching',
      delivery: input.mode,
      textPreview: input.rawText.slice(0, 240),
    });
  };
  try {
    const receipt = await send(begin);
    if (started)
      input.emitHumanSend({ ...target, phase: 'delivered', delivery: input.mode, receipt });
    return receipt;
  } catch (error) {
    if (!started || error instanceof BrokerDetachedError) throw error;
    const code = error instanceof PierError ? error.code : 'delivery_unknown';
    input.emitHumanSend({
      ...target,
      phase: 'failed',
      code,
      deliveryUnknown: code === 'delivery_unknown',
    });
    throw error;
  }
}
