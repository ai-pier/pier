/**
 * Thin Web re-export of `@ai-pier/core/reply-settings-projection` so Web and
 * React Embed share a single source of truth for staged settings & submission
 * delivery decisions.
 */
export {
  SETTINGS_CONFLICT_CODE,
  buildModelSettings,
  compactReplySettings,
  effectiveStagedSettings,
  isActiveTurnInput,
  projectComposerSettings,
  resolveCurrentDelivery,
  resolveForcedQueueDelivery,
  resolveReplySubmission,
  stripDeliveredSettings,
  type BuildModelSettingsInput,
  type ComposerSettingsProjection,
  type ProjectComposerSettingsInput,
  type ReplySubmissionFacts,
  type ResolveReplySubmissionInput,
  type ResolvedReplySubmission,
} from '@ai-pier/core/reply-settings-projection';
