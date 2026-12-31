import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Decision,
  PermissionMode,
  ReplyModels,
  ReplySettings,
  Session,
  SessionMention,
  TurnDelivery,
} from '@ai-pier/core';
import type { PierComposerEditor } from '@ai-pier/core/plugin';
import {
  addMentionItem,
  compactReplySettings,
  effectiveReplySettings,
  insertMentionIntoText,
  isEmbedActiveTurnInput,
  readComposerImages,
  resolveTurnDelivery,
  stripDeliveredReplySettings,
  toReplyImages,
  type ActiveMentionRange,
  type ComposerImageItem,
} from './composer/headless.ts';
import { groupMentionCandidates, visibleMentionGroups } from './composer/mention-groups.ts';
import { usePluginRuntime } from './PierPluginHost.tsx';
import { makeUuid } from './primitives/shared.ts';
import { useWorkspaceAccess } from './primitives/useWorkspaceAccess.ts';
import type { PierSessionEmbedProps } from './SessionEmbed.tsx';
import type { useEmbedSession } from './useEmbedSession.ts';
export function useEmbedActions(
  {
    host,
    mentionRanks: explicitMentionRanks,
    sessionId,
    mode = 'auto',
    composerEditor,
    enableMentions = false,
    enableImages = false,
    enableReplyControls = false,
    enableDeliveryControls = false,
    enableQuestions = false,
    locale = 'zh',
    onSent,
    onError,
  }: PierSessionEmbedProps,
  {
    isEn,
    client,
    detail,
    setError,
    workspaceSessions,
    handleAuthError,
    loadDetail,
  }: ReturnType<typeof useEmbedSession>,
) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [decidingKey, setDecidingKey] = useState('');
  // Progressive composer state (only active when the corresponding flag is true).
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editorRef = useRef<ReturnType<PierComposerEditor['mount']> | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pluginHost = usePluginRuntime(host);
  const [mentions, setMentions] = useState<SessionMention[]>([]);
  const [mentionRange, setMentionRange] = useState<ActiveMentionRange | null>(null);
  const [mentionManualOpen, setMentionManualOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [collapsedMentionGroups, setCollapsedMentionGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const [images, setImages] = useState<ComposerImageItem[]>([]);
  const [composerError, setComposerError] = useState('');
  const [readingImages, setReadingImages] = useState(false);
  const pendingFiles = useRef<File[] | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);

  const [replyCatalog, setReplyCatalog] = useState<ReplyModels | undefined>(undefined);
  const [permissionModes, setPermissionModes] = useState<PermissionMode[]>([]);
  const [controlsLoading, setControlsLoading] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [replySettings, setReplySettings] = useState<ReplySettings>({});
  const [deliveryMode, setDeliveryMode] = useState<TurnDelivery['mode']>('steer');

  useEffect(() => {
    setMentions([]);
    setMentionRange(null);
    setMentionManualOpen(false);
    setMentionIndex(0);
    setControlsOpen(false);
    setReplySettings({});
    setReplyCatalog(undefined);
    setPermissionModes([]);
    setDeliveryMode('steer');
  }, [sessionId]);

  useEffect(() => {
    setImages([]);
    pendingFiles.current = null;
    setReadingImages(false);
    setComposerError('');
    setDraggingFiles(false);
  }, [sessionId, enableImages]);

  const detailAgent = detail?.session.agent;
  const detailDeviceId = detail?.session.device?.id;
  const detailCanConfigure = detail?.canConfigureReply;
  const access = useWorkspaceAccess(client);
  // The session-scoped permission route is authorized by session access; the
  // /sources/:agent/permission-modes fallback is admin-only without a remote
  // deviceId, so gate it exactly like the fork/new-session dialogs.
  const localPermissionProbesAllowed = Boolean(detailDeviceId) || access.localAdminProbesAllowed;

  useEffect(() => {
    if (!enableReplyControls || !detailAgent) return;
    const controller = new AbortController();
    setControlsLoading(true);
    const modelsPromise =
      detailCanConfigure === true && client.replyModels
        ? client.replyModels(sessionId, { signal: controller.signal }).catch(() => undefined)
        : Promise.resolve(undefined);
    const loadDevicePermissionModes = () =>
      localPermissionProbesAllowed && client.permissionModes
        ? client
            .permissionModes(detailAgent, {
              deviceId: detailDeviceId,
              signal: controller.signal,
            })
            .catch(() => [])
        : Promise.resolve([]);
    const permsPromise = client.sessionPermissionModes
      ? client
          .sessionPermissionModes(sessionId, { signal: controller.signal })
          .catch(() => loadDevicePermissionModes())
      : loadDevicePermissionModes();

    void Promise.all([modelsPromise, permsPromise])
      .then(([catalog, perms]) => {
        if (controller.signal.aborted) return;
        setReplyCatalog(catalog);
        setPermissionModes(perms ?? []);
      })
      .finally(() => {
        if (!controller.signal.aborted) setControlsLoading(false);
      });

    return () => controller.abort();
  }, [
    enableReplyControls,
    client,
    sessionId,
    detailAgent,
    detailDeviceId,
    detailCanConfigure,
    localPermissionProbesAllowed,
  ]);

  const canReply = mode !== 'read-only' && detail?.access.mode === 'reply';
  const isRunning = detail?.session.activity.state === 'running';
  const canSteer = Boolean(
    enableDeliveryControls && mode !== 'read-only' && detail?.steerableTurnId,
  );
  const isBusyActivity =
    detail?.session.activity.state === 'running' ||
    detail?.session.activity.state === 'waiting-approval' ||
    detail?.session.activity.state === 'waiting-input';
  const occupied =
    detail?.access.mode === 'read-only' && detail?.access.reasonCode === 'session_in_use';
  const canQueue = Boolean(
    enableDeliveryControls &&
    mode !== 'read-only' &&
    (detail?.queueableTurnId || (detail?.queueable && (isBusyActivity || occupied))),
  );
  const activeDelivery = useMemo(
    () =>
      enableDeliveryControls && mode !== 'read-only' && detail
        ? resolveTurnDelivery(detail, deliveryMode)
        : undefined,
    [enableDeliveryControls, mode, detail, deliveryMode],
  );
  const queuedMessages = enableDeliveryControls ? (detail?.queuedMessages ?? []) : [];
  const pendingQuestions =
    enableQuestions && mode !== 'read-only' ? (detail?.pendingQuestions ?? []) : [];
  const canCompose = canReply || Boolean(activeDelivery);
  const canAttachImages = enableImages && detail?.acceptsImages !== false;
  const hasEnhancedComposer =
    Boolean(composerEditor) ||
    enableMentions ||
    enableImages ||
    enableReplyControls ||
    Boolean(activeDelivery);

  const selectedMentionIds = useMemo(() => new Set(mentions.map((m) => m.sessionId)), [mentions]);
  const mentionPopoverOpen = enableMentions && (!!mentionRange || mentionManualOpen);
  const mentionQuery = mentionRange?.query ?? '';
  const mentionSearching = !!mentionQuery.trim();
  const pluginSnapshot = pluginHost?.getSnapshot();
  const mentionRanks = useMemo(
    () =>
      mentionPopoverOpen
        ? (explicitMentionRanks ?? pluginHost?.ranks({ excludeSessionId: sessionId, isEn }))
        : undefined,
    [mentionPopoverOpen, explicitMentionRanks, pluginHost, pluginSnapshot, sessionId, isEn],
  );
  const mentionSections = useMemo(
    () =>
      mentionPopoverOpen
        ? groupMentionCandidates(workspaceSessions, {
            query: mentionQuery,
            excludeSessionId: sessionId,
            currentTitle: detail?.session.title,
            currentCwd: detail?.session.cwd,
            currentDeviceId: detail?.session.device?.id,
            selectedIds: selectedMentionIds,
            ranks: mentionRanks,
            centerDeviceName: isEn ? 'Local' : '本机',
            standaloneLabel: isEn ? 'Standalone' : '独立会话',
          })
        : [],
    [
      mentionPopoverOpen,
      workspaceSessions,
      mentionQuery,
      sessionId,
      detail?.session.title,
      detail?.session.cwd,
      detail?.session.device?.id,
      selectedMentionIds,
      mentionRanks,
      isEn,
    ],
  );
  const { groups: mentionGroups, candidates: mentionCandidates } = useMemo(
    () => visibleMentionGroups(mentionSections, collapsedMentionGroups, mentionSearching),
    [mentionSections, collapsedMentionGroups, mentionSearching],
  );
  useEffect(() => {
    if (!mentionPopoverOpen) {
      setCollapsedMentionGroups((prev) => (prev.size ? new Set() : prev));
    }
  }, [mentionPopoverOpen]);
  const toggleMentionGroup = useCallback((groupId: string) => {
    setCollapsedMentionGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(groupId)) next.add(groupId);
      return next;
    });
    setMentionIndex(0);
  }, []);

  const pickMention = useCallback(
    (target: Session) => {
      const caret =
        editorRef.current?.getCaret() ?? textareaRef.current?.selectionStart ?? draft.length;
      const { nextText, nextCaret } = insertMentionIntoText(
        draft,
        mentionRange,
        caret,
        target.title || target.id,
        locale,
      );
      setDraft(nextText);
      setMentions((prev) => addMentionItem(prev, target, locale));
      setMentionRange(null);
      setMentionManualOpen(false);
      setMentionIndex(0);
      requestAnimationFrame(() => {
        editorRef.current?.focusAt(nextCaret);
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [draft, mentionRange, locale],
  );

  const attachFiles = useCallback(
    async (files: File[]) => {
      if (!files.length || sending) return;
      if (!canAttachImages) {
        setComposerError(isEn ? 'This session does not accept images' : '当前会话不支持图片输入');
        return;
      }
      if (pendingFiles.current) {
        setComposerError(
          isEn
            ? 'Wait for the current images to load, then add more.'
            : '请等当前图片读取完成后再添加。',
        );
        return;
      }
      pendingFiles.current = files;
      setReadingImages(true);
      setComposerError('');
      try {
        const added = await readComposerImages(images, files, locale);
        if (pendingFiles.current === files) setImages((prev) => [...prev, ...added]);
      } catch (cause) {
        if (pendingFiles.current !== files) return;
        const err =
          cause instanceof Error
            ? cause
            : new Error(isEn ? 'Failed to attach image' : '添加图片失败');
        setComposerError(err.message);
        onError?.(err);
      } finally {
        if (pendingFiles.current === files) {
          pendingFiles.current = null;
          setReadingImages(false);
        }
      }
    },
    [canAttachImages, sending, images, locale, isEn, onError],
  );

  const canSendPayload =
    !readingImages &&
    (!images.length || canAttachImages) &&
    Boolean(draft.trim() || images.length || (enableMentions && mentions.length > 0));

  const effectiveStaged = effectiveReplySettings(replySettings, detail?.replySelection);
  const hasStagedSettings = Boolean(effectiveStaged);
  const isActiveTurn = isEmbedActiveTurnInput({ activeDelivery, isRunning });
  const runningTurnNotice =
    enableReplyControls && detail?.canConfigureReply && isRunning
      ? !hasStagedSettings
        ? isEn
          ? 'Turn running — you can pre-select model, effort, or speed tier for the next turn.'
          : '当前轮次运行中，可提前选择模型、思考深度或速度档位，将暂存并于下一轮生效。'
        : isActiveTurn
          ? canQueue
            ? isEn
              ? 'Turn running — new settings staged for next turn (or switch to Queue to apply on next turn).'
              : '当前轮次运行中，新设置已暂存，将于下一轮生效（或切为排队发送）。'
            : isEn
              ? 'Turn running — new settings staged and will apply on the next turn.'
              : '当前轮次运行中，新设置已暂存，将于下一轮生效。'
          : isEn
            ? 'New settings staged — will apply automatically when this queued turn starts.'
            : '新设置已暂存，排队发送启动新轮次时将自动生效。'
      : undefined;
  const stagedSettingsStatusText =
    enableReplyControls && detail?.canConfigureReply && isRunning && hasStagedSettings
      ? isActiveTurn
        ? canQueue
          ? isEn
            ? 'Settings staged for next turn (or Queue)'
            : '新设置已暂存，将于下一轮生效（或切为排队发送）'
          : isEn
            ? 'Settings staged for next turn'
            : '新设置已暂存，将于下一轮生效'
        : isEn
          ? 'Staged settings will apply on queued turn'
          : '新设置将随排队轮次生效'
      : undefined;

  const handleSend = async () => {
    const text = composerEditor ? draft : draft.trim();
    if (!canSendPayload || pendingFiles.current || sending || !canCompose) return;
    setSending(true);
    setComposerError('');
    setError('');
    setMentionRange(null);
    setMentionManualOpen(false);
    try {
      const sendOptions: {
        images?: ReturnType<typeof toReplyImages>;
        mentions?: SessionMention[];
        settings?: ReplySettings;
        delivery?: TurnDelivery;
      } = {};
      if (enableImages && images.length > 0) {
        sendOptions.images = toReplyImages(images);
      }
      if (enableMentions && mentions.length > 0) {
        sendOptions.mentions = mentions;
      }
      if (activeDelivery) {
        sendOptions.delivery = activeDelivery;
      }
      if (enableReplyControls && !isActiveTurn) {
        const allowModelSettings = activeDelivery
          ? detail?.canConfigureReply === true
          : detail?.canConfigureReply !== false;
        const candidate: ReplySettings | undefined = allowModelSettings
          ? effectiveStaged
          : effectiveStaged?.permissionMode
            ? { permissionMode: effectiveStaged.permissionMode }
            : undefined;
        const compact = compactReplySettings(candidate);
        if (compact) sendOptions.settings = compact;
      }
      const hasOptions = Object.keys(sendOptions).length > 0;
      const receipt = hasOptions
        ? await client.send(sessionId, text, makeUuid(), sendOptions)
        : await client.send(sessionId, text, makeUuid());
      setDraft('');
      setImages([]);
      setMentions([]);
      if (sendOptions.settings) {
        setReplySettings((prev) => stripDeliveredReplySettings(prev, sendOptions.settings) ?? {});
      }
      onSent?.(receipt);
      void loadDetail(true);
    } catch (cause) {
      if (await handleAuthError(cause)) return;
      const err =
        cause instanceof Error ? cause : new Error(isEn ? 'Failed to send reply' : '发送消息失败');
      setComposerError(err.message);
      onError?.(err);
    } finally {
      setSending(false);
    }
  };

  const handleInterrupt = async () => {
    if (!detail?.interruptibleTurnId || interrupting) return;
    setInterrupting(true);
    setError('');
    try {
      await client.interrupt(sessionId, detail.interruptibleTurnId, makeUuid());
      void loadDetail(true);
    } catch (cause) {
      const err =
        cause instanceof Error ? cause : new Error(isEn ? 'Failed to stop turn' : '中断执行失败');
      setError(err.message);
      onError?.(err);
    } finally {
      setInterrupting(false);
    }
  };

  const handleDecision = async (key: string, decision: Decision) => {
    if (decidingKey) return;
    setDecidingKey(key);
    setError('');
    try {
      await client.decide(sessionId, key, decision, makeUuid());
      void loadDetail(true);
    } catch (cause) {
      const err =
        cause instanceof Error
          ? cause
          : new Error(isEn ? 'Failed to submit approval decision' : '提交审批决定失败');
      setError(err.message);
      onError?.(err);
    } finally {
      setDecidingKey('');
    }
  };

  const composerPlaceholder = activeDelivery
    ? activeDelivery.mode === 'queue'
      ? isEn
        ? 'Queue a message for the next turn (Cmd/Ctrl + Enter)…'
        : '排入队列，当前轮次结束后发送（Cmd/Ctrl + Enter）…'
      : isEn
        ? 'Steer the active turn with extra guidance (Cmd/Ctrl + Enter)…'
        : '给当前轮次补充引导（Cmd/Ctrl + Enter）…'
    : enableMentions
      ? isEn
        ? 'Write a reply… Type @ to mention a session (Cmd/Ctrl + Enter to send)'
        : '输入追问内容，输入 @ 可引用会话（Cmd/Ctrl + Enter 发送）…'
      : composerEditor
        ? isEn
          ? 'What shall we work on?'
          : '今天我们来做些什么？'
        : isEn
          ? 'Write a reply (Cmd/Ctrl + Enter to send)…'
          : '输入追问内容（Cmd/Ctrl + Enter 发送）…';

  const sendButtonLabel = sending
    ? isEn
      ? 'Sending…'
      : '发送中…'
    : activeDelivery?.mode === 'queue'
      ? isEn
        ? 'Queue'
        : '加入排队'
      : activeDelivery?.mode === 'steer'
        ? isEn
          ? 'Insert'
          : '直接插入'
        : isEn
          ? 'Send'
          : '发送';

  return {
    draft,
    setDraft,
    sending,
    interrupting,
    decidingKey,
    textareaRef,
    editorRef,
    readingImages,
    composerError,
    setComposerError,
    fileInputRef,
    mentions,
    setMentions,
    setMentionRange,
    setMentionManualOpen,
    mentionIndex,
    setMentionIndex,
    images,
    setImages,
    draggingFiles,
    setDraggingFiles,
    replyCatalog,
    permissionModes,
    controlsLoading,
    controlsOpen,
    setControlsOpen,
    replySettings,
    setReplySettings,
    setDeliveryMode,
    canReply,
    isRunning,
    canSteer,
    canQueue,
    activeDelivery,
    queuedMessages,
    pendingQuestions,
    canCompose,
    canAttachImages,
    hasEnhancedComposer,
    selectedMentionIds,
    mentionPopoverOpen,
    mentionQuery,
    mentionSearching,
    mentionRanks,
    mentionGroups,
    mentionCandidates,
    toggleMentionGroup,
    pickMention,
    attachFiles,
    canSendPayload,
    handleSend,
    handleInterrupt,
    handleDecision,
    runningTurnNotice,
    stagedSettingsStatusText,
    composerPlaceholder,
    sendButtonLabel,
  };
}
