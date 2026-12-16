import { PluginSlot } from './plugin-host.ts';
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  parseMentionEnvelope,
  type Detail,
  type ParsedSessionMention,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import { ActivityBadge, activityLabel } from './ActivityBadge.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { agentName, appBase, isStandaloneShowcase, navigate } from './environment.ts';
import { useLocale } from './i18n.tsx';
import {
  MessageFlow,
  SubmissionPreview,
  type FileLinkRef,
  type PierToolBodyLoader,
  type MessageRenderers,
} from '@ai-pier/react';
import { exchangeStartAt, selectExchanges } from '@ai-pier/core/timeline';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { DraftPhoto } from './DraftPhoto.tsx';
import { DeviceBadge } from './DeviceBadge.tsx';
import { CollaborationBadge } from './CollaborationBadge.tsx';
import type { useSubmissionPreviews } from './useSessionSend.ts';
import { createTranscriptAutoLoadGuard, nearTranscriptEnd } from './transcript-viewport.ts';
import { isDismissibleAttention } from './orchestration.ts';

export function userPrompts(
  messages: Detail['messages'],
  transform: (text: string) => import('@ai-pier/core/plugin').BubblePresentation = (text) => ({
    text,
  }),
) {
  return selectExchanges(messages).flatMap(({ prompt }) => {
    if (!prompt.length) return [];
    const raw = prompt
      .filter((m) => !m.presentation)
      .map((m) => m.text)
      .join(' ');
    const outer = transform(raw);
    const mentions = parseMentionEnvelope(outer.text);
    const text =
      (mentions.text === outer.text ? mentions.text : transform(mentions.text).text).trim() ||
      outer.pills?.[0]?.label ||
      '';
    return [{ id: prompt[0].id, text: text.slice(0, 120) || '附件' }];
  });
}

const pageSize = 50;
const transcriptRenderers: MessageRenderers = {
  work: ({ exchange, steps, preset }) => (exchange.live && !steps.length ? null : preset),
};

type Prompts = ReturnType<typeof userPrompts>;
interface Jump {
  messageId: string;
}

export interface InitialSubmissionPreview {
  requestId: string;
  text: string;
  at: string;
  mentions?: readonly SessionMention[];
}

