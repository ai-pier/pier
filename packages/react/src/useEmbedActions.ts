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
import {
  addMentionItem,
  compactReplySettings,
  insertMentionIntoText,
  rankMentionCandidates,
  readComposerImages,
  resolveTurnDelivery,
  toReplyImages,
  type ActiveMentionRange,
  type ComposerImageItem,
} from './composer/headless.ts';
import { makeUuid } from './primitives/shared.ts';
import type { PierSessionEmbedProps } from './SessionEmbed.tsx';
import type { useEmbedSession } from './useEmbedSession.ts';
export function useEmbedActions(
  {
    sessionId,
    mode = 'auto',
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [mentions, setMentions] = useState<SessionMention[]>([]);
  const [mentionRange, setMentionRange] = useState<ActiveMentionRange | null>(null);
  const [mentionManualOpen, setMentionManualOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);

  const [images, setImages] = useState<ComposerImageItem[]>([]);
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
    setImages([]);
    setDraggingFiles(false);
    setControlsOpen(false);
    setReplySettings({});
    setReplyCatalog(undefined);
    setPermissionModes([]);
    setDeliveryMode('steer');
  }, [sessionId]);

  const detailAgent = detail?.session.agent;
  const detailDeviceId = detail?.session.device?.id;
  const detailCanConfigure = detail?.canConfigureReply;

  useEffect(() => {
    if (!enableReplyControls || !detailAgent) return;
    const controller = new AbortController();
    setControlsLoading(true);
    const modelsPromise =
      detailCanConfigure === true && client.replyModels
        ? client.replyModels(sessionId, { signal: controller.signal }).catch(() => undefined)
        : Promise.resolve(undefined);
    const permsPromise = client.sessionPermissionModes
      ? client.sessionPermissionModes(sessionId, { signal: controller.signal }).catch(() =>
          client.permissionModes
            ? client
                .permissionModes(detailAgent, {
                  deviceId: detailDeviceId,
                  signal: controller.signal,
                })
                .catch(() => [])
            : [],
        )
      : client.permissionModes
        ? client
            .permissionModes(detailAgent, {
              deviceId: detailDeviceId,
              signal: controller.signal,
            })
            .catch(() => [])
        : Promise.resolve([]);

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
  }, [enableReplyControls, client, sessionId, detailAgent, detailDeviceId, detailCanConfigure]);

  const canReply = mode !== 'read-only' && detail?.access.mode === 'reply';
  const isRunning = detail?.session.activity.state === 'running';
  const canSteer = Boolean(
    enableDeliveryControls && mode !== 'read-only' && detail?.steerableTurnId,
  );
  const canQueue = Boolean(
    enableDeliveryControls && mode !== 'read-only' && detail?.queueableTurnId,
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
    enableMentions || enableImages || enableReplyControls || Boolean(activeDelivery);

  const selectedMentionIds = useMemo(() => new Set(mentions.map((m) => m.sessionId)), [mentions]);
  const mentionPopoverOpen = enableMentions && (!!mentionRange || mentionManualOpen);
  const mentionQuery = mentionRange?.query ?? '';
  const mentionCandidates = useMemo(
    () =>
      mentionPopoverOpen
        ? rankMentionCandidates(workspaceSessions, {
            query: mentionQuery,
            excludeSessionId: sessionId,
            currentTitle: detail?.session.title,
            currentCwd: detail?.session.cwd,
            currentDeviceId: detail?.session.device?.id,
            selectedIds: selectedMentionIds,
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
    ],
  );

  const pickMention = useCallback(
    (target: Session) => {
      const caret = textareaRef.current?.selectionStart ?? draft.length;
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
      if (!canAttachImages || !files.length || sending) return;
      setError('');
      try {
        const added = await readComposerImages(images, files, locale);
        setImages((prev) => [...prev, ...added]);
      } catch (cause) {
        const err =
          cause instanceof Error
            ? cause
            : new Error(isEn ? 'Failed to attach image' : '添加图片失败');
        setError(err.message);
        onError?.(err);
      }
    },
    [canAttachImages, sending, images, locale, isEn, onError],
  );

  const canSendPayload = Boolean(
    draft.trim() || (enableImages && images.length > 0) || (enableMentions && mentions.length > 0),
  );

  const handleSend = async () => {
    const text = draft.trim();
    if (!canSendPayload || sending || !canCompose) return;
    setSending(true);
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
      } else if (enableReplyControls) {
        const compact = compactReplySettings(replySettings);
        if (compact) sendOptions.settings = compact;
      }
      const hasOptions = Object.keys(sendOptions).length > 0;
      const receipt = hasOptions
        ? await client.send(sessionId, text, makeUuid(), sendOptions)
        : await client.send(sessionId, text, makeUuid());
      setDraft('');
      setImages([]);
      setMentions([]);
      onSent?.(receipt);
      void loadDetail(true);
    } catch (cause) {
      if (await handleAuthError(cause)) return;
      const err =
        cause instanceof Error ? cause : new Error(isEn ? 'Failed to send reply' : '发送消息失败');
      setError(err.message);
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
        : '排队发送'
      : activeDelivery?.mode === 'steer'
        ? isEn
          ? 'Steer'
          : '插话发送'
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
    mentionCandidates,
    pickMention,
    attachFiles,
    canSendPayload,
    handleSend,
    handleInterrupt,
    handleDecision,
    composerPlaceholder,
    sendButtonLabel,
  };
}
