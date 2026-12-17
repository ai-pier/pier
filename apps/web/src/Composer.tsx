import { useMentionPlugins } from './plugin-host.ts';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  nativeProviderId,
  sessionMentionLimits,
  submissionObserved,
  submissionProgress,
  type Agent,
  type Detail,
  type ProviderProfile,
  type Session,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import type { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import { agentName, loadDraft, navigate, problem, readToken } from './environment.ts';
import {
  composerFocusEvent,
  subscribeComposerDraft,
  writeComposerDraft,
} from './composer-draft.ts';

import { useSessionSend, type Outgoing } from './useSessionSend.ts';
import { useQuestionCard } from './QuestionCard.tsx';
import { useDictation } from './useDictation.tsx';
import { MarkdownEditor, type EditorHandle } from './MarkdownEditor.tsx';
import { PlanDock } from '@ai-pier/react';
import { RunningBar } from './RunningBar.tsx';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';

import {
  acceptImages,
  discardImages,
  encodeImages,
  storeImages,
  validateImages,
} from './draft-images.ts';
import { DraftPhoto } from './DraftPhoto.tsx';
import { ExecutionPanel, type RuntimeChoice } from './ExecutionPanel.tsx';
import { ForkProviderDialog } from './ForkProviderDialog.tsx';
import {
  findActiveMentionQuery,
  insertMentionIntoText,
  rankMentionCandidates,
  SessionMentionChips,
  SessionMentionPopover,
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
export function Composer({
  id,
  sendMode = 'steer',
  editorMarkdown = true,
  detail,
  sessions,
  client,
  stale,
  offline,
  operationOptions,
  canReview,
  photosInThread,
  example,
  onManageProviders,
  onSwitchRuntime,
  onPreviewSession,
  onMentionSent,
  shortcutsActive = true,
}: {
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
}) {
  const { access } = detail;
  const { steerableTurnId, queueableTurnId, queuedMessages } = detail;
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

  const remoteDeviceId = detail.session.device?.id;
  const canSwitchProvider = detail.canFork === true && (!remoteDeviceId || !offline);
  const runtimesQuery = useQuery({
    queryKey: ['runtimes', remoteDeviceId ?? ''],
    queryFn: ({ signal }) => client.runtimes({ deviceId: remoteDeviceId, signal }),
    enabled: !remoteDeviceId || !offline,
    retry: false,
  });
  const workspaceDevicesQuery = useQuery({
    queryKey: ['new-session-devices'],
    queryFn: ({ signal }) => client.workspaceDevices({ signal }),
    enabled: !!remoteDeviceId && !offline,
    retry: false,
  });
  const availableRuntimes: RuntimeChoice[] = useMemo(() => {
    if (!remoteDeviceId) return runtimesQuery.data ?? [];
    if (offline) return [];
    if (runtimesQuery.data?.length) {
      const list: RuntimeChoice[] = [...runtimesQuery.data];
      if (!list.some((item) => item.id === detail.session.agent)) {
        list.unshift({
          id: detail.session.agent,
          label: agentName(detail.session.agent, detail.session.agentLabel),
          canCreate: true,
        });
      }
      return list;
    }
    if (!workspaceDevicesQuery.data?.changed) return [];
    const remote = workspaceDevicesQuery.data.devices.find(
      (d) => d.id === remoteDeviceId && d.online,
    );
    const agents = remote?.creationAgents ?? [];
    const list: RuntimeChoice[] = agents.map((runtimeId) => ({
      id: runtimeId,
      label: agentName(runtimeId, remote?.creationAgentLabels?.[runtimeId]),
      canCreate: true,
    }));
    if (list.length > 0 && !list.some((item) => item.id === detail.session.agent)) {
      list.unshift({
        id: detail.session.agent,
        label: agentName(detail.session.agent, detail.session.agentLabel),
        canCreate: true,
      });
    }
    return list;
  }, [
    remoteDeviceId,
    detail.session.agent,
    detail.session.agentLabel,
    offline,
    runtimesQuery.data,
    workspaceDevicesQuery.data,
  ]);
  const providersQuery = useQuery({
    queryKey: ['providers', remoteDeviceId ?? ''],
    queryFn: ({ signal }) => client.providers({ deviceId: remoteDeviceId, signal }),
    enabled: canSwitchProvider,
    retry: false,
  });
  const currentProviderId = detail.provider ?? detail.session.provider ?? nativeProviderId;
  const supportedWireApis = runtimesQuery.data?.find(
    (runtime) => runtime.id === detail.session.agent,
  )?.supportedWireApis;
  const compatibleProviders = useMemo(() => {
    if (!canSwitchProvider || !supportedWireApis?.length) return [];
    const list = (providersQuery.data ?? []).filter(
      (profile) =>
        profile.mode === 'native' ||
        (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi)),
    );
    if (!list.some((p) => p.id === currentProviderId)) {
      list.unshift({
        id: currentProviderId,
        label: currentProviderId === nativeProviderId ? '原生（默认）' : currentProviderId,
        mode: currentProviderId === nativeProviderId ? 'native' : 'proxy',
        hasCredentials: true,
      });
    }
    return list;
  }, [canSwitchProvider, supportedWireApis, providersQuery.data, currentProviderId]);
  const currentProvider =
    compatibleProviders.find((p) => p.id === currentProviderId) ??
    ({
      id: currentProviderId,
      label: currentProviderId === nativeProviderId ? '原生（默认）' : currentProviderId,
      mode: currentProviderId === nativeProviderId ? 'native' : 'proxy',
      hasCredentials: true,
    } satisfies ProviderProfile);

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
  return (
    <>
      <div className="composer">
        <div className="reading">
          <PlanDock
            sessionId={id}
            messages={detail.messages}
            turns={detail.turns}
            active={detail.session.activity.state === 'running'}
            locale={isEn ? 'en' : 'zh'}
          />
          <RunningBar
            detail={detail}
            client={client}
            stale={stale}
            awaitingReply={awaitingReply}
            questionOpen={questions.expanded}
          />
          {example &&
            !questions.expanded &&
            access.mode === 'reply' &&
            !draft.text &&
            !draft.images?.length &&
            !locked && (
              <button
                type="button"
                className="text-button demo-starter"
                onClick={() =>
                  write(id, {
                    ...draft,
                    text: example.text,
                    requestId: undefined,
                    requestSettings: undefined,
                  })
                }
              >
                {example.label}
              </button>
            )}
          {(fileError || forkError) && (
            <p role="alert" className="problem">
              {fileError || forkError}
            </p>
          )}
          {((errorText && draft.requestId) || awaitingReceipt) && (
            <div role="alert" className="problem">
              <span>{errorText ?? '正在核对这条消息的送达状态。'}</span>
              {canConfirmUndelivered && (
                <div>
                  <span>请先核对原会话，确认没有收到消息后再重新发送。</span>{' '}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      write(id, { ...draft, requestId: undefined, requestSettings: undefined })
                    }
                  >
                    已核对未送达，重新编辑
                  </button>
                </div>
              )}
              {errorCode === `${detail.session.agent}_auth_required` && (
                <div>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      write(id, { ...draft, requestId: undefined, requestSettings: undefined })
                    }
                  >
                    认证已恢复，重新编辑
                  </button>
                </div>
              )}
            </div>
          )}
          {!!queuedMessages?.length && (
            <details className="reply-queue" data-testid="reply-queue">
              <summary>
                已排队 {queuedMessages.length} 条<span>{queuedMessages[0].text || '图片'}</span>
              </summary>
              <ol>
                {queuedMessages.map((m) => (
                  <li key={m.id}>{m.text || '图片'}</li>
                ))}
              </ol>
            </details>
          )}
          {questions.panel}
          {readOnly ? (
            !questions.expanded && (
              <div className="readonly" data-testid="read-only">
                <strong>{canReview ? '暂不可续聊' : '仅可查看'}</strong>
                <span>{access.reason}</span>
                {detail.lastReplyModel && (
                  <span className="readonly-model" title={detail.lastReplyModel}>
                    上次使用 · {detail.lastReplyModel}
                  </span>
                )}
              </div>
            )
          ) : (
            <form
              ref={formRef}
              onPaste={(e) => {
                const images = Array.from(e.clipboardData.files);
                if (detail.acceptsImages && images.length) {
                  e.preventDefault();
                  void attach(images);
                }
              }}
              onDragOver={(e) => {
                if (detail.acceptsImages && e.dataTransfer.types.includes('Files'))
                  e.preventDefault();
              }}
              onDrop={(e) => {
                if (detail.acceptsImages && e.dataTransfer.files.length) {
                  e.preventDefault();
                  void attach(Array.from(e.dataTransfer.files));
                }
              }}
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              {pendingFork && (
                <div className="fork-armed-banner" role="status" data-testid="fork-armed-banner">
                  <span>
                    <Icon name="gitBranch" size={13} />
                    <strong>已确认 Fork 切换：</strong>发送此消息将保留原会话，并新建绑定「
                    {pendingFork.provider.label}」
                    {pendingFork.model ? `（${pendingFork.model}）` : ''}的会话
                  </span>
                  <button
                    type="button"
                    className="quiet-link-btn"
                    disabled={busy}
                    onClick={() => {
                      setPendingFork(null);
                      setForkError('');
                    }}
                  >
                    取消切换
                  </button>
                </div>
              )}
              {!delivered && !!draftPhotos?.length && (
                <div className="draft-photos">
                  {draftPhotos.map((photo) => (
                    <DraftPhoto
                      key={photo.key}
                      image={photo}
                      disabled={locked || choosing}
                      remove={() => {
                        write(id, {
                          text: draft.text,
                          settings: draft.settings,
                          images: draft.images?.filter((i) => i.key !== photo.key),
                        });
                        void discardImages([photo]);
                        setFileError('');
                      }}
                    />
                  ))}
                </div>
              )}
              {!delivered && !!draft.mentions?.length && (
                <SessionMentionChips
                  mentions={draft.mentions}
                  sessionsById={sessionsById}
                  disabled={locked || busy}
                  onRemove={removeMention}
                  onPreview={onPreviewSession}
                />
              )}
              <label className="sr-only" htmlFor="reply">
                {isEn ? 'Reply to session' : '回复当前会话'}
              </label>
              <MarkdownEditor
                ref={editorRef}
                markdown={editorMarkdown}
                variant="composer"
                resetKey={id}
                id="reply"
                rows={2}
                ariaLabel={isEn ? 'Reply to session' : '回复当前会话'}
                testId="reply-input"
                placeholder={
                  voice.active || awaitingDelivery
                    ? ''
                    : busy
                      ? isEn
                        ? 'Draft your next message…'
                        : '可以先写下一条消息…'
                      : occupied
                        ? isEn
                          ? 'Session is active elsewhere; you can still draft a message…'
                          : '会话正在使用中，可以先输入草稿…'
                        : queue
                          ? isEn
                            ? 'Queue a message for the next turn…'
                            : '给下一轮发送消息…'
                          : canSteer || detail.session.activity.state === 'running'
                            ? isEn
                              ? 'Add steering instructions to the active turn…'
                              : '给当前轮补充说明…'
                            : hasMentionSupport
                              ? isEn
                                ? 'What shall we work on? Type @ to mention any peer session across devices'
                                : '今天我们来做些什么？输入 @ 可提及关联会话'
                              : isEn
                                ? 'What shall we work on?'
                                : '今天我们来做些什么？'
                }
                value={voice.text}
                readOnly={voice.active}
                disabled={locked}
                acceptsFiles={detail.acceptsImages}
                submitOnEnter
                mentionTitles={mentionTitles}
                onChange={(nextText, caret) => {
                  updateText(nextText);
                  if (hasMentionSupport) {
                    const active = findActiveMentionQuery(nextText, caret);
                    setMentionRange(active);
                    if (active) {
                      setMentionButtonOpen(false);
                      setMentionIndex(0);
                    }
                  }
                }}
                onSelectionChange={(currentText, caret) => {
                  if (!hasMentionSupport) return;
                  setMentionRange(findActiveMentionQuery(currentText, caret));
                }}
                onSubmit={submit}
                onMentionKeyDown={(e) => {
                  if (!mentionRange || !hasMentionSupport) return false;
                  if (e.key === 'ArrowDown' && inlineCandidates.length) {
                    e.preventDefault();
                    setMentionIndex((prev) => (prev + 1) % inlineCandidates.length);
                    return true;
                  }
                  if (e.key === 'ArrowUp' && inlineCandidates.length) {
                    e.preventDefault();
                    setMentionIndex(
                      (prev) => (prev - 1 + inlineCandidates.length) % inlineCandidates.length,
                    );
                    return true;
                  }
                  if (
                    (e.key === 'Enter' || e.key === 'Tab') &&
                    !e.isComposing &&
                    inlineCandidates.length > 0
                  ) {
                    e.preventDefault();
                    const picked =
                      inlineCandidates[Math.min(mentionIndex, inlineCandidates.length - 1)];
                    if (picked) pickMention(picked);
                    return true;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setMentionRange(null);
                    return true;
                  }
                  return false;
                }}
              />
              {hasMentionSupport && sessions && (
                <SessionMentionPopover
                  open={!!mentionRange || mentionButtonOpen}
                  anchorRef={formRef}
                  sessions={sessions}
                  query={mentionRange?.query ?? ''}
                  searchable={mentionButtonOpen && !mentionRange}
                  excludeSessionId={id}
                  currentTitle={detail.session.title}
                  currentCwd={detail.session.cwd}
                  receiverDeviceId={remoteDeviceId}
                  selectedIds={selectedMentionIds}
                  highlightedIndex={mentionIndex}
                  onHighlightChange={setMentionIndex}
                  onPick={pickMention}
                  onClose={() => {
                    setMentionRange(null);
                    setMentionButtonOpen(false);
                  }}
                />
              )}
              {voice.notice}
              <div className="compose-actions">
                <div className="compose-controls">
                  {detail.acceptsImages && (
                    <>
                      <input
                        hidden
                        ref={fileInput}
                        type="file"
                        accept={acceptImages}
                        multiple
                        aria-label="选择回复图片"
                        onChange={(e) => {
                          void attach(Array.from(e.currentTarget.files ?? []));
                          e.currentTarget.value = '';
                        }}
                      />
                      <button
                        className="compose-attach"
                        type="button"
                        aria-label={isEn ? 'Attach image' : '添加图片'}
                        title={isEn ? 'Attach image' : '添加图片'}
                        disabled={busy || locked || choosing}
                        onClick={() => fileInput.current?.click()}
                      >
                        <Icon name="plus" size={15} />
                      </button>
                    </>
                  )}
                  {hasMentionSupport && (
                    <button
                      className={
                        'compose-attach' + (mentionButtonOpen || mentionRange ? ' is-active' : '')
                      }
                      type="button"
                      aria-label={isEn ? 'Mention session' : '提及会话'}
                      title={isEn ? 'Mention peer session (@)' : '提及关联会话 (@)'}
                      data-testid="compose-mention-btn"
                      disabled={busy || locked}
                      onClick={() => {
                        setMentionRange(null);
                        setMentionIndex(0);
                        setMentionButtonOpen((prev) => !prev);
                      }}
                    >
                      <Icon name="atSign" size={14} />
                    </button>
                  )}
                  {(detail.acceptsImages || hasMentionSupport) && (
                    <span className="compose-sep" aria-hidden="true" />
                  )}

                  <ExecutionPanel
                    mode="session"
                    client={client}
                    deviceId={remoteDeviceId}
                    sessionId={id}
                    cwd={detail.session.cwd}
                    agent={detail.session.agent}
                    agentLabel={detail.session.agentLabel}
                    deviceLabel={detail.session.device?.name}
                    runtimes={availableRuntimes}
                    onSelectRuntime={
                      onSwitchRuntime && (!detail.session.device || !offline)
                        ? (runtimeId) =>
                            onSwitchRuntime({
                              ...(detail.session.device && { deviceId: detail.session.device.id }),
                              agent: runtimeId,
                              cwd: detail.session.cwd,
                              text: draft.text,
                              permissionMode:
                                draft.settings?.permissionMode ??
                                detail.replySelection?.permissionMode,
                            })
                        : undefined
                    }
                    providers={canSwitchProvider ? compatibleProviders : []}
                    providerId={pendingFork ? pendingFork.provider.id : currentProviderId}
                    currentProviderId={currentProviderId}
                    forkArmed={!!pendingFork}
                    onManageProviders={onManageProviders}
                    onSelectProvider={
                      canSwitchProvider
                        ? (target) => {
                            if (target.id === currentProviderId) {
                              setPendingFork(null);
                              setForkError('');
                              return;
                            }
                            setForkTarget(target);
                          }
                        : undefined
                    }
                    modelConfigurable={pendingFork ? true : !!detail.canConfigureReply}
                    modelDisabled={occupied}
                    useProviderModels={!!pendingFork && pendingFork.provider.mode === 'proxy'}
                    providerDefaultModel={pendingFork?.provider.defaultModel}
                    modelValue={
                      pendingFork
                        ? pendingFork.model
                          ? { model: pendingFork.model }
                          : undefined
                        : draft.settings?.model || draft.settings?.effort
                          ? { model: draft.settings.model, effort: draft.settings.effort }
                          : undefined
                    }
                    modelCurrent={pendingFork ? undefined : detail.replySelection}
                    lastReplyModel={pendingFork ? undefined : detail.lastReplyModel}
                    onChangeModel={(settings) => {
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
                    }}
                    showPermissions={true}
                    permissionMode={draft.settings?.permissionMode}
                    onChangePermission={(permissionMode) => {
                      const current = loadDraft(id);
                      const { permissionMode: _previous, ...other } = current.settings ?? {};
                      const settings = { ...other, ...(permissionMode && { permissionMode }) };
                      write(id, {
                        ...current,
                        settings: Object.keys(settings).length ? settings : undefined,
                        requestId: undefined,
                        requestSettings: undefined,
                      });
                    }}
                    disabled={busy || locked || stale}
                    testId="composer-exec-trigger"
                  />
                </div>

                <div className="compose-right">
                  <span role="status" className="compose-status">
                    {busy
                      ? ''
                      : offline
                        ? '原设备离线，可先写草稿'
                        : awaitingReceipt
                          ? receiptStatus
                          : stale
                            ? '暂时无法确认会话状态'
                            : occupied
                              ? '会话正在使用中，可先写草稿和设置下一次续聊；恢复后手动发送'
                              : settingsPending
                                ? '设置将在下一轮生效'
                                : ''}
                  </span>
                  {voice.button ?? (
                    <button
                      type="submit"
                      data-testid="send"
                      aria-label={
                        pendingFork
                          ? isEn
                            ? 'Fork & Send'
                            : 'Fork 并发送'
                          : isEn
                            ? 'Send'
                            : '发送'
                      }
                      title={
                        pendingFork
                          ? isEn
                            ? 'Confirm fork into new session and send'
                            : '确认 Fork 新会话并发送'
                          : isEn
                            ? 'Send'
                            : '发送'
                      }
                      className={pendingFork ? 'send-icon is-fork' : 'send-icon'}
                      disabled={sendDisabled}
                    >
                      <Icon name={pendingFork ? 'gitBranch' : 'up'} size={15} />
                    </button>
                  )}
                </div>
              </div>
            </form>
          )}
          {(detail.session.cwd || detail.resumesOnSend) && (
            <div className="compose-context">
              {detail.session.cwd && (
                <span className="compose-context-cwd" title={detail.session.cwd}>
                  <Icon name="folder" size={12} />
                  <span>
                    {detail.session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || detail.session.cwd}
                  </span>
                </span>
              )}
              {detail.resumesOnSend && (
                <span className="compose-context-note">发送时自动恢复原会话</span>
              )}
            </div>
          )}
        </div>
      </div>
      {forkTarget && (
        <ForkProviderDialog
          client={client}
          detail={detail}
          deviceId={remoteDeviceId}
          fromProvider={currentProvider}
          targetProvider={forkTarget}
          initialPrompt={draft.text}
          close={() => setForkTarget(null)}
          onArmComposer={(plan) => {
            setPendingFork(plan);
            setForkError('');
          }}
        />
      )}
    </>
  );
}