export function Transcript({
  detail,
  client,
  jump,
  earlier,
  toolBodyLoader,
  submissionView,
  initialSubmission,
  onOpenMention,
  onOpenFile,
}: {
  prompts: Prompts;
  detail: Detail;
  client: PierClient;
  jump?: Jump;
  onJump(id: string): void;
  earlier?: { load(): void; loading: boolean; error?: string };
  toolBodyLoader?: PierToolBodyLoader;
  submissionView: ReturnType<typeof useSubmissionPreviews>;
  initialSubmission?: InitialSubmissionPreview;
  onOpenMention?(mention: ParsedSessionMention): void;
  onOpenFile?(ref: FileLinkRef): void;
}) {
  const { isEn } = useLocale();
  const { messages, session } = detail;
  const { pending: submissions, imagePreviews } = submissionView;
  const [trackedSessionId, setTrackedSessionId] = useState(session.id);
  const [firstId, setFirstId] = useState<string | undefined>(
    () => messages[Math.max(0, messages.length - pageSize)]?.id,
  );
  const [showLatest, setShowLatest] = useState(false);
  const [scrollable, setScrollable] = useState(false);

  if (trackedSessionId !== session.id) {
    setTrackedSessionId(session.id);
    setFirstId(messages[Math.max(0, messages.length - pageSize)]?.id);
    setShowLatest(false);
    setScrollable(false);
  }

  const start = exchangeStartAt(
    messages,
    messages.findIndex((message) => message.id === firstId),
  );
  const hasEarlier = start > 0 || !!earlier;
  const earlierLoading = start === 0 && Boolean(earlier?.loading);
  const earlierError = start === 0 ? earlier?.error : undefined;

  const viewport = useRef<HTMLDivElement>(null);
  const reading = useRef<HTMLDivElement>(null);
  const guard = useRef<ReturnType<typeof createTranscriptAutoLoadGuard>>(undefined);
  guard.current ??= createTranscriptAutoLoadGuard();
  const prevStart = useRef(start);
  const prevFirstMessageId = useRef<string | undefined>(messages[0]?.id);
  const prevMessageCount = useRef(messages.length);
  const handledJump = useRef<Jump>(undefined);

  useLayoutEffect(() => {
    const controller = guard.current!;
    controller.reset();
    prevStart.current = start;
    prevFirstMessageId.current = messages[0]?.id;
    prevMessageCount.current = messages.length;
    handledJump.current = undefined;
    return () => controller.dispose();
  }, [session.id]);

  const updateViewportIndicators = useCallback((nextScrollable: boolean) => {
    setScrollable((prev) => (prev === nextScrollable ? prev : nextScrollable));
    const el = viewport.current;
    const nextShowLatest = Boolean(
      el && nextScrollable && !guard.current!.isFollowing() && !nearTranscriptEnd(el),
    );
    setShowLatest((prev) => (prev === nextShowLatest ? prev : nextShowLatest));
  }, []);

  useLayoutEffect(() => {
    const firstMessageId = messages[0]?.id;
    const contentPrepended =
      start < prevStart.current ||
      (prevFirstMessageId.current !== undefined &&
        firstMessageId !== undefined &&
        firstMessageId !== prevFirstMessageId.current &&
        messages.length > prevMessageCount.current);
    prevStart.current = start;
    prevFirstMessageId.current = firstMessageId;
    prevMessageCount.current = messages.length;

    const nextScrollable = guard.current!.syncLayout(viewport.current, {
      loading: earlierLoading,
      hasError: Boolean(earlierError),
      hasMessages: messages.length > 0,
      contentPrepended,
    });
    updateViewportIndicators(nextScrollable);
  }, [
    session.id,
    messages,
    start,
    submissions.length,
    hasEarlier,
    earlierLoading,
    earlierError,
    updateViewportIndicators,
  ]);

  const hasMessagesRef = useRef(messages.length > 0);
  hasMessagesRef.current = messages.length > 0;

  useLayoutEffect(() => {
    if (!reading.current || !viewport.current) return;
    const observer = new ResizeObserver(() => {
      const nextScrollable = guard.current!.syncResize(viewport.current, hasMessagesRef.current);
      updateViewportIndicators(nextScrollable);
    });
    observer.observe(reading.current);
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [session.id, updateViewportIndicators]);

  useLayoutEffect(() => {
    if (!jump || jump === handledJump.current) return;
    const index = messages.findIndex((m) => m.id === jump.messageId);
    if (index < 0) return;
    if (index < start) {
      setFirstId(messages[exchangeStartAt(messages, index)].id);
      return;
    }
    const target = viewport.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(jump.messageId)}"]`,
    );
    if (target && viewport.current) {
      handledJump.current = jump;
      target.scrollIntoView({ block: 'start' });
      guard.current!.markProgrammaticJump(viewport.current);
      setShowLatest(!guard.current!.isFollowing() && !nearTranscriptEnd(viewport.current));
    }
  }, [jump, start, messages]);

  const triggerEarlier = useCallback(
    (manual: boolean) => {
      if (manual) {
        guard.current!.prepareManualLoad(viewport.current);
      }
      if (start > 0) {
        setFirstId(messages[Math.max(0, start - pageSize)].id);
        return;
      }
      if (earlier && !earlier.loading) {
        setFirstId(undefined);
        earlier.load();
      }
    },
    [earlier, messages, start],
  );

  return (
    <div className="transcript-shell">
      <div
        ref={viewport}
        className="transcript"
        data-testid="transcript"
        aria-label={isEn ? 'Conversation transcript' : '对话记录'}
        onScroll={(event) => {
          const el = event.currentTarget;
          const result = guard.current!.handleScroll(el, {
            hasEarlier,
            loading: earlierLoading,
            hasError: Boolean(earlierError),
            hasMessages: messages.length > 0,
          });
          setScrollable((prev) => (prev === result.scrollable ? prev : result.scrollable));
          const nextShowLatest = result.scrollable && !result.follow;
          setShowLatest((prev) => (prev === nextShowLatest ? prev : nextShowLatest));
          if (result.shouldLoad) triggerEarlier(false);
        }}
        onWheel={(event) => {
          const el = event.currentTarget;
          if (
            guard.current!.handleWheel(el, event.deltaY, {
              hasEarlier,
              loading: earlierLoading,
              hasError: Boolean(earlierError),
              hasMessages: messages.length > 0,
            })
          ) {
            triggerEarlier(false);
          }
        }}
      >
        <div ref={reading} className="reading">
          {hasEarlier && (
            <div
              className="transcript-history"
              data-testid="transcript-history"
              data-state={
                earlierLoading ? 'loading' : earlierError ? 'error' : scrollable ? 'auto' : 'manual'
              }
            >
              {earlierLoading ? (
                <div className="transcript-history-status" role="status" aria-live="polite">
                  <span className="transcript-history-spinner" aria-hidden="true" />
                  <span>{isEn ? 'Loading earlier messages…' : '正在读取更早的消息…'}</span>
                </div>
              ) : earlierError ? (
                <div className="transcript-history-error" role="alert">
                  <span className="transcript-history-error-text">{earlierError}</span>
                  <button
                    type="button"
                    className="transcript-history-retry"
                    data-testid="transcript-history-retry"
                    onClick={() => triggerEarlier(true)}
                  >
                    {isEn ? 'Retry' : '重试'}
                  </button>
                </div>
              ) : !scrollable ? (
                <button
                  type="button"
                  className="transcript-history-btn is-fallback"
                  data-testid="transcript-history-trigger"
                  onClick={() => triggerEarlier(true)}
                >
                  {start > 0
                    ? isEn
                      ? `Load ${Math.min(pageSize, start)} earlier messages`
                      : `查看更早的 ${Math.min(pageSize, start)} 条`
                    : isEn
                      ? 'Load earlier messages'
                      : '查看更早的消息'}
                </button>
              ) : (
                <button
                  type="button"
                  className="transcript-history-btn is-subtle"
                  data-testid="transcript-history-trigger"
                  onClick={() => triggerEarlier(true)}
                >
                  {isEn ? 'Scroll up for earlier messages' : '向上滚动加载更早消息'}
                </button>
              )}
            </div>
          )}
          {!messages.length && !initialSubmission && (
            <p className="empty">这段会话还没有可展示的消息。</p>
          )}
          <MessageFlow
            sessionId={session.id}
            client={client}
            renderers={transcriptRenderers}
            imagePreviews={imagePreviews}
            toolBodyLoader={toolBodyLoader}
            htmlRuntimeAssets={appBase() + 'assets/pier-html/'}
            turns={detail.turns}
            hideClock={session.activity.state === 'running'}
            messages={messages}
            start={start}
            agent={session.agent}
            active={session.activity?.state === 'running'}
            onOpenMention={onOpenMention}
            onOpenFile={onOpenFile}
          />
          {initialSubmission && !messages.some((m) => m.role === 'user') && (
            <SubmissionPreview
              key={initialSubmission.requestId}
              requestId={initialSubmission.requestId}
              text={initialSubmission.text}
              at={initialSubmission.at}
              accepted
              mentions={initialSubmission.mentions?.map((m) => ({
                sessionId: m.sessionId,
                title: m.title || m.sessionId,
                agent: m.agent,
                deviceName: m.deviceName,
                cwd: m.cwd,
              }))}
              onOpenMention={onOpenMention}
            />
          )}
          {submissions.map(({ outgoing, at, status }) => (
            <SubmissionPreview
              key={outgoing.requestId}
              requestId={outgoing.requestId}
              text={outgoing.text}
              at={new Date(at).toISOString()}
              accepted={status === 'success'}
              mentions={outgoing.mentions?.map((m) => ({
                sessionId: m.sessionId,
                title: m.title || m.sessionId,
                agent: m.agent,
                deviceName: m.deviceName,
                cwd: m.cwd,
              }))}
              onOpenMention={onOpenMention}
              attachments={
                outgoing.images?.length ? (
                  <div className="submission-photos">
                    {outgoing.images.map((photo) => (
                      <DraftPhoto
                        key={photo.key}
                        image={photo}
                        disabled
                        removable={false}
                        remove={() => {}}
                      />
                    ))}
                  </div>
                ) : undefined
              }
            />
          ))}
        </div>
      </div>
      {showLatest && (
        <button
          className="jump-latest"
          type="button"
          onClick={() => {
            guard.current!.jumpToLatest(viewport.current);
            setShowLatest(false);
          }}
        >
          ↓ {isEn ? 'Jump to latest' : '回到最新'}
        </button>
      )}
    </div>
  );
}

