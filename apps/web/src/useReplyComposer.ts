import { useComposerFork, type ComposerForkPlan } from './useComposerFork.ts';
import { useExecutionPresets } from './useExecutionPresets.ts';
import { presetSelection } from './execution-preset-selection.ts';
import { useReplyRuntimes } from './useReplyRuntimes.ts';
import { useMentionPicker } from './useMentionPicker.ts';
import type { ActiveMentionRange } from './mention-candidates.ts';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  submissionObserved,
  submissionProgress,
  type Agent,
  type ReplySettings,
  type Detail,
  type ProviderProfile,
  type Session,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import type { FileLinkRef } from '@ai-pier/react';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { getDraftStorageNamespace, loadDraft, problem } from './environment.ts';
import {
  applyDraftMention,
  attachDraftImages,
  removeDraftMention,
  subscribeComposerDraft,
  subscribeComposerFocus,
  writeComposerDraft,
} from './composer-draft.ts';
import { settleDraft } from './draft-settlement.ts';
import {
  DELIVERY_UNKNOWN_CODE,
  clearDeliveredFailedDraft,
  deriveComposerErrorFacts,
  dismissDraftFailedSend,
  isDeliveryUnknownError,
  recordDraftSendFailure,
  recordRecoveredOperationFailure,
  releaseMissingOperationLock,
} from './composer-failed-send.ts';

import { useSessionSend, type Outgoing } from './useSessionSend.ts';
import { useQuestionCard } from './QuestionCard.tsx';
import { clearDraftPermissionMode, useLivePermissionSwitch } from './useLivePermissionSwitch.ts';
import { useDictation } from './useDictation.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';
import { useLocale } from './i18n.tsx';
import { deriveComposerRecovery } from './composer-recovery.ts';
import { deriveComposerSendDisabled } from './composer-send-state.ts';
import { deriveSettingsConflict } from './composer-conflict.ts';
import {
  SETTINGS_CONFLICT_CODE,
  buildModelSettings,
  compactReplySettings,
  isActiveTurnInput,
  resolveReplySubmission,
} from './reply-submission.ts';

const subscribe = subscribeComposerDraft;
const write = writeComposerDraft;

