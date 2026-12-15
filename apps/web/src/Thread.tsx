import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  parseMatterCallbackEnvelope,
  parseMatterEnvelope,
  parseMentionEnvelope,
  type Detail,
  type MatterWorkspaceSnapshot,
  type ParsedSessionMention,
  type Session,
} from '@ai-pier/core';
import { ActivityBadge, activityLabel } from './ActivityBadge.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { agentName, appBase, isStandaloneShowcase, navigate } from './environment.ts';
import { useLocale } from './i18n.tsx';
import {
  MessageFlow,
  SubmissionPreview,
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
import {
  nearTranscriptEnd,
  restoreTranscriptPosition,
  visibleAnchor,
} from './transcript-viewport.ts';
import { isDismissibleAttention } from './orchestration.ts';

export function userPrompts(messages: Detail['messages']) {
  return selectExchanges(messages).flatMap(({ prompt }) => {
    if (!prompt.length) return [];
    const raw = prompt
      .filter((m) => !m.presentation)
      .map((m) => m.text)
      .join(' ');
    const callback = parseMatterCallbackEnvelope(raw);
    if (callback.isCallback) {
      return [{ id: prompt[0].id, text: `事项自动回调 (${callback.items.length})` }];
    }
    const m1 = parseMatterEnvelope(raw);
    const mentions = parseMentionEnvelope(m1.text);
    const text = parseMatterEnvelope(mentions.text).text.trim();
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

export function Transcript({
  detail,
  client,
  jump,
  earlier,
  toolBodyLoader,
  submissionView,
  onOpenMention,
}: {
  prompts: Prompts;
  detail: Detail;
  client: PierClient;
  jump?: Jump;
  onJump(id: string): void;
  earlier?: { load(): void; loading: boolean; error?: string };
  toolBodyLoader?: PierToolBodyLoader;
  submissionView: ReturnType<typeof useSubmissionPreviews>;
  onOpenMention?(mention: ParsedSessionMention): void;
}) {
  const { isEn } = useLocale();
  const { messages, session } = detail;
  const { pending: submissions, imagePreviews } = submissionView;
  const [firstId, setFirstId] = useState<string | undefined>(
    () => messages[Math.max(0, messages.length - pageSize)]?.id,
  );
  const start = exchangeStartAt(
    messages,
    messages.findIndex((message) => message.id === firstId),
  );
  const viewport = useRef<HTMLDivElement>(null);
  const reading = useRef<HTMLDivElement>(null);
  const anchor = useRef<ReturnType<typeof visibleAnchor>>(undefined);
  const follow = useRef(true);
  const [showLatest, setShowLatest] = useState(false);

  const maintainPosition = useCallback(() => {
    if (viewport.current)
      restoreTranscriptPosition(viewport.current, follow.current, anchor.current);
  }, []);
  useLayoutEffect(maintainPosition, [messages, start, submissions.length, maintainPosition]);
  useLayoutEffect(() => {
    if (!reading.current || !viewport.current) return;
    const observer = new ResizeObserver(maintainPosition);
    observer.observe(reading.current);
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [maintainPosition]);

  const handledJump = useRef<Jump>(undefined);
  useLayoutEffect(() => {
    if (!jump || jump === handledJump.current) return;
    const index = messages.findIndex((m) => m.id === jump.messageId);
    if (index < 0) return;
    follow.current = false;
    anchor.current = undefined;
    if (index < start) {
      setFirstId(messages[exchangeStartAt(messages, index)].id);
      return;
    }
    const target = viewport.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(jump.messageId)}"]`,
    );
    if (target) {
      handledJump.current = jump;
      target.scrollIntoView({ block: 'start' });
      anchor.current = visibleAnchor(viewport.current!);
    }
  }, [jump, start]);

  return (
    <div className="transcript-shell">
      <div
        ref={viewport}
        className="transcript"
        data-testid="transcript"
        aria-label={isEn ? 'Conversation transcript' : '对话记录'}
        onScroll={(event) => {
          const el = event.currentTarget;
          follow.current = nearTranscriptEnd(el);
          anchor.current = follow.current ? undefined : visibleAnchor(el);
          setShowLatest(!follow.current);
        }}
      >
        <div ref={reading} className="reading">
          {start > 0 && (
            <button
              type="button"
              className="more"
              onClick={() => {
                if (viewport.current) anchor.current = visibleAnchor(viewport.current);
                follow.current = false;
                setFirstId(messages[Math.max(0, start - pageSize)].id);
              }}
            >
              查看更早的 {Math.min(pageSize, start)} 条
            </button>
          )}
          {start === 0 && earlier && (
            <div>
              <button
                type="button"
                className="more"
                disabled={earlier.loading}
                onClick={() => {
                  if (viewport.current) anchor.current = visibleAnchor(viewport.current);
                  follow.current = false;
                  setFirstId(undefined);
                  earlier.load();
                }}
              >
                {earlier.loading ? '正在读取更早的消息…' : '查看更早的消息'}
              </button>
              {earlier.error && (
                <p className="problem" role="alert">
                  {earlier.error}
                </p>
              )}
            </div>
          )}
          {!messages.length && <p className="empty">这段会话还没有可展示的消息。</p>}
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
          />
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
            follow.current = true;
            anchor.current = undefined;
            setShowLatest(false);
            maintainPosition();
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
  onOpenMesh,
  onShare,
  mattersWorkspace,
  onOpenMatter,
  onAssignMatter,
  onCreateMatter,
}: {
  prompts: Prompts;
  session?: Session;
  detail?: Detail;
  providerLabels?: ReadonlyMap<string, string>;
  attentionDismissed?: boolean;
  onDismissAttention?(session: Session): void;
  onJump(id: string): void;
  showDevice?: boolean;
  onOpenMesh?(sessionId: string): void;
  onShare?(session: Session): void;
  mattersWorkspace?: MatterWorkspaceSnapshot;
  onOpenMatter?(matterId: string): void;
  onAssignMatter?(sessionId: string, matterId: string | null): void;
  onCreateMatter?(): void;
}) {
  const { locale, isEn } = useLocale();
  const directory = useRef<HTMLDetailsElement>(null);
  const matterMenu = useRef<HTMLDetailsElement>(null);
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
  const activeMatters = (mattersWorkspace?.matters ?? []).filter((m) => m.status === 'active');
  const sessionBinding = session
    ? mattersWorkspace?.bindings.find((b) => b.sessionId === session.id)
    : undefined;
  const sessionMatter = sessionBinding
    ? activeMatters.find((m) => m.id === sessionBinding.matterId)
    : undefined;

  return (
    <header className="thread-head" ref={header}>
      <button
        className="back icon-button"
        type="button"
        aria-label="‹ 会话列表"
        title="会话列表"
        onClick={() => navigate('')}
      >
        <Icon name="chevronLeft" />
      </button>
      {session && (
        <>
          <div className="thread-head-identity">
            <AgentLogo agent={session.agent} label={session.agentLabel} size="sm" />
            <div className="thread-head-copy">
              <h2 data-testid="thread-title" title={session.title}>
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
                {sessionMatter && (
                  <button
                    type="button"
                    className="matter-thread-pill"
                    data-testid="thread-matter-badge"
                    title={
                      isEn
                        ? `Open matter ${sessionMatter.title}`
                        : `打开事项「${sessionMatter.title}」`
                    }
                    onClick={() => onOpenMatter?.(sessionMatter.id)}
                  >
                    <Icon name="folder" size={11} />
                    <span>{sessionMatter.title}</span>
                    {sessionBinding?.role === 'coordinator' && <em>{isEn ? 'Lead' : '主控'}</em>}
                  </button>
                )}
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
            {mattersWorkspace && onAssignMatter && (
              <details className="head-menu" ref={matterMenu}>
                <summary
                  className="icon-button"
                  aria-label={isEn ? 'Assign to matter' : '归入事项'}
                  title={isEn ? 'Assign to matter' : '归入事项 / 事项管理'}
                  data-testid="thread-matter-menu"
                >
                  <Icon name="folder" size={15} />
                </summary>
                <nav aria-label={isEn ? 'Matter actions' : '事项归属'}>
                  {sessionMatter && onOpenMatter && (
                    <button
                      type="button"
                      onClick={() => {
                        matterMenu.current!.open = false;
                        onOpenMatter(sessionMatter.id);
                      }}
                    >
                      <small>工作台</small>
                      <span>打开「{sessionMatter.title}」</span>
                    </button>
                  )}
                  {activeMatters.map((m) => (
                    <button
                      type="button"
                      key={m.id}
                      disabled={sessionMatter?.id === m.id}
                      onClick={() => {
                        matterMenu.current!.open = false;
                        onAssignMatter(session.id, m.id);
                      }}
                    >
                      <small>{sessionMatter?.id === m.id ? '当前' : '归入'}</small>
                      <span>{m.title}</span>
                    </button>
                  ))}
                  {sessionMatter && (
                    <button
                      type="button"
                      onClick={() => {
                        matterMenu.current!.open = false;
                        onAssignMatter(session.id, null);
                      }}
                    >
                      <small>移出</small>
                      <span>恢复为普通独立会话</span>
                    </button>
                  )}
                  {onCreateMatter && (
                    <button
                      type="button"
                      onClick={() => {
                        matterMenu.current!.open = false;
                        onCreateMatter();
                      }}
                    >
                      <small>+</small>
                      <span>新建事项分组…</span>
                    </button>
                  )}
                </nav>
              </details>
            )}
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
            {onOpenMesh && (
              <button
                type="button"
                className="icon-button thread-action-mesh"
                onClick={() => onOpenMesh(session.id)}
                aria-label={isEn ? 'Inspect in Mesh' : '在协作网中查看'}
                title={
                  isEn
                    ? 'Inspect in Mesh view and collaborate with peer sessions'
                    : '在协作网中查看并互查其他会话'
                }
              >
                <Icon name="network" size={15} />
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
