import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  normalizeQueuedSenderLabel,
  queuedMessageSenderKinds,
  type QueuedMessageSenderKind,
} from '@ai-pier/core';
import type { HubPrincipal } from '../hub-policy.ts';

const VALID_SENDER_KINDS = new Set<string>(queuedMessageSenderKinds);

// Only in-process HTTP injections can present this server's secret and a live principal nonce.
export function createInternalAuth() {
  const secret = randomBytes(32).toString('base64url');
  const expected = Buffer.from(secret);
  const principals = new Map<string, HubPrincipal>();

  function hasInternalSecret(headers: Record<string, unknown>) {
    const value = headers['x-pier-internal-secret'];
    if (typeof value !== 'string') return false;
    const provided = Buffer.from(value);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  function scopePrincipal(principal: HubPrincipal) {
    const nonce = randomBytes(16).toString('base64url');
    principals.set(nonce, principal);
    return {
      headers: { 'x-pier-internal-secret': secret, 'x-pier-internal-principal': nonce },
      cleanup() {
        principals.delete(nonce);
      },
    };
  }

  function agentToolAuth(principal?: HubPrincipal) {
    const isDefaultAdmin =
      principal?.role === 'admin' && principal.id === 'admin' && principal.metadata === undefined;
    const scope = principal && !isDefaultAdmin ? scopePrincipal(principal) : undefined;
    const headers: Record<string, string> = {
      ...(scope?.headers ?? { 'x-pier-internal-secret': secret }),
      'x-pier-agent-tool': '1',
    };
    return { headers, cleanup: scope?.cleanup };
  }

  return {
    agentToolAuth,
    scopePrincipal,
    internalPrincipal(headers: Record<string, unknown>, nonce: string) {
      return hasInternalSecret(headers) ? principals.get(nonce) : undefined;
    },
    isInternalAgentToolRequest(headers: Record<string, unknown>) {
      return headers['x-pier-agent-tool'] === '1' && hasInternalSecret(headers);
    },
    isInternalAutomationRequest(headers: Record<string, unknown>) {
      return headers['x-pier-internal-origin'] === 'automation' && hasInternalSecret(headers);
    },
    internalSenderMeta(
      headers: Record<string, unknown>,
    ): { kind?: QueuedMessageSenderKind; label?: string; pluginId?: string } | undefined {
      if (!hasInternalSecret(headers)) return undefined;
      const rawKind = headers['x-pier-internal-sender-kind'];
      const kind =
        typeof rawKind === 'string' && VALID_SENDER_KINDS.has(rawKind)
          ? (rawKind as QueuedMessageSenderKind)
          : undefined;
      const rawLabel = headers['x-pier-internal-sender-label'];
      const label = typeof rawLabel === 'string' ? normalizeQueuedSenderLabel(rawLabel) : undefined;
      const rawPluginId = headers['x-pier-internal-sender-plugin-id'];
      const pluginId =
        typeof rawPluginId === 'string' ? normalizeQueuedSenderLabel(rawPluginId) : undefined;
      if (!kind && !label && !pluginId) return undefined;
      return { ...(kind && { kind }), ...(label && { label }), ...(pluginId && { pluginId }) };
    },
  };
}
