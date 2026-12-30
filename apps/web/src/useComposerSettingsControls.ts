import { useCallback } from 'react';
import type { Detail, ReplySettings } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { writeComposerDraft } from './composer-draft.ts';
import { EMPTY_REQUEST_ENVELOPE } from './draft-schema.ts';
import { loadDraft } from './environment.ts';
import { buildModelSettings, SETTINGS_CONFLICT_CODE } from './reply-submission.ts';
import type { ComposerForkPlan } from './useComposerFork.ts';
import { bumpPermissionSwitchEpoch, useLivePermissionSwitch } from './useLivePermissionSwitch.ts';

export function applyPendingForkModelChange(
  pendingFork: ComposerForkPlan,
  settings?: ReplySettings,
): ComposerForkPlan {
  const prevModel = pendingFork.model?.trim() || undefined;
  const nextModel = settings?.model?.trim() || undefined;
  const explicitModel = !nextModel
    ? false
    : nextModel !== prevModel
      ? true
      : Boolean(pendingFork.explicitModel);
  return {
    ...pendingFork,
    model: settings?.model,
    explicitModel,
    effort: settings?.effort,
    serviceTier: settings?.serviceTier,
  };
}

export function useComposerSettingsControls({
  id,
  client,
  detail,
  pendingFork,
  setPendingFork,
  forkMode,
  occupied,
  connectionDisconnected,
  stale,
}: {
  id: string;
  client: PierClient;
  detail: Detail;
  pendingFork: ComposerForkPlan | null;
  setPendingFork: (plan: ComposerForkPlan | null) => void;
  forkMode: boolean;
  occupied: boolean;
  connectionDisconnected: boolean;
  stale: boolean;
}) {
  const livePermission = useLivePermissionSwitch({
    client,
    sessionId: id,
    activityState: detail.session.activity.state,
    currentMode: detail.replySelection?.permissionMode,
    enabled: !forkMode && !occupied && !connectionDisconnected && !stale,
  });
  const { clearError, canHotSwitch, applyLive } = livePermission;
  const replySelection = detail.replySelection;

  const changeModel = useCallback(
    (settings?: ReplySettings) => {
      if (pendingFork) {
        setPendingFork(applyPendingForkModelChange(pendingFork, settings));
        return;
      }
      const current = loadDraft(id);
      if (
        settings?.model === current.settings?.model &&
        settings?.effort === current.settings?.effort &&
        settings?.serviceTier === current.settings?.serviceTier
      )
        return;
      const nextSettings = buildModelSettings({
        next: settings,
        retainedPermissionMode: current.settings?.permissionMode,
        effective: replySelection,
      });
      writeComposerDraft(id, {
        ...current,
        settings: nextSettings,
        forkRequestId: undefined,
        ...EMPTY_REQUEST_ENVELOPE,
        ...(current.failedSend?.code === SETTINGS_CONFLICT_CODE ? { failedSend: undefined } : {}),
      });
    },
    [id, pendingFork, setPendingFork, replySelection],
  );

  const changePermission = useCallback(
    (permissionMode?: string) => {
      clearError();
      if (pendingFork) {
        setPendingFork({ ...pendingFork, permissionMode });
        return;
      }
      if (permissionMode && canHotSwitch) {
        applyLive(permissionMode);
        return;
      }
      bumpPermissionSwitchEpoch(id, client);
      const current = loadDraft(id);
      const { permissionMode: _previous, ...other } = current.settings ?? {};
      const settings = { ...other, ...(permissionMode && { permissionMode }) };
      writeComposerDraft(id, {
        ...current,
        settings: Object.keys(settings).length ? settings : undefined,
        forkRequestId: undefined,
        ...(current.requestId ? {} : EMPTY_REQUEST_ENVELOPE),
        ...(current.failedSend?.code === SETTINGS_CONFLICT_CODE ? { failedSend: undefined } : {}),
      });
    },
    [id, client, pendingFork, setPendingFork, clearError, canHotSwitch, applyLive],
  );

  return { livePermission, changeModel, changePermission };
}
