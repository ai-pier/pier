import { useComposerFork, type ComposerForkPlan } from './useComposerFork.ts';
import { useExecutionPresets } from './useExecutionPresets.ts';
import { presetSelection } from './execution-preset-selection.ts';
import { useReplyRuntimes } from './useReplyRuntimes.ts';
import { useMentionPicker } from './useMentionPicker.ts';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import {
  appendAttachmentsToText,
  submissionObserved,
  submissionProgress,
  type ProviderProfile,
} from '@ai-pier/core';
import { PierClientError } from '@ai-pier/sdk';
import type { ComposerProps } from './composer-types.ts';
export type { ComposerProps } from './composer-types.ts';
import { getDraftStorageNamespace, loadDraft, loadDraftSnapshot } from './environment.ts';
import { useComposerBeforeSend, useRegisterComposerFocus } from './composer-before-send.ts';
import {
  subscribeComposerDraft,
  subscribeComposerFocus,
  writeComposerDraft,
} from './composer-draft.ts';
import { CLEARED_REQUEST_ENVELOPE } from './draft-schema.ts';
import { settleDraft } from './draft-settlement.ts';
import { dismissDraftFailedSend, recordDraftSendFailure } from './composer-failed-send.ts';
import { computeDraftContentSignature } from './send-in-progress-details.ts';
import { useComposerOperationRecovery } from './usePendingReconcile.ts';
import { useSessionSend, type Outgoing } from './useSessionSend.ts';
import { useQuestionCard } from './QuestionCard.tsx';
import { useDictation } from './useDictation.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';
import { useLocale } from './i18n.tsx';
import {
  deriveComposerQueueState,
  deriveComposerSendDisabled,
  deriveRunningTurnStagedNotice,
  hasComposerDraftPayload,
  type ComposerEffectiveDeliveryMode,
} from './composer-send-state.ts';
import { deriveSettingsConflict } from './composer-conflict.ts';
import {
  canForkContinueOnError,
  isComposerHiddenReadOnly,
  resolveActiveForkPlan,
} from './composer-access.ts';
import { newForkRequestId } from './fork-request-id.ts';
import { useComposerDraftActions } from './useComposerDraftActions.ts';
import { useComposerSettingsControls } from './useComposerSettingsControls.ts';
import {
  SETTINGS_CONFLICT_CODE,
  effectiveStagedSettings,
  resolveForcedQueueDelivery,
  resolveReplySubmission,
} from './reply-submission.ts';
import { useComposerSettingsProjection } from './composer-settings-projection.ts';

const subscribe = subscribeComposerDraft;
const write = writeComposerDraft;

