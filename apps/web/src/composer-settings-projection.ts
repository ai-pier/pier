import { useEffect, useMemo } from 'react';
import type { ReplySettings } from '@ai-pier/core';
import {
  compactReplySettings,
  effectiveStagedSettings,
  projectComposerSettings,
  type ComposerSettingsProjection,
  type ProjectComposerSettingsInput,
} from '@ai-pier/core/reply-settings-projection';
import { writeComposerDraft } from './composer-draft.ts';
import { loadDraft } from './environment.ts';
import type { Draft } from './draft-schema.ts';

/**
 * Project composer settings from the live draft and runtime `replySelection`,
 * and prune redundant persisted overrides once the runtime has already applied
 * matching settings (unless a send/failure envelope is currently active).
 */
export function useComposerSettingsProjection(
  id: string,
  draft: Draft,
  appliedSettings: ReplySettings | undefined,
  submissionFacts: Omit<ProjectComposerSettingsInput, 'rawDraftSettings' | 'appliedSettings'>,
): ComposerSettingsProjection {
  const projection = useMemo(
    () =>
      projectComposerSettings({
        ...submissionFacts,
        rawDraftSettings: draft.settings,
        appliedSettings,
      }),
    [
      draft.settings,
      appliedSettings,
      submissionFacts.canConfigureReply,
      submissionFacts.steerableTurnId,
      submissionFacts.queueableTurnId,
      submissionFacts.canDaemonQueue,
      submissionFacts.preferQueue,
      submissionFacts.sendNowIfBusy,
      submissionFacts.activityState,
    ],
  );

  const { staged } = projection;
  useEffect(() => {
    if (draft.requestId || draft.failedSend || !draft.settings) return;
    const rawCompact = compactReplySettings(draft.settings);
    const same =
      rawCompact?.model === staged?.model &&
      rawCompact?.effort === staged?.effort &&
      rawCompact?.serviceTier === staged?.serviceTier &&
      rawCompact?.permissionMode === staged?.permissionMode;
    if (same) return;
    const latestDraft = loadDraft(id);
    if (latestDraft.requestId || latestDraft.failedSend || !latestDraft.settings) return;
    const nextSettings = effectiveStagedSettings(latestDraft.settings, appliedSettings);
    writeComposerDraft(id, { ...latestDraft, settings: nextSettings });
  }, [id, draft.requestId, draft.failedSend, draft.settings, staged, appliedSettings]);

  return projection;
}
