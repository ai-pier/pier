import {
  normalizeQueuedSenderLabel,
  type PeerMessageReplyMode,
  type QueuedMessageSender,
  type Session,
} from '@ai-pier/core';
import type { HubPrincipal } from '../hub-policy.ts';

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
