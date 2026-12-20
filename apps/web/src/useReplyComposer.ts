import { useReplyRuntimes } from './useReplyRuntimes.ts';
import { useMentionPicker } from './useMentionPicker.ts';
import type { ActiveMentionRange } from './mention-candidates.ts';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  sessionMentionLimits,
  submissionObserved,
  submissionProgress,
  type Agent,
  type ReplySettings,
  type Receipt,
  type Detail,
  type ProviderProfile,
  type Session,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import type { FileLinkRef } from '@ai-pier/react';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { loadDraft, navigate, problem, readToken, saveDraft, sentDraftId } from './environment.ts';
import {
  composerFocusEvent,
  subscribeComposerDraft,
  writeComposerDraft,
} from './composer-draft.ts';

import { useSessionSend, type Outgoing } from './useSessionSend.ts';
import { useQuestionCard } from './QuestionCard.tsx';
import { useDictation } from './useDictation.tsx';
import type { EditorHandle } from './MarkdownEditor.tsx';
import { useLocale } from './i18n.tsx';

import { discardImages, encodeImages, storeImages, validateImages } from './draft-images.ts';
import { insertMentionIntoText, sessionToMention } from './SessionMentionPicker.tsx';
import { pierKeys } from './pier-cache.ts';
import { deriveComposerRecovery } from './composer-recovery.ts';
import { deriveComposerSendDisabled } from './composer-send-state.ts';
import { deriveSettingsConflict, type SettingsConflictErrorFact } from './composer-conflict.ts';
import {
  SETTINGS_CONFLICT_CODE,
  buildModelSettings,
  compactReplySettings,
  isActiveTurnInput,
  resolveReplySubmission,
} from './reply-submission.ts';

const subscribe = subscribeComposerDraft;
const write = writeComposerDraft;
function settleDraft(id: string, requestId: string, receipt?: Receipt, submittedAt?: number) {
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  // Transfer the references before clearing the editable draft. The transcript
  // owns them until the exact native input and its thumbnails are ready.
  if (current.requestDelivery?.mode !== 'queue') {
    const { text, mentions, images } = current;
    saveDraft(sentDraftId(id, requestId), {
      requestId,
      text,
      mentions,
      images,
      receiptClientId: receipt?.clientMessageId,
      submittedAt,
    });
  } else if (current.images?.length) void discardImages(current.images);
  write(id, { text: '', settings: current.settings });
}

export interface ComposerProps {
  id: string;
  sendMode?: TurnDelivery['mode'];
  editorMarkdown?: boolean;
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
  const { isEn } = useLocale();
  const cache = useQueryClient();
  const snapshot = useSyncExternalStore(subscribe, () => JSON.stringify(loadDraft(id)));
  const draft: ReturnType<typeof loadDraft> = useMemo(() => JSON.parse(snapshot), [snapshot]);
  const fileInput = useRef<HTMLInputElement>(null);
  const editorRef = useRef<EditorHandle>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const attaching = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [fileError, setFileError] = useState('');
  const [forkTarget, setForkTarget] = useState<ProviderProfile | null>(null);
  const [pendingFork, setPendingFork] = useState<{
    provider: ProviderProfile;
    model?: string;
  } | null>(null);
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

  useEffect(() => {
    const onFocusRequest = (event: Event) => {
      const targetId = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (targetId && targetId !== id) return;
      requestAnimationFrame(() => {
        const editor = editorRef.current;
        const el = editor?.getElement();
        if (!editor || !el) return;
        if (
          el instanceof HTMLTextAreaElement
            ? el.disabled
            : el.getAttribute('aria-disabled') === 'true'
        ) {
          return;
        }
        editor.focus();
        const end = editor.getValue().length;
        editor.setCaret(end);
        editor.scrollToBottom();
      });
    };
    window.addEventListener(composerFocusEvent, onFocusRequest);
    return () => window.removeEventListener(composerFocusEvent, onFocusRequest);
  }, [id]);

