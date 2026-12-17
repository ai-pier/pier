import { useReplyRuntimes } from './useReplyRuntimes.ts';
import { useMentionPlugins } from './plugin-host.ts';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  sessionMentionLimits,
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
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { loadDraft, navigate, problem, readToken } from './environment.ts';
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
import {
  insertMentionIntoText,
  rankMentionCandidates,
  sessionToMention,
  type ActiveMentionRange,
} from './SessionMentionPicker.tsx';
import { pierKeys } from './pier-cache.ts';

const subscribe = subscribeComposerDraft;
const write = writeComposerDraft;
function settleDraft(id: string, requestId: string) {
  const current = loadDraft(id);
  if (current.requestId !== requestId) return;
  write(id, { text: '', settings: current.settings });
  if (current.images?.length) void discardImages(current.images);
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
  operationOptions: ReturnType<typeof createPierLifecycle>['operationOptions'];
  canReview?: boolean;
  photosInThread: ReadonlySet<string>;
  example?: { text: string; label: string };
  onManageProviders?(): void;
  onSwitchRuntime?(seed: {
    deviceId?: string;
    agent: Agent;
    cwd?: string;
    text?: string;
    permissionMode?: string;
  }): void;
  onPreviewSession?(sessionId: string): void;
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
  const [mentionRange, setMentionRange] = useState<ActiveMentionRange | null>(null);
  const [mentionButtonOpen, setMentionButtonOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);

  useEffect(() => {
    setForkTarget(null);
    setPendingFork(null);
    setForkError('');
    setMentionRange(null);
    setMentionButtonOpen(false);
    setMentionIndex(0);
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

  const sessionsById = useMemo(() => new Map((sessions ?? []).map((s) => [s.id, s])), [sessions]);
  const selectedMentionIds = useMemo(
    () => new Set((draft.mentions ?? []).map((m) => m.sessionId)),
    [draft.mentions],
  );
  const mentionTitles = useMemo(
    () =>
      (draft.mentions ?? [])
        .map((m) => m.title || sessionsById.get(m.sessionId)?.title || '')
        .filter(Boolean),
    [draft.mentions, sessionsById],
  );
  const hasMentionSupport = !!sessions && sessions.some((s) => s.id !== id);
  const plugins = useMentionPlugins();
  const inlineCandidates = useMemo(
    () =>
      mentionRange && sessions
        ? rankMentionCandidates(sessions, {
            query: mentionRange.query,
            excludeSessionId: id,
            currentTitle: detail.session.title,
            currentCwd: detail.session.cwd,
            currentDeviceId: detail.session.device?.id,
            selectedIds: selectedMentionIds,
            ranks: plugins?.ranks({ excludeSessionId: id, isEn }),
          })
        : [],
    [
      mentionRange,
      sessions,
      id,
      detail.session.title,
      detail.session.cwd,
      detail.session.device?.id,
      selectedMentionIds,
      plugins,
      isEn,
    ],
  );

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
  const mutation = useSessionSend(detail, client, ({ requestId }) => settleDraft(id, requestId));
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
  const settled = recorded?.state === 'completed' || recorded?.state === 'failed';
  const lookupCode = recovery.error instanceof PierClientError ? recovery.error.code : undefined;
  const awaitingReceipt =
    recovering && !settled && (localUnknown || lookupCode !== 'operation_not_found');
  const locked = awaitingDelivery || awaitingReceipt;
  useEffect(() => {
    if (draft.requestId && (delivered || recorded?.state === 'completed'))
      settleDraft(id, draft.requestId);
  }, [id, delivered, draft.requestId, recorded?.state]);
  const errorCode =
    recorded?.error?.code ?? (localError instanceof PierClientError ? localError.code : undefined);
  const errorText =
    !delivered && recorded?.state !== 'completed'
      ? (recorded?.error?.message ?? (localError ? problem(localError) : undefined))
      : undefined;
  const needsVerification =
    recorded?.state === 'unknown' ||
    lookupCode === 'delivery_unknown' ||
    (localUnknown && lookupCode === 'operation_not_found');
  const canConfirmUndelivered = !stale && !recovery.isFetching && needsVerification;
  const receiptStatus = needsVerification ? '送达结果待核对' : '等待确认送达';
  const hasPayload =
    !delivered && (!!draft.text.trim() || !!draft.images?.length || !!draft.mentions?.length);
  const settingsPending = !!draft.settings && !detail.canConfigureReply;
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
  function pickMention(target: Session) {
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
    setMentionRange(null);
    setMentionButtonOpen(false);
    setMentionIndex(0);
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
    setMentionRange(null);
  }
  const voice = useDictation(
    editorRef,
    awaitingDelivery || delivered ? '' : draft.text,
    updateText,
    readOnly || locked || busy || choosing || hasPayload || questions.expanded,
  );
  const queue = canQueue && (!canSteer || sendMode === 'queue');
  const sendDisabled =
    voice.active ||
    !hasPayload ||
    stale ||
    busy ||
    locked ||
    occupied ||
    choosing ||
    (!!draft.images?.length && !detail.acceptsImages);
  function submit() {
    if (
      (!canSteer && !canQueue && access.mode !== 'reply') ||
      sendDisabled ||
      attaching.current ||
      cache.isMutating({ mutationKey: key, exact: true })
    )
      return;
    setMentionRange(null);
    setMentionButtonOpen(false);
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
    // A manual repeat of an unchanged draft uses the same operation ID after an uncertain transport outcome.
    const retryId = errorCode === 'turn_changed' ? undefined : draft.requestId;
    const turnId = queue ? queueableTurnId : steerableTurnId;
    const delivery: TurnDelivery | undefined = retryId
      ? draft.requestDelivery
      : turnId
        ? { mode: queue ? 'queue' : 'steer', turnId }
        : undefined;
    const outgoing: Outgoing = {
      text: draft.text,
      images: draft.images,
      mentions: draft.mentions,
      settings: retryId
        ? (draft.requestSettings ?? undefined)
        : !delivery && detail.canConfigureReply
          ? draft.settings
          : undefined,
      delivery,
      requestId: retryId ?? crypto.randomUUID(),
    };
    write(id, {
      ...draft,
      requestId: outgoing.requestId,
      requestSettings: outgoing.settings ?? null,
      requestDelivery: outgoing.delivery,
    });
    mutation.mutate(outgoing);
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
    const merged = {
      ...settings,
      ...(current.settings?.permissionMode && {
        permissionMode: current.settings.permissionMode,
      }),
    };
    write(id, {
      ...current,
      settings: Object.keys(merged).length ? merged : undefined,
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
    mentionRange,
    setMentionRange,
    mentionButtonOpen,
    setMentionButtonOpen,
    mentionIndex,
    setMentionIndex,
    sessionsById,
    selectedMentionIds,
    mentionTitles,
    hasMentionSupport,
    inlineCandidates,
    busy,
    awaitingReply,
    delivered,
    awaitingDelivery,
    awaitingReceipt,
    locked,
    errorCode,
    errorText,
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
    pickMention,
    removeMention,
    canSteer,
    readOnly,
    updateText,
    voice,
    queue,
    sendDisabled,
    submit,
    runtimes,
  };
}
