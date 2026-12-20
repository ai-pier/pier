import type { Access } from '@ai-pier/core';

type ReadOnlyAccess = Extract<Access, { mode: 'read-only' }>;

const reasons = {
  session_in_use: ['会话正在使用中，暂时无法发送。', 'This session is in use. Sending is paused.'],
  native_context_unavailable: [
    '原会话上下文不可用，暂时无法发送。',
    'The original session context is unavailable. Sending is paused.',
  ],
  ownership_unavailable: [
    '暂时无法确认会话归属，无法发送。',
    'Session ownership could not be verified. Sending is paused.',
  ],
  ownership_conflict: [
    '会话归属冲突，无法发送。',
    'Conflicting session ownership prevents sending.',
  ],
  identity_pending: [
    '正在确认会话身份，暂时无法发送。',
    'Session identity verification is pending. Sending is paused.',
  ],
} satisfies Record<NonNullable<ReadOnlyAccess['reasonCode']>, [string, string]>;

// Access mode and capabilities decide availability. A free-form reason can add
// context, but a diagnostic identifier is only useful in the original details.
export function readOnlyReason(access: ReadOnlyAccess, isEn: boolean): string | undefined {
  if (access.reasonCode && Object.hasOwn(reasons, access.reasonCode))
    return reasons[access.reasonCode][isEn ? 1 : 0];
  const reason = access.reason.trim();
  if (!reason || /^(?:[A-Z0-9]+|[a-zA-Z0-9]+(?:[._:-][a-zA-Z0-9]+)+)$/.test(reason)) return;
  return reason;
}
