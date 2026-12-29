import { parsePeerMessageEnvelope, type ReplySettings } from '@ai-pier/core';

/** A rename or an unavailable directory must not change the identity of a submitted send. */
export function messageIdentity(raw: string) {
  const { text, meta } = parsePeerMessageEnvelope(raw);
  return meta ? [meta.fromSessionId, meta.replyMode, text] : raw;
}

/**
 * Canonical settings shape shared by Journal and SessionQueue idempotency digests.
 * Includes sorted, deduplicated `disallowedTools` so altering tool restrictions
 * under the same `requestId` is always rejected as `request_conflict`.
 */
export function normalizeIdentitySettings(settings?: ReplySettings | null) {
  if (!settings) return null;
  const disallowedTools = settings.disallowedTools?.length
    ? [...new Set(settings.disallowedTools)].sort()
    : undefined;
  return {
    model: settings.model,
    effort: settings.effort,
    ...(settings.serviceTier && {
      serviceTier: settings.serviceTier,
    }),
    ...(settings.permissionMode && {
      permissionMode: settings.permissionMode,
    }),
    ...(settings.provider && {
      provider: settings.provider,
    }),
    ...(disallowedTools && {
      disallowedTools,
    }),
  };
}