  const runtimes = useReplyRuntimes(client, detail, offline);
  const forkSendMutation = useMutation({
    mutationFn: async (plan: {
      provider: ProviderProfile;
      model?: string;
      text: string;
      images?: ReturnType<typeof loadDraft>['images'];
      mentions?: SessionMention[];
      permissionMode?: string;
      requestId: string;
    }) => {
      const encoded = plan.images?.length ? await encodeImages(plan.images) : undefined;
      return client.fork(id, plan.requestId, {
        text: plan.text,
        ...(encoded?.length && { images: encoded }),
        ...(plan.mentions?.length && { mentions: plan.mentions }),
        settings: {
          provider: plan.provider.id,
          ...(plan.model && { model: plan.model }),
          ...(plan.permissionMode && { permissionMode: plan.permissionMode }),
        },
      });
    },
    onSuccess: (receipt) => {
      const current = loadDraft(id);
      write(id, { text: '', settings: current.settings });
      if (current.images?.length) void discardImages(current.images);
      setPendingFork(null);
      setForkError('');
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      if (receipt.sessionId) navigate(receipt.sessionId);
    },
    onError: (cause) => {
      setForkError(problem(cause));
    },
  });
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
  const delivered = !!draft.requestId && submissionObserved(detail.messages, draft.requestId);
  const awaitingDelivery = sendBusy && draft.requestId === latest.outgoing.requestId && !progress;
  const mutation = useSessionSend(detail, client, ({ requestId }, receipt, at) =>
    settleDraft(id, requestId, receipt, at),
  );
  const local = latest?.outgoing.requestId === draft.requestId ? latest : undefined;
  const localError = local?.status === 'error' ? local.error : undefined;
  const localUnknown =
    localError instanceof PierClientError && localError.code === 'delivery_unknown';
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
    write(id, { ...current, requestId: undefined, requestSettings: undefined });
  }
  useEffect(() => {
    if (draft.requestId && (delivered || recorded?.state === 'completed'))
      settleDraft(id, draft.requestId, recorded?.receipt, local?.submittedAt);
  }, [id, delivered, draft.requestId, recorded?.state, recorded?.receipt, local?.submittedAt]);
  const errorCode =
    recorded?.error?.code ?? (localError instanceof PierClientError ? localError.code : undefined);
  const errorText =
    !delivered && recorded?.state !== 'completed'
      ? (recorded?.error?.message ?? (localError ? problem(localError) : undefined))
      : undefined;
  const errorDetail: SettingsConflictErrorFact | undefined = recorded?.error
    ? {
        code: recorded.error.code,
        message: recorded.error.message,
        status: recorded.error.status,
        requestId: draft.requestId,
        details: recorded.error.details,
      }
    : localError instanceof PierClientError
      ? {
          code: localError.code,
          message: localError.message,
          status: localError.status,
          requestId: localError.requestId ?? draft.requestId,
          details: localError.details,
        }
      : undefined;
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
    const initialCredential = readToken();
    attaching.current = true;
    setChoosing(true);
    setFileError('');
    try {
      validateImages(loadDraft(id).images ?? [], files);
      const added = await storeImages(files);
      if (readToken() !== initialCredential) {
        await discardImages(added);
        return;
      }
      const current = loadDraft(id);
      try {
        write(id, {
          ...current,
          images: [...(current.images ?? []), ...added],
          requestId: undefined,
          requestSettings: undefined,
        });
      } catch (err) {
        await discardImages(added);
        throw err;
      }
    } catch (err) {
      setFileError(problem(err));
    } finally {
      attaching.current = false;
      setChoosing(false);
    }
  }
  function pickMention(target: Session, mentionRange: ActiveMentionRange | null) {
    const current = loadDraft(id);
    const caret = editorRef.current?.getCaret() ?? current.text.length;
    const { nextText, nextCaret } = insertMentionIntoText(
      current.text,
      mentionRange,
      caret,
      target.title || target.id,
    );
    const existing = current.mentions ?? [];
    const nextMentions = existing.some((m) => m.sessionId === target.id)
      ? existing
      : [...existing, sessionToMention(target)].slice(0, sessionMentionLimits.count);
    editorRef.current?.queueCaret(nextCaret);
    write(id, {
      ...current,
      text: nextText,
      mentions: nextMentions,
      requestId: undefined,
      requestSettings: undefined,
    });
    editorRef.current?.focus();
  }

  function removeMention(targetSessionId: string) {
    const current = loadDraft(id);
    const next = (current.mentions ?? []).filter((m) => m.sessionId !== targetSessionId);
    write(id, {
      ...current,
      mentions: next.length ? next : undefined,
      requestId: undefined,
      requestSettings: undefined,
    });
  }

  const canSteer = !!steerableTurnId && !pendingFork;
  const canQueue = !!queueableTurnId && !pendingFork;
  const readOnly = access.mode === 'read-only' && !occupied && !canSteer && !canQueue;
  function updateText(text: string) {
    try {
      write(id, { ...loadDraft(id), text, requestId: undefined, requestSettings: undefined });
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
  // The conflict recovery action must mirror the resend guard: when the session
  // is neither reply-capable nor steer/queue-addressable it cannot deliver, so
  // the button is disabled rather than silently no-oping.
  const recoveryCapabilityBlocked = !canSteer && !canQueue && access.mode !== 'reply';
  const recoveryActionDisabled = recoveryCapabilityBlocked || sendDisabled;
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
  const blockedReason = access.mode === 'read-only' ? access.reason : undefined;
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
        provider: pendingFork.provider,
        model: pendingFork.model,
        text: draft.text,
        images: draft.images,
        mentions: draft.mentions,
        permissionMode: draft.settings?.permissionMode,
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
      recoveryCapabilityBlocked ||
      sendDisabled ||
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
      setPendingFork({ ...pendingFork, model: settings?.model });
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
    });
  }
  function changePermission(permissionMode?: string) {
    const current = loadDraft(id);
    const { permissionMode: _previous, ...other } = current.settings ?? {};
    const settings = { ...other, ...(permissionMode && { permissionMode }) };
    write(id, {
      ...current,
      settings: Object.keys(settings).length ? settings : undefined,
      requestId: undefined,
      requestSettings: undefined,
    });
  }

  return {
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
    blockedReason,
    recoveryHardError,
    recoveryErrorText,
    retryRecovery,
    unlockRecovery,
    canConfirmUndelivered,
    receiptStatus,
    readOnlyReason: readOnly ? access.reason : undefined,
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