export function useReplyComposer({
  id,
  sendMode = 'steer',
  onChangeSendMode,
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
  onBeforeSend,
  registerFocusComposer,
}: ComposerProps) {
  const { access, steerableTurnId, queueableTurnId } = detail;
  const questions = useQuestionCard(detail.pendingQuestions, {
    id,
    client,
    stale,
    operationOptions,
    shortcutsActive,
  });
  const { locale, isEn } = useLocale();
  const cache = useQueryClient();
  const mountedNamespace = useRef(getDraftStorageNamespace());
  const subscribeDraft = useCallback((listener: () => void) => subscribe(listener, id), [id]);
  const getDraftSnapshot = useCallback(() => loadDraftSnapshot(id), [id]);
  const draft = useSyncExternalStore(subscribeDraft, getDraftSnapshot);
  const fileInput = useRef<HTMLInputElement>(null);
  const editorRef = useRef<EditorHandle>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [forkTarget, setForkTarget] = useState<ProviderProfile | null>(null);
  const [pendingFork, setPendingFork] = useState<ComposerForkPlan | null>(null);
  const [forkError, setForkError] = useState('');
  const [localSendMode, setLocalSendMode] = useState(sendMode);
  const [interruptSendArmed, setInterruptSendArmed] = useState(false);
  useEffect(() => {
    setLocalSendMode(sendMode);
  }, [sendMode]);
  const preferredSendMode = onChangeSendMode ? sendMode : localSendMode;
  const draftActions = useComposerDraftActions({
    id,
    client,
    isEn,
    acceptsImages: detail.acceptsImages,
    persistedAttachments: draft.attachments,
    editorRef,
  });
  const picker = useMentionPicker({
    sessions,
    onPick: draftActions.pickMention,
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
    setInterruptSendArmed(false);
  }, [id]);
  useEffect(() => subscribeComposerFocus(id, () => editorRef.current), [id]);
  useRegisterComposerFocus(registerFocusComposer, editorRef);
  const beforeSend = useComposerBeforeSend({
    id,
    onBeforeSend,
    isEn,
    onError: draftActions.setFileError,
  });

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
  const keys = ['reply', id];
  const states = useMutationState({
    filters: { mutationKey: keys, exact: true },
    select: (m) => ({
      status: m.state.status,
      submittedAt: m.state.submittedAt,
      error: m.state.error,
      outgoing: m.state.variables as Outgoing,
    }),
  });
  const latest = states.at(-1);
  const sendBusy = latest?.status === 'pending';
  const busy = sendBusy || forkSendMutation.isPending || beforeSend.intercepting;
  const progress = sendBusy ? submissionProgress(detail, latest.outgoing.requestId) : undefined;
  const acceptedAt = progress?.at ? Date.parse(progress.at) : NaN;
  const awaitingReply = useMemo(
    () =>
      !stale && progress?.awaitingReply
        ? { since: Number.isFinite(acceptedAt) ? acceptedAt : undefined }
        : undefined,
    [stale, progress?.awaitingReply, acceptedAt],
  );
  const deliveredByRequest =
    !!draft.requestId && submissionObserved(detail.messages, draft.requestId);
  const deliveredFailedRequestId =
    !draft.requestId &&
    draft.failedSend?.requestId &&
    submissionObserved(detail.messages, draft.failedSend.requestId)
      ? draft.failedSend.requestId
      : undefined;
  const delivered = deliveredByRequest || !!deliveredFailedRequestId;
  const failedCurrentRequest = !!draft.requestId && draft.failedSend?.requestId === draft.requestId;
  const awaitingDelivery =
    sendBusy && draft.requestId === latest.outgoing.requestId && !progress && !failedCurrentRequest;
  const mutation = useSessionSend(
    detail,
    client,
    ({ requestId, settings, sendNowIfBusy, storageNamespace }, receipt, at, acceptedAt) => {
      if (storageNamespace !== undefined && getDraftStorageNamespace() !== storageNamespace) return;
      if (sendNowIfBusy) setInterruptSendArmed(false);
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
      settleDraft(id, requestId, receipt, at, storageNamespace, locale, acceptedAt);
    },
    ({ requestId, storageNamespace }, error) => {
      recordDraftSendFailure(id, requestId, error, locale, storageNamespace);
    },
  );
  const local = latest?.outgoing.requestId === draft.requestId ? latest : undefined;
  const localError = local?.status === 'error' ? local.error : undefined;
  const clearInterruptArmed = useCallback(() => setInterruptSendArmed(false), []);
  const {
    recoveryState,
    recoveryErrorText,
    activeFailedSend,
    showingPendingReconcileBanner,
    pendingReconcileUnknowns,
    dismissAllPendingReconcileUnknowns,
    errorCode,
    errorText,
    errorDetail,
    retryRecovery,
    dismissPendingReconcile,
  } = useComposerOperationRecovery({
    id,
    draft,
    messages: detail.messages,
    delivered,
    deliveredByRequest,
    deliveredFailedRequestId,
    hasLocalAttempt: !!local,
    localError,
    localSubmittedAt: local?.submittedAt,
    stale,
    locale,
    mountedNamespace: mountedNamespace.current,
    operationOptions,
    onClearInterruptArmed: clearInterruptArmed,
  });
  const awaitingReceipt = recoveryState.awaitingReceipt;
  const locked = awaitingDelivery || recoveryState.locked;
  const recoveryHardError = recoveryState.hardLookupError;
  const clearDraftLock = (current: ReturnType<typeof loadDraft>) => {
    const unlocked = { ...current, ...CLEARED_REQUEST_ENVELOPE };
    write(id, unlocked);
    return unlocked;
  };
  const unlockRecovery = () => {
    const current = loadDraft(id);
    if (current.requestId === draft.requestId) clearDraftLock(current);
  };
  const dismissFailedSend = () => {
    if (showingPendingReconcileBanner) dismissPendingReconcile();
    else dismissDraftFailedSend(id);
  };
  const receiptStatus = recoveryState.needsVerification ? '送达结果待核对' : '等待确认送达';
  const hasDraftPayload = (current: ReturnType<typeof loadDraft>) =>
    hasComposerDraftPayload(current, draftActions.readyAttachments.length);
  const hasPayload = !delivered && hasDraftPayload(draft);
  const {
    occupied,
    occupiedBlocked,
    hasPendingInteraction,
    canSteer,
    canDaemonQueue,
    canDaemonQueueEscape,
    canQueue,
    canInterruptSend,
    canDirectInsert,
    directInsertKind,
    canSwitchDelivery,
    effectiveDeliveryMode,
    queue,
    interruptSend,
  } = deriveComposerQueueState({
    detail,
    pendingFork: Boolean(pendingFork),
    preferredMode: preferredSendMode,
    preferInterruptSend: interruptSendArmed,
  });
  useEffect(() => {
    if (!canInterruptSend || !canQueue) {
      setInterruptSendArmed(false);
    }
  }, [canInterruptSend, canQueue]);
  const selectDeliveryMode = useCallback(
    (mode: ComposerEffectiveDeliveryMode) => {
      if (mode === 'interrupt') {
        setInterruptSendArmed(true);
        return;
      }
      setInterruptSendArmed(false);
      if (onChangeSendMode) onChangeSendMode(mode);
      else setLocalSendMode(mode);
    },
    [onChangeSendMode],
  );
  const canConfigureReply = Boolean(detail.canConfigureReply);
  const settingsProjection = useComposerSettingsProjection(id, draft, detail.replySelection, {
    canConfigureReply,
    steerableTurnId,
    queueableTurnId,
    canDaemonQueue,
    preferQueue: queue,
    sendNowIfBusy: interruptSend,
    activityState: detail.session.activity.state,
  });
  const stagedSettings = settingsProjection.staged;
  const hasStagedSettings = settingsProjection.hasStagedSettings;
  const settingsHeldForNextTurn = settingsProjection.settingsHeldForNextTurn;
  const settingsPending = canConfigureReply && settingsHeldForNextTurn;
  const runningTurnNotice = pendingFork
    ? undefined
    : deriveRunningTurnStagedNotice({
        canConfigureReply: detail.canConfigureReply,
        isRunning: detail.session.activity.state === 'running',
        hasStagedSettings,
        settingsHeldForNextTurn,
        canQueue,
        canInterruptSend,
        effectiveDeliveryMode,
        isEn,
      });
  const draftPhotos = draft.images?.filter((photo) => !photosInThread.has(photo.key));
  const forkContinueOnError = !pendingFork && canForkContinueOnError(detail, offline);
  const forkMode = Boolean(pendingFork || forkContinueOnError);
  // Only external public read-only shares hide the composer; personal workbench
  // sessions always render a live editable composer.
  const readOnly = isComposerHiddenReadOnly(access);
  const voice = useDictation(
    editorRef,
    awaitingDelivery || delivered ? '' : draft.text,
    (text) => {
      draftActions.updateText(text);
      picker.close();
    },
    readOnly || locked || busy || draftActions.choosing || hasPayload || questions.expanded,
  );
  const isSendBlocked = (current: ReturnType<typeof loadDraft>, includeIntercepting: boolean) =>
    deriveComposerSendDisabled({
      voiceActive: voice.active,
      hasPayload: !delivered && hasDraftPayload(current),
      stale,
      busy: includeIntercepting ? busy : sendBusy || forkSendMutation.isPending,
      locked,
      occupied: occupiedBlocked,
      choosing: draftActions.choosing,
      connectionDisconnected,
      imagesNotAccepted: !!current.images?.length && !detail.acceptsImages,
      attachmentsPending: draftActions.attachmentsUploading || draftActions.attachmentsHasError,
    });
  const sendDisabled = isSendBlocked(draft, true);
  const conflictDecision = deriveSettingsConflict({
    error: errorDetail,
    accessMode: access.mode,
    canSteer,
    canQueue,
    canNativeQueue: Boolean(queueableTurnId),
    canDaemonQueue,
    preferQueue: queue,
    activityState: detail.session.activity.state,
    canConfigureReply: detail.canConfigureReply,
    stagedSettings,
    requestSettings: draft.requestSettings,
    currentSettings: detail.replySelection,
  });
  const recoveryActionDisabled = !conflictDecision || conflictDecision.blocked || sendDisabled;

  const isDispatchLocked = () =>
    draftActions.attaching.current || cache.isMutating({ mutationKey: keys, exact: true }) > 0;
  function submit() {
    if (readOnly || sendDisabled || isDispatchLocked() || beforeSend.isIntercepting()) return;
    picker.close();
    const current = loadDraft(id);
    if (!hasDraftPayload(current)) return;
    if (!beforeSend.tryIntercept(current, draftActions.readyPersistedAttachments)) {
      dispatchSubmit(current);
    }
  }
  function dispatchSubmit(currentDraft: ReturnType<typeof loadDraft>) {
    if (currentDraft.mentions?.length) onMentionSent?.(id, currentDraft.mentions);
    const activeFork = resolveActiveForkPlan({
      pendingFork,
      forkContinueOnError,
      currentProvider: runtimes.currentProvider,
      draftSettings: currentDraft.settings,
      replySelection: detail.replySelection,
    });
    if (activeFork) {
      setForkError('');
      const forkRequestId = currentDraft.forkRequestId || newForkRequestId();
      if (currentDraft.forkRequestId !== forkRequestId)
        write(id, { ...currentDraft, forkRequestId });
      forkSendMutation.submitFork({
        ...activeFork,
        text: appendAttachmentsToText(
          currentDraft.text,
          draftActions.readyAttachments,
          isEn ? 'en' : 'zh',
        ),
        images: currentDraft.images,
        mentions: currentDraft.mentions,
        permissionMode: activeFork.permissionMode ?? currentDraft.settings?.permissionMode,
        requestId: forkRequestId,
      });
      return;
    }
    commitSubmission(currentDraft, errorCode);
  }
  beforeSend.onFallbackRef.current = (latest) => {
    if (!readOnly && !isDispatchLocked() && !isSendBlocked(latest, false)) dispatchSubmit(latest);
  };

  const canRunManualDispatch = () =>
    !readOnly &&
    !busy &&
    !beforeSend.isIntercepting() &&
    !stale &&
    !connectionDisconnected &&
    !isDispatchLocked();

  function dispatchManual(forceQueue: boolean) {
    if (!canRunManualDispatch() || (forceQueue && !canDaemonQueueEscape)) return;
    const current = loadDraft(id);
    if (hasDraftPayload(current)) commitSubmission(clearDraftLock(current), undefined, forceQueue);
  }
  const forceResend = () => dispatchManual(false);
  const sendAsQueued = () => dispatchManual(true);

  function commitSubmission(
    current: ReturnType<typeof loadDraft>,
    code: string | undefined,
    forceQueue = false,
  ) {
    const decision = resolveReplySubmission({
      steerableTurnId,
      queueableTurnId,
      canDaemonQueue,
      activityState: detail.session.activity.state,
      canConfigureReply: detail.canConfigureReply,
      preferQueue: forceQueue || queue,
      sendNowIfBusy: forceQueue ? false : interruptSend,
      stagedSettings: effectiveStagedSettings(current.settings, detail.replySelection),
      requestId: code === 'turn_changed' || forceQueue ? undefined : current.requestId,
      requestSettings: current.requestSettings,
      requestDelivery: forceQueue ? undefined : current.requestDelivery,
      requestSendNowIfBusy: forceQueue ? undefined : current.requestSendNowIfBusy,
      errorCode: code,
      newRequestId: crypto.randomUUID(),
    });
    const delivery = forceQueue
      ? resolveForcedQueueDelivery({ canDaemonQueueEscape, fallback: decision.delivery })
      : decision.delivery;
    const readyPersisted = draftActions.readyPersistedAttachments;
    const outgoing: Outgoing = {
      storageNamespace: getDraftStorageNamespace(),
      text: appendAttachmentsToText(current.text, readyPersisted, isEn ? 'en' : 'zh'),
      rawText: current.text,
      images: current.images,
      ...(readyPersisted.length ? { attachments: readyPersisted } : {}),
      mentions: current.mentions,
      requestId: decision.requestId,
      ...(decision.settings && { settings: decision.settings }),
      ...(delivery && { delivery }),
      ...(!forceQueue && decision.sendNowIfBusy && { sendNowIfBusy: true }),
    };
    write(id, {
      ...current,
      requestId: outgoing.requestId,
      requestDraftSignature: computeDraftContentSignature(current),
      requestCancelled: undefined,
      requestSettings: outgoing.settings ?? null,
      requestDelivery: outgoing.delivery,
      requestSendNowIfBusy: outgoing.sendNowIfBusy,
      failedSend: undefined,
    });
    mutation.mutate(outgoing);
  }

  function resendAsInterjection() {
    if (recoveryActionDisabled || isDispatchLocked() || beforeSend.isIntercepting()) return;
    const current = loadDraft(id);
    if (hasDraftPayload(current)) commitSubmission(current, SETTINGS_CONFLICT_CODE);
  }

  const { livePermission, changeModel, changePermission } = useComposerSettingsControls({
    id,
    client,
    detail,
    pendingFork,
    setPendingFork,
    forkMode,
    occupied,
    connectionDisconnected,
    stale,
  });

  return {
    livePermission,
    questions,
    occupied,
    occupiedBlocked,
    isEn,
    draft,
    fileInput,
    editorRef,
    formRef,
    fileError: draftActions.fileError,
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
    forceResend,
    sendAsQueued,
    activeFailedSend,
    pendingReconcileUnknowns,
    dismissAllPendingReconcileUnknowns,
    inFlightActive: recoveryState.inFlightActive,
    needsVerification: recoveryState.needsVerification,
    dismissFailedSend,
    canConfirmUndelivered: recoveryState.canConfirmUndelivered,
    receiptStatus,
    changeModel,
    changePermission,
    choosing: draftActions.choosing,
    setFileError: draftActions.setFileError,
    stagedSettings,
    hasStagedSettings,
    settingsHeldForNextTurn,
    settingsPending,
    runningTurnNotice,
    draftPhotos,
    draftAttachments: draftActions.attachments,
    attach: (files: File[]) => draftActions.attach(files, locked),
    removeMention: draftActions.removeMention,
    removePhoto: draftActions.removePhoto,
    removeAttachment: draftActions.removeAttachment,
    retryAttachment: draftActions.retryAttachment,
    canSteer,
    canDaemonQueueEscape,
    canQueue,
    canInterruptSend,
    canDirectInsert,
    directInsertKind,
    canSwitchDelivery,
    effectiveDeliveryMode,
    hasPendingInteraction,
    selectDeliveryMode,
    forkContinueOnError,
    forkMode,
    readOnly,
    updateText: draftActions.updateText,
    voice,
    queue,
    sendDisabled,
    recoveryActionDisabled,
    submit,
    resendAsInterjection,
    runtimes,
  };
}