export function ThreadHeader({
  session,
  detail,
  providerLabels,
  attentionDismissed = false,
  onDismissAttention,
  onJump,
  prompts,
  showDevice = false,
  onShare,
  sidePaneTriggers,
  onOpenSidebar,
}: {
  prompts: Prompts;
  session?: Session;
  detail?: Detail;
  providerLabels?: ReadonlyMap<string, string>;
  attentionDismissed?: boolean;
  onDismissAttention?(session: Session): void;
  onJump(id: string): void;
  showDevice?: boolean;
  onShare?(session: Session): void;
  sidePaneTriggers?: ReactNode;
  onOpenSidebar?(): void;
}) {
  const { locale, isEn } = useLocale();
  const directory = useRef<HTMLDetailsElement>(null);
  const header = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);

  useLayoutEffect(() => {
    function close(event: Event) {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      for (const item of header.current?.querySelectorAll('details[open]') ?? []) {
        if (event instanceof KeyboardEvent || !item.contains(event.target as Node))
          item.removeAttribute('open');
      }
    }
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, []);

  const hasStatus =
    !!session &&
    !attentionDismissed &&
    session.activity.state !== 'idle' &&
    session.activity.state !== 'unknown';
  const canDismissStatus =
    !!session && !attentionDismissed && isDismissibleAttention(session) && !!onDismissAttention;
  const sessionProviderId = detail?.provider ?? session?.provider;
  const proxyProviderLabel =
    sessionProviderId && sessionProviderId !== 'native'
      ? (providerLabels?.get(sessionProviderId) ?? sessionProviderId)
      : undefined;

  return (
    <header className="thread-head" ref={header}>
      <button
        className="back icon-button"
        type="button"
        aria-label="‹ 会话列表"
        title="会话列表"
        onClick={() => (onOpenSidebar ? onOpenSidebar() : navigate(''))}
      >
        <Icon name="chevronLeft" />
      </button>
      {session && (
        <>
          <div className="thread-head-identity">
            <AgentLogo agent={session.agent} label={session.agentLabel} size="sm" />
            <div className="thread-head-copy">
              <h2
                data-testid="thread-title"
                title={session.title || (isEn ? 'Untitled Session' : '未命名会话')}
              >
                {session.title || (isEn ? 'Untitled Session' : '未命名会话')}
              </h2>
              <span className="thread-head-meta">
                {hasStatus && <ActivityBadge activity={session.activity} compact />}
                {canDismissStatus && (
                  <button
                    type="button"
                    className="thread-dismiss-btn"
                    data-testid="thread-dismiss-attention"
                    title="清理该失败状态，从待介入移除"
                    onClick={() => onDismissAttention(session)}
                  >
                    清理
                  </button>
                )}
                {session.pierMcp && <CollaborationBadge access={session.pierMcp} />}
                {proxyProviderLabel && (
                  <span
                    className="provider-pill"
                    data-testid="thread-provider-badge"
                    title={`模型通道：${proxyProviderLabel}`}
                  >
                    {proxyProviderLabel}
                  </span>
                )}
                {(showDevice || session.device) && <DeviceBadge device={session.device} />}
              </span>
            </div>
          </div>

          <div className="thread-head-actions">
            {sidePaneTriggers}
            <PluginSlot name="session.header.actions" context={{ session, isEn }} />
            {onShare && (
              <button
                type="button"
                className="icon-button"
                onClick={() => onShare(session)}
                aria-label="分享会话"
                title="生成密码保护的单会话分享链接"
              >
                <Icon name="share" size={15} />
              </button>
            )}
            {prompts.length > 0 && (
              <details className="head-menu" ref={directory}>
                <summary
                  className="icon-button"
                  aria-label={isEn ? 'Turn outline' : '对话目录'}
                  title={isEn ? 'Turn outline' : '对话目录'}
                >
                  <Icon name="list" size={15} />
                </summary>
                <nav aria-label={isEn ? 'Turn outline' : '对话目录'}>
                  {prompts.map((m, i) => (
                    <button
                      type="button"
                      key={m.id}
                      onClick={() => {
                        directory.current!.open = false;
                        onJump(m.id);
                      }}
                    >
                      <small>{i + 1}</small>
                      <span>{m.text}</span>
                    </button>
                  ))}
                </nav>
              </details>
            )}
            <details className="head-menu">
              <summary
                className="icon-button"
                aria-label={isEn ? 'Session details' : '会话信息'}
                title={isEn ? 'Session details' : '会话信息'}
              >
                <Icon name="info" size={15} />
              </summary>
              <dl>
                <dt>{isEn ? 'Runtime' : '运行时'}</dt>
                <dd>
                  {agentName(session.agent, session.agentLabel)} ·{' '}
                  {activityLabel(session.activity.state, locale)}
                </dd>
                <dt>{isEn ? 'Provider' : '模型通道'}</dt>
                <dd>{proxyProviderLabel ?? (isEn ? 'Native (default)' : '原生（默认）')}</dd>
                {detail && (
                  <>
                    <dt>{isEn ? 'Access' : '续聊状态'}</dt>
                    <dd>
                      {detail.access.mode === 'reply'
                        ? isEn
                          ? 'Reply enabled'
                          : '可续聊'
                        : detail.access.reason}
                    </dd>
                  </>
                )}
                {!isStandaloneShowcase() && (
                  <>
                    <dt>{isEn ? 'Detail View' : '详情视图'}</dt>
                    <dd>
                      <a href={'/vue/#' + new URLSearchParams({ session: session.id })}>
                        {isEn ? 'Open Vue View' : '用 Vue 版查看'}
                      </a>
                    </dd>
                  </>
                )}
                <dt>{isEn ? 'Directory' : '工作目录'}</dt>
                <dd>{session.cwd || '—'}</dd>
                <dt>{isEn ? 'Session ID' : '会话 ID'}</dt>
                <dd>
                  <code>{session.id}</code>{' '}
                  <button
                    type="button"
                    className="quiet-link-btn"
                    onClick={() => {
                      void navigator.clipboard?.writeText(session.id).then(() => {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      });
                    }}
                  >
                    {copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}
                  </button>
                </dd>
                <dt>{isEn ? 'Native ID' : '原生 ID'}</dt>
                <dd>
                  <code>{session.nativeId}</code>
                </dd>
              </dl>
            </details>
          </div>
        </>
      )}
    </header>
  );
}
