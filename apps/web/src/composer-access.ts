import {
  isAbnormalReadOnlyAccess,
  isShareReadOnlyAccess,
  type Access,
  type Detail,
  type ProviderProfile,
  type ReplySettings,
} from '@ai-pier/core';
import type { ComposerForkPlan } from './useComposerFork.ts';

type ReadOnlyAccess = Extract<Access, { mode: 'read-only' }>;

const reasons = {
  session_in_use: ['会话正在使用中，暂时无法发送。', 'This session is in use. Sending is paused.'],
  share_read_only: ['当前为只读分享会话，仅可查看内容。', 'This shared session is view-only.'],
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

/**
 * Only external public read-only share visitors hide the composer. Personal
 * workbench sessions ALWAYS render a live editable composer so stale or buggy
 * read-only projections never lock the user out of typing or sending.
 */
export function isComposerHiddenReadOnly(access: Access): boolean {
  return isShareReadOnlyAccess(access);
}

/**
 * True when an errored/interrupted session cannot accept direct replies in place
 * (`access.mode === 'read-only'` for an abnormal runtime reason such as Codex
 * `systemError`), yet the runtime proves the session is forkable and reachable.
 */
export function canForkContinueOnError(detail: Detail, offline: boolean): boolean {
  if (detail.access.mode !== 'read-only') return false;
  if (!isAbnormalReadOnlyAccess(detail.access)) return false;
  if (detail.canFork !== true) return false;
  if (detail.session.device && offline) return false;
  const state = detail.session.activity.state;
  return (
    state === 'failed' ||
    state === 'interrupted' ||
    Boolean(detail.lastFailure ?? detail.session.lastFailure)
  );
}

/** Resolve the fork plan when either explicit Fork arming or error Fork-continue mode is active. */
export function resolveActiveForkPlan(input: {
  pendingFork: ComposerForkPlan | null;
  forkContinueOnError: boolean;
  currentProvider: ProviderProfile;
  draftSettings?: ReplySettings;
  replySelection?: ReplySettings;
}): ComposerForkPlan | null {
  if (input.pendingFork) return input.pendingFork;
  if (!input.forkContinueOnError) return null;
  return {
    provider: input.currentProvider,
    model: input.draftSettings?.model,
    ...(input.draftSettings?.model?.trim() ? { explicitModel: true } : {}),
    effort: input.draftSettings?.effort,
    permissionMode: input.draftSettings?.permissionMode ?? input.replySelection?.permissionMode,
  };
}

/**
 * Project non-blocking read-only explanation to a single UI surface so the
 * same reason is never duplicated across both the above-composer notice banner
 * and the inline composer toolbar status slot.
 */
export function resolveComposerReadOnlyNotice(input: {
  access: Access;
  readOnly: boolean;
  occupied: boolean;
  forkContinueOnError: boolean;
  showConflict: boolean;
  questionsExpanded: boolean;
  isEn: boolean;
}): {
  bannerNotice?: string;
  inlineStatusHint?: string;
} {
  if (
    input.readOnly ||
    input.occupied ||
    input.forkContinueOnError ||
    input.access.mode !== 'read-only'
  ) {
    return {};
  }
  const reason = readOnlyReason(input.access, input.isEn);
  if (!reason) return {};
  if (!input.showConflict && !input.questionsExpanded) {
    return { bannerNotice: reason };
  }
  return { inlineStatusHint: reason };
}