export interface ComposerProps {
  id: string;
  sendMode?: TurnDelivery['mode'];
  editorMarkdown?: boolean;
  deferRichEditor?: boolean;
  detail: Detail;
  sessions?: readonly Session[];
  client: PierClient;
  stale: boolean;
  offline: boolean;
  /** Global Hub/browser connectivity is down; drafts remain local. */
  connectionDisconnected?: boolean;
  operationOptions: ReturnType<typeof createPierLifecycle>['operationOptions'];
  canReview?: boolean;
  photosInThread: ReadonlySet<string>;
  example?: { text: string; label: string };
  onManageProviders?(): void;
  onSwitchRuntime?(seed: {
    sourceSessionId?: string;
    deviceId?: string;
    agent: Agent;
    cwd?: string;
    text?: string;
    permissionMode?: string;
  }): void;
  onPreviewSession?(sessionId: string): void;
  onOpenFile?(ref: FileLinkRef): void;
  onMentionSent?(fromSessionId: string, mentions: readonly SessionMention[]): void;
  shortcutsActive?: boolean;
  /** Incrementing trigger from sibling thread controls (e.g. Approvals bar) to open the Fork escape dialog. */
  externalForkRequestSeq?: number;
}
export function useReplyComposer({
  id,
  sendMode = 'steer',
  detail,
  sessions,
  client,
  stale,
  offline,
  connectionDisconnected = false,
  operationOptions,
  photosInThread,
  onMentionSent,
  shortcutsActive = true,
}: ComposerProps) {
  const { access } = detail;
  const { steerableTurnId, queueableTurnId } = detail;
  const questions = useQuestionCard(detail.pendingQuestions, {
    id,
    client,
    stale,
    operationOptions,
    shortcutsActive,
  });
  const occupied = access.mode === 'read-only' && access.reasonCode === 'session_in_use';
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const mountedNamespace = useRef(getDraftStorageNamespace());
  const snapshot = useSyncExternalStore(subscribe, () => JSON.stringify(loadDraft(id)));
  const draft: ReturnType<typeof loadDraft> = useMemo(() => JSON.parse(snapshot), [snapshot]);
  const fileInput = useRef<HTMLInputElement>(null);
  const editorRef = useRef<EditorHandle>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const attaching = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [fileError, setFileError] = useState('');
  const [forkTarget, setForkTarget] = useState<ProviderProfile | null>(null);
  const [pendingFork, setPendingFork] = useState<ComposerForkPlan | null>(null);
  const [forkError, setForkError] = useState('');
  const picker = useMentionPicker({
    sessions,
    onPick: pickMention,
    mentions: draft.mentions,
    excludeSessionId: id,
    currentTitle: detail.session.title,
    currentCwd: detail.session.cwd,
    currentDeviceId: detail.session.device?.id,
  });
  useEffect(() => {
    setForkTarget(null);
    setPendingFork(null);
    setForkError('');
  }, [id]);

  useEffect(() => subscribeComposerFocus(id, () => editorRef.current), [id]);

  const runtimes = useReplyRuntimes(client, detail, offline);
  const presets = useExecutionPresets(client, detail.access.mode === 'reply');
  const forkSendMutation = useComposerFork({
    detail,
    client,
    deviceId: runtimes.remoteDeviceId,
    record: presets.record,
    complete: () => {
      setPendingFork(null);
      setForkError('');
    },
    onError: setForkError,
  });
  const forkSendError = forkSendMutation.error;
  const forkReloadRequired =
    Boolean(forkError) &&
    forkSendError instanceof PierClientError &&
    forkSendError.code === 'runtime_reload_required';
  const forkReloadDetails = forkReloadRequired ? forkSendError.details : undefined;
  const key = ['reply', id];
  const states = useMutationState({
    filters: { mutationKey: key, exact: true },
    select: (m) => ({
      status: m.state.status,
      submittedAt: m.state.submittedAt,
      error: m.state.error,
      outgoing: m.state.variables as Outgoing,
    }),
  });
  const latest = states.at(-1);
  const sendBusy = latest?.status === 'pending';
  const busy = sendBusy || forkSendMutation.isPending;
  const progress = sendBusy ? submissionProgress(detail, latest.outgoing.requestId) : undefined;
  const acceptedAt = progress?.at ? Date.parse(progress.at) : NaN;
  const awaitingReply =
    !stale && progress?.awaitingReply
      ? { since: Number.isFinite(acceptedAt) ? acceptedAt : undefined }
      : undefined;
  const deliveredByRequest =
    !!draft.requestId && submissionObserved(detail.messages, draft.requestId);
  const deliveredFailedRequestId =
    !draft.requestId &&
    draft.failedSend?.requestId &&
    submissionObserved(detail.messages, draft.failedSend.requestId)
      ? draft.failedSend.requestId
      : undefined;
  const delivered = deliveredByRequest || !!deliveredFailedRequestId;
  const awaitingDelivery = sendBusy && draft.requestId === latest.outgoing.requestId && !progress;
  const mutation = useSessionSend(
    detail,
    client,
    ({ requestId, settings, storageNamespace }, receipt, at) => {
      if (storageNamespace !== undefined && getDraftStorageNamespace() !== storageNamespace) return;
      if (settings) {
        presets.record({
          ...presetSelection(
            client,
            runtimes.remoteDeviceId,
            detail.session,
            runtimes.currentProvider,
            { ...detail.replySelection, ...settings },
          ),
          requestId,
        });
      }
      settleDraft(id, requestId, receipt, at, storageNamespace);
    },
    ({ requestId, storageNamespace }, error) => {
      recordDraftSendFailure(id, requestId, error, locale, storageNamespace);
    },
  );
  const local = latest?.outgoing.requestId === draft.requestId ? latest : undefined;
  const localError = local?.status === 'error' ? local.error : undefined;
  const persistedUnknown =
    !!draft.requestId &&
    draft.failedSend?.code === DELIVERY_UNKNOWN_CODE &&
    draft.failedSend.requestId === draft.requestId;
  const localUnknown =
    (localError !== undefined && isDeliveryUnknownError(localError)) || persistedUnknown;
  const recovering = !!draft.requestId && !delivered && (!local || localUnknown);
  const recovery = useQuery({
    ...operationOptions(id, draft.requestId ?? ''),
    enabled: recovering && !stale,
    // Check the original journal while it reports a live submission. Never send in this query.
    refetchInterval: (query) =>
      query.state.status === 'success' && query.state.data?.state === 'submitted' ? 1000 : false,
  });
  const recorded = recovery.data?.kind === 'message' ? recovery.data : undefined;
  const lookupCode = recovery.error instanceof PierClientError ? recovery.error.code : undefined;
  const recoveryState = deriveComposerRecovery({
    hasRequestId: !!draft.requestId,
    delivered,
    hasLocalAttempt: !!local,
    localUnknown,
    recordedState: recorded?.state,
    lookupCode,
    recoveryIsError: recovery.isError,
    recoveryIsFetching: recovery.isFetching,
    stale,
  });
  const settled = recoveryState.settled;
  const awaitingReceipt = recoveryState.awaitingReceipt;
  const locked = awaitingDelivery || recoveryState.locked;
  // A failed recovery lookup (503/500/network) is surfaced explicitly so the
  // user can retry the query or unlock the draft instead of being stuck.
  const recoveryHardError = recoveryState.hardLookupError;
  const recoveryErrorText = recoveryHardError ? problem(recovery.error) : undefined;
  function retryRecovery() {
    void recovery.refetch();
  }
  function unlockRecovery() {
    const current = loadDraft(id);
    if (current.requestId !== draft.requestId) return;
    write(id, {
      ...current,
      requestId: undefined,
      requestSettings: undefined,
      requestDelivery: undefined,
      failedSend: undefined,
    });
  }
  function dismissFailedSend() {
    dismissDraftFailedSend(id);
  }
  useEffect(() => {
    const namespace = mountedNamespace.current;
    if (getDraftStorageNamespace() !== namespace) return;
    if (draft.requestId && (deliveredByRequest || recorded?.state === 'completed')) {
      settleDraft(id, draft.requestId, recorded?.receipt, local?.submittedAt, namespace);
    } else if (deliveredFailedRequestId) {
      clearDeliveredFailedDraft(id, deliveredFailedRequestId, namespace);
    } else if (draft.requestId && recorded?.state === 'failed') {
      recordRecoveredOperationFailure(id, draft.requestId, recorded.error, locale, namespace);
    } else if (draft.requestId && lookupCode === 'operation_not_found' && draft.failedSend) {
      releaseMissingOperationLock(id, draft.requestId, namespace);
    }
  }, [
    id,
    locale,
    deliveredByRequest,
    deliveredFailedRequestId,
    draft.requestId,
    draft.failedSend,
    recorded?.state,
    recorded?.receipt,
    recorded?.error,
    lookupCode,
    local?.submittedAt,
  ]);
  const { errorCode, errorText, errorDetail } = deriveComposerErrorFacts({
    delivered,
    draft,
    recorded,
    localError,
    locale,
  });
  const needsVerification = recoveryState.needsVerification;
  const canConfirmUndelivered = recoveryState.canConfirmUndelivered;
  const receiptStatus = needsVerification ? '送达结果待核对' : '等待确认送达';
  const hasPayload =
    !delivered && (!!draft.text.trim() || !!draft.images?.length || !!draft.mentions?.length);
  const compactStagedSettings = compactReplySettings(draft.settings);
  const hasStagedSettings = !!compactStagedSettings;
  // Settings are held for the next turn whenever this send targets a live turn
  // (explicit steer/queue or a running activity the adapter will steer
  // implicitly) or the route does not permit configuration. The running-state
  // guard also covers a stale `canConfigureReply` snapshot.
  const settingsHeldForNextTurn =
    hasStagedSettings &&
    isActiveTurnInput({
      steerableTurnId,
      queueableTurnId,
      activityState: detail.session.activity.state,
    });
  const settingsPending =
    hasStagedSettings && (!detail.canConfigureReply || settingsHeldForNextTurn);
  const draftPhotos = draft.images?.filter((photo) => !photosInThread.has(photo.key));
  async function attach(files: File[]) {
    if (!files.length || attaching.current || !detail.acceptsImages || locked) return;
    attaching.current = true;
    setChoosing(true);
    setFileError('');
    try {
      await attachDraftImages(id, files);
    } catch (err) {
      setFileError(problem(err));
    } finally {
      attaching.current = false;
      setChoosing(false);
    }
  }
  function pickMention(target: Session, mentionRange: ActiveMentionRange | null) {
    const caret = editorRef.current?.getCaret() ?? loadDraft(id).text.length;
    const nextCaret = applyDraftMention(id, target, mentionRange, caret);
    editorRef.current?.queueCaret(nextCaret);
    editorRef.current?.focus();
  }
  function removeMention(targetSessionId: string) {
    removeDraftMention(id, targetSessionId);
  }

  const canSteer = !!steerableTurnId && !pendingFork;
  const canQueue = !!queueableTurnId && !pendingFork;
  const readOnly = access.mode === 'read-only' && !occupied && !canSteer && !canQueue;
  function updateText(text: string) {
    try {
      write(id, {
        ...loadDraft(id),
        text,
        requestId: undefined,
        requestSettings: undefined,
        requestDelivery: undefined,
        failedSend: undefined,
      });
      setFileError('');
    } catch (err) {
      setFileError(problem(err));
      throw err;
    }
  }
  const voice = useDictation(
    editorRef,
    awaitingDelivery || delivered ? '' : draft.text,
    (text) => {
      updateText(text);
      picker.close();
    },
    readOnly || locked || busy || choosing || hasPayload || questions.expanded,
  );
  const queue = canQueue && (!canSteer || sendMode === 'queue');
  const sendDisabled = deriveComposerSendDisabled({
    voiceActive: voice.active,
    hasPayload,
    stale,
    busy,
    locked,
    occupied,
    choosing,
    connectionDisconnected,
    imagesNotAccepted: !!draft.images?.length && !detail.acceptsImages,
  });
  const conflictDecision = deriveSettingsConflict({
    error: errorDetail,
    accessMode: access.mode,
    canSteer,
    canQueue,
    preferQueue: queue,
    activityState: detail.session.activity.state,
    canConfigureReply: detail.canConfigureReply,
    stagedSettings: draft.settings,
    requestSettings: draft.requestSettings,
    currentSettings: detail.replySelection,
  });
  const recoveryActionDisabled = !conflictDecision || conflictDecision.blocked || sendDisabled;
  function submit() {
    if (
      (!canSteer && !canQueue && access.mode !== 'reply') ||
      sendDisabled ||
      attaching.current ||
      cache.isMutating({ mutationKey: key, exact: true })
    )
      return;
    picker.close();
    if (draft.mentions?.length) onMentionSent?.(id, draft.mentions);
    if (pendingFork) {
      setForkError('');
      forkSendMutation.mutate({
        ...pendingFork,
        text: draft.text,
        images: draft.images,
        mentions: draft.mentions,
        permissionMode: pendingFork.permissionMode ?? draft.settings?.permissionMode,
        requestId: draft.requestId || crypto.randomUUID(),
      });
      return;
    }
    commitSubmission(draft, errorCode);
  }

  // Single envelope producer for both the normal send and the explicit
  // settings-conflict recovery. `code` is the last definitive error; the pure
  // resolver owns idempotent replay versus a fresh safe envelope.
  function commitSubmission(current: ReturnType<typeof loadDraft>, code: string | undefined) {
    // A manual repeat of an unchanged draft uses the same operation ID after an uncertain transport outcome.
    // `turn_changed` invalidates the old envelope; a definitive settings conflict rebuilds a safe one.
    const replayRequestId = code === 'turn_changed' ? undefined : current.requestId;
    const decision = resolveReplySubmission({
      steerableTurnId,
      queueableTurnId,
      activityState: detail.session.activity.state,
      canConfigureReply: detail.canConfigureReply,
      preferQueue: queue,
      stagedSettings: current.settings,
      requestId: replayRequestId,
      requestSettings: current.requestSettings,
      requestDelivery: current.requestDelivery,
      errorCode: code,
      newRequestId: crypto.randomUUID(),
    });
    const outgoing: Outgoing = {
      storageNamespace: getDraftStorageNamespace(),
      text: current.text,
      images: current.images,
      mentions: current.mentions,
      requestId: decision.requestId,
      ...(decision.settings && { settings: decision.settings }),
      ...(decision.delivery && { delivery: decision.delivery }),
    };
    write(id, {
      ...current,
      requestId: outgoing.requestId,
      requestSettings: outgoing.settings ?? null,
      requestDelivery: outgoing.delivery,
      failedSend: undefined,
    });
    mutation.mutate(outgoing);
  }

  // Explicit recovery action for a definitive `reply_settings_unavailable`.
  // It reuses the single producer with fresh facts: while the turn is live it
  // sends a settings-free interjection and retains settings for the next turn;
  // if the turn already ended it sends a genuine new turn with the retained
  // settings. Never invoked automatically.
  function resendAsInterjection() {
    if (
      recoveryActionDisabled ||
      attaching.current ||
      cache.isMutating({ mutationKey: key, exact: true })
    )
      return;
    const current = loadDraft(id);
    if (!current.text.trim() && !current.images?.length && !current.mentions?.length) return;
    commitSubmission(current, SETTINGS_CONFLICT_CODE);
  }

  function changeModel(settings?: ReplySettings) {
    if (pendingFork) {
      setPendingFork({ ...pendingFork, model: settings?.model, effort: settings?.effort });
      return;
    }
    const current = loadDraft(id);
    if (
      settings?.model === current.settings?.model &&
      settings?.effort === current.settings?.effort
    )
      return;
    const nextSettings = buildModelSettings({
      next: settings,
      retainedPermissionMode: current.settings?.permissionMode,
      effective: detail.replySelection,
    });
    write(id, {
      ...current,
      settings: nextSettings,
      requestId: undefined,
      requestSettings: undefined,
      ...(current.failedSend?.code === SETTINGS_CONFLICT_CODE ? { failedSend: undefined } : {}),
    });
  }
  const livePermission = useLivePermissionSwitch({
    client,
    sessionId: id,
    activityState: detail.session.activity.state,
    currentMode: detail.replySelection?.permissionMode,
    enabled: !pendingFork && !occupied && !connectionDisconnected && !stale,
  });
  function changePermission(permissionMode?: string) {
    livePermission.clearError();
    if (pendingFork) {
      setPendingFork({ ...pendingFork, permissionMode });
    } else if (permissionMode && livePermission.canHotSwitch) {
      if (permissionMode === detail.replySelection?.permissionMode) {
        clearDraftPermissionMode(id);
        return;
      }
      livePermission.applyLive(permissionMode);
      return;
    }
    const current = loadDraft(id);
    const { permissionMode: _previous, ...other } = current.settings ?? {};
    const settings = { ...other, ...(permissionMode && { permissionMode }) };
    write(id, {
      ...current,
      settings: Object.keys(settings).length ? settings : undefined,
      requestId: undefined,
      requestSettings: undefined,
      ...(current.failedSend?.code === SETTINGS_CONFLICT_CODE ? { failedSend: undefined } : {}),
    });
  }

  return {
    livePermission,
    questions,
    occupied,
    isEn,
    draft,
    fileInput,
    editorRef,
    formRef,
    fileError,
    forkTarget,
    setForkTarget,
    pendingFork,
    setPendingFork,
    forkError,
    setForkError,
    forkReloadRequired,
    forkReloadDetails,
    picker,
    busy,
    awaitingReply,
    delivered,
    awaitingDelivery,
    awaitingReceipt,
    locked,
    errorCode,
    errorText,
    errorDetail,
    conflictDecision,
    recoveryHardError,
    recoveryErrorText,
    retryRecovery,
    unlockRecovery,
    dismissFailedSend,
    canConfirmUndelivered,
    receiptStatus,
    changeModel,
    changePermission,
    choosing,
    setFileError,
    settingsPending,
    draftPhotos,
    attach,
    removeMention,
    canSteer,
    readOnly,
    updateText,
    voice,
    queue,
    sendDisabled,
    recoveryActionDisabled,
    submit,
    resendAsInterjection,
    runtimes,
  };
}
