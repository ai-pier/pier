import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  Detail,
  ParsedSessionMention,
  ProviderProfile,
  Receipt,
  Session,
  SessionList,
} from '@ai-pier/core';
import type { MentionRanks, PierComposerEditor } from '@ai-pier/core/plugin';
import { PierClient, type PierWebPluginRuntime, type SharedEventStream } from '@ai-pier/sdk';
import { MessageFlow, type MessageRenderers } from './MessageFlow.tsx';
import type { FileLinkRef } from './flow/file-link.ts';
import { RunningBar } from './RunningBar.tsx';
import { transientNoticePresentation } from './flow/transient-notice-presentation.ts';
import { PlanDock } from './PlanDock.tsx';
import { PierQuestionCard } from './primitives/QuestionCard.tsx';
import { type PierLocale, type PierTheme } from './primitives/shared.ts';
import { useEmbedSession } from './useEmbedSession.ts';
import { useEmbedActions } from './useEmbedActions.ts';
import { EmbedComposer } from './EmbedComposer.tsx';
import { EmbedQueuePreview } from './EmbedQueuePreview.tsx';
import { formatApprovalTitle } from '@ai-pier/core';
import type { ReadOnlyRecoveryRuntimeRequest } from './ReadOnlyRecoveryActions.tsx';

export type PierSessionEmbedClient = Pick<
  PierClient,
  | 'read'
  | 'readLive'
  | 'readToolBody'
  | 'approvals'
  | 'decide'
  | 'interrupt'
  | 'send'
  | 'subscribe'
  | 'image'
  | 'html'
> &
  Partial<
    Pick<
      PierClient,
      | 'readHistory'
      | 'list'
      | 'replyModels'
      | 'sessionPermissionModes'
      | 'permissionModes'
      | 'answerQuestion'
      | 'fork'
      | 'create'
      | 'runtimes'
      | 'providers'
      | 'cancelQueuedMessage'
      | 'sendQueuedMessageNow'
    >
  > & {
    /** Optional structural alias for `list()` used by custom client wrappers. */
    sessions?: (options?: { signal?: AbortSignal }) => Promise<SessionList | Session[]>;
  };

/** Host override for the provider/Fork recovery path. */
export interface PierEmbedForkSessionRequest {
  sessionId: string;
  provider: ProviderProfile;
  detail: Detail;
}

/** Host override for the runtime-switch recovery path. */
export interface PierEmbedSwitchRuntimeRequest extends ReadOnlyRecoveryRuntimeRequest {
  sessionId: string;
}

export interface PierSessionEmbedProps {
  /** Pre-configured PierClient (or compatible structural client; takes precedence over `hubOrigin` / `token`). */
  client?: PierSessionEmbedClient;
  /** Optional Pier Web Plugin runtime (auto-inherited when rendered inside `<PierPluginHost>`). */
  host?: PierWebPluginRuntime;
  /** Optional explicit plugin mention ranks (overrides `host.ranks()` when supplied). */
  mentionRanks?: MentionRanks;
  /** Optional shared SSE stream from `createSharedEventStream(client)` to avoid extra connections. */
  eventStream?: SharedEventStream;
  /** Hub base URL (e.g. `https://hub.example.com`). */
  hubOrigin?: string;
  /** Capability grant token, share token, or user Bearer token (omit when using SSO cookies). */
  token?: string;
  /** Optional custom fetch implementation (e.g. passing `{ credentials: 'include' }`). */
  fetch?: typeof fetch;
  /** Target session ID to display and subscribe to. */
  sessionId: string;
  /** Interaction mode: `'auto'` follows server `detail.access.mode`; `'read-only'` hides reply controls. */
  mode?: 'auto' | 'read-only' | 'reply';
  /** Number of recent turns to request initially (default 10). */
  recentTurns?: number;
  /** Deployed HTML preview runtime assets URL for `<HtmlPreview />`. */
  htmlRuntimeAssets?: string;
  /** Optional custom MessageFlow renderers. */
  renderers?: MessageRenderers;
  /** Render compact header with title, status pill, and refresh action (default true). */
  showHeader?: boolean;
  /** Use the host's session editor and keyboard shortcuts in place of the textarea. */
  composerEditor?: PierComposerEditor;
  /** Progressive enhancement: enable `@` workspace session mention autocomplete (default false). */
  enableMentions?: boolean;
  /** Progressive enhancement: enable file picker / paste / drag-and-drop image attachments (default false). */
  enableImages?: boolean;
  /** Progressive enhancement: enable model / reasoning effort / guarded permission controls (default false). */
  enableReplyControls?: boolean;
  /** Progressive enhancement: enable in-flight turn delivery controls (`steer` / `queue`) and queued preview bar (default false). */
  enableDeliveryControls?: boolean;
  /** Progressive enhancement: render interactive native question cards for `detail.pendingQuestions` (default false). */
  enableQuestions?: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Optional explicit theme override (`'light'` or `'dark'`); omits to inherit host theme. */
  theme?: PierTheme;
  /** Called on HTTP 401/403 so the host can issue a fresh token; returning a new token retries automatically. */
  onTokenExpired?: () => void | Promise<string | undefined>;
  /** Fired after a reply is acknowledged by the origin device. */
  onSent?: (receipt: Receipt) => void;
  /** Preview the sender when the user clicks a peer message badge. */
  onPreviewSession?: (sessionId: string) => void;
  /** Invoked when the user clicks an inline or trailing @session mention chip. */
  onOpenMention?: (mention: ParsedSessionMention) => void;
  /** Invoked when the user clicks a `file://` inline artifact chip. */
  onOpenFile?: (ref: FileLinkRef) => void;
  /**
   * Host override for the read-only "Switch channel (Fork)" recovery action.
   * When omitted the embed opens its built-in Fork dialog and navigates to the
   * receipt session using `client.fork`.
   */
  onForkSession?: (request: PierEmbedForkSessionRequest) => void | Promise<void>;
  /**
   * Host override for the read-only "Switch Runtime" recovery action. When
   * omitted the embed creates a session on the selected runtime via
   * `client.create` and navigates to it.
   */
  onSwitchRuntime?: (request: PierEmbedSwitchRuntimeRequest) => void | Promise<void>;
  /** Fired whenever built-in recovery navigates the embed to another session. */
  onSessionChange?: (sessionId: string, reason: 'fork' | 'runtime') => void;
  /**
   * Fired whenever the loaded detail changes (including null on session reset).
   * The callback is invoked through a ref, so an inline closure identity change
   * never refetches the session.
   */
  onDetailChange?: (detail: Detail | null) => void;
  /** Fired on read/send/SSE errors. */
  onError?: (error: Error) => void;
  className?: string;
}

function activityLabel(state: string | undefined, locale: PierLocale): string {
  const isEn = locale === 'en';
  switch (state) {
    case 'running':
      return isEn ? 'Running' : '运行中';
    case 'waiting-approval':
      return isEn ? 'Approval needed' : '待审批';
    case 'waiting-input':
      return isEn ? 'Waiting input' : '待输入';
    case 'failed':
      return isEn ? 'Failed' : '执行失败';
    case 'interrupted':
      return isEn ? 'Interrupted' : '已中断';
    case 'idle':
      return isEn ? 'Idle' : '空闲';
    default:
      return isEn ? 'Connected' : '已连接';
  }
}

export function PierSessionEmbed(options: PierSessionEmbedProps) {
  const {
    sessionId,
    mode = 'auto',
    htmlRuntimeAssets,
    renderers,
    showHeader = true,
    enableQuestions = false,
    locale = 'zh',
    theme,
    onOpenMention,
    onOpenFile,
    className,
    onPreviewSession,
    onSessionChange,
  } = options;
  // Built-in recovery (fork / runtime create) navigates inside the same embed.
  // The override resets whenever the host-controlled `sessionId` prop changes.
  const [internalSessionId, setInternalSessionId] = useState<string | undefined>(undefined);
  useEffect(() => {
    setInternalSessionId(undefined);
  }, [sessionId]);
  const activeSessionId = internalSessionId ?? sessionId;
  const effectiveOptions = useMemo(
    () => ({ ...options, sessionId: activeSessionId }),
    [options, activeSessionId],
  );
  const handleSessionNavigate = useCallback(
    (nextSessionId: string, reason: 'fork' | 'runtime') => {
      if (!nextSessionId) return;
      setInternalSessionId(nextSessionId);
      onSessionChange?.(nextSessionId, reason);
    },
    [onSessionChange],
  );
  const session = useEmbedSession(effectiveOptions);
  const actions = useEmbedActions(effectiveOptions, session);
  const {
    isEn,
    client,
    detail,
    loadingEarlier,
    historyError,
    scrollable,
    setScrollable,
    approvals,
    loading,
    error,
    bodyRef,
    readingRef,
    scrollGuardRef,
    loadDetail,
    loadEarlier,
    projectedMessages,
    projectedTurns,
    hasEarlier,
    questionClient,
    handleQuestionAnswered,
    handleQuestionError,
  } = session;
  const {
    interrupting,
    decidingKey,
    isRunning,
    queuedMessages,
    pendingQuestions,
    canCompose,
    handleInterrupt,
    handleDecision,
  } = actions;
  const embedTransientNotice = transientNoticePresentation(detail?.session.activity, locale);
  return (
    <div
      data-pier-ui=""
      data-pier-embed="session"
      data-pier-theme={theme}
      className={className ? `dlg-embed ${className}` : 'dlg-embed'}
    >
      {showHeader && (
        <header className="dlg-embed-head">
          <div className="dlg-embed-title-wrap">
            <strong className="dlg-embed-title">{detail?.session.title || activeSessionId}</strong>
            <span
              className={`dlg-embed-status is-${detail?.session.activity.state ?? 'unknown'}${
                embedTransientNotice ? ` is-transient-${embedTransientNotice.tone}` : ''
              }`}
              data-transient-notice={embedTransientNotice?.kind}
              title={embedTransientNotice?.tooltip}
            >
              {embedTransientNotice
                ? embedTransientNotice.badgeLabel
                : activityLabel(detail?.session.activity.state, locale)}
            </span>
            {!canCompose && pendingQuestions.length === 0 && detail && (
              <span className="dlg-embed-pill">{isEn ? 'Read-only' : '只读'}</span>
            )}
          </div>
          <div className="dlg-embed-actions">
            {(canCompose || pendingQuestions.length > 0) && detail?.interruptibleTurnId && (
              <button
                type="button"
                className="dlg-embed-btn is-danger"
                disabled={interrupting}
                onClick={() => void handleInterrupt()}
              >
                {interrupting ? (isEn ? 'Stopping…' : '中断中…') : isEn ? 'Stop' : '停止生成'}
              </button>
            )}
            <button
              type="button"
              className="dlg-embed-btn"
              disabled={loading}
              onClick={() => void loadDetail(false)}
            >
              {loading ? (isEn ? 'Loading…' : '加载中…') : isEn ? 'Refresh' : '刷新'}
            </button>
          </div>
        </header>
      )}

      {error && (
        <div className="dlg-embed-error" role="alert">
          {error}
        </div>
      )}

      {/* Fills the leftover height of a definite-height host so the body is not
          capped there; in auto-height hosts it stays content-sized (see embed.css). */}
      <div className="dlg-embed-main">
        <div
          ref={bodyRef}
          className="dlg-embed-body"
          data-testid="pier-embed-body"
          onScroll={(event) => {
            const el = event.currentTarget;
            const result = scrollGuardRef.current!.handleScroll(el, {
              hasEarlier,
              loading: loadingEarlier,
              hasError: Boolean(historyError),
              hasMessages: projectedMessages.length > 0,
            });
            setScrollable((prev) => (prev === result.scrollable ? prev : result.scrollable));
            if (result.shouldLoad) void loadEarlier(false);
          }}
          onWheel={(event) => {
            const el = event.currentTarget;
            if (
              scrollGuardRef.current!.handleWheel(el, event.deltaY, {
                hasEarlier,
                loading: loadingEarlier,
                hasError: Boolean(historyError),
                hasMessages: projectedMessages.length > 0,
              })
            ) {
              void loadEarlier(false);
            }
          }}
        >
          {loading && !detail ? (
            <div className="dlg-embed-loading">
              {isEn ? 'Loading session transcript…' : '正在加载会话内容…'}
            </div>
          ) : detail ? (
            <div ref={readingRef} className="dlg-embed-reading">
              {hasEarlier && (
                <div
                  className="dlg-embed-history"
                  data-testid="pier-embed-history"
                  data-state={
                    loadingEarlier
                      ? 'loading'
                      : historyError
                        ? 'error'
                        : scrollable
                          ? 'auto'
                          : 'manual'
                  }
                >
                  {loadingEarlier ? (
                    <div className="dlg-embed-history-status" role="status" aria-live="polite">
                      <span className="dlg-embed-history-spinner" aria-hidden="true" />
                      <span>{isEn ? 'Loading earlier messages…' : '正在读取更早的消息…'}</span>
                    </div>
                  ) : historyError ? (
                    <div className="dlg-embed-history-error" role="alert">
                      <span className="dlg-embed-history-error-text">{historyError}</span>
                      <button
                        type="button"
                        className="dlg-embed-history-retry"
                        data-testid="pier-embed-history-retry"
                        onClick={() => void loadEarlier(true)}
                      >
                        {isEn ? 'Retry' : '重试'}
                      </button>
                    </div>
                  ) : !scrollable ? (
                    <button
                      type="button"
                      className="dlg-embed-history-btn is-fallback"
                      data-testid="pier-embed-history-trigger"
                      onClick={() => void loadEarlier(true)}
                    >
                      {isEn ? 'Load earlier messages' : '查看更早的消息'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="dlg-embed-history-btn is-subtle"
                      data-testid="pier-embed-history-trigger"
                      onClick={() => void loadEarlier(true)}
                    >
                      {isEn ? 'Scroll up for earlier messages' : '向上滚动加载更早消息'}
                    </button>
                  )}
                </div>
              )}
              <MessageFlow
                sessionId={detail.session.id}
                agent={detail.session.agent}
                messages={projectedMessages}
                turns={projectedTurns}
                pendingOutputs={detail.pendingOutputs}
                active={isRunning}
                client={client}
                toolBodyLoader={client}
                htmlRuntimeAssets={htmlRuntimeAssets}
                renderers={renderers}
                onOpenMention={onOpenMention}
                onPreviewSession={onPreviewSession}
                onOpenFile={onOpenFile}
              />
            </div>
          ) : null}
        </div>
      </div>

      {detail && (
        <PlanDock
          sessionId={detail.session.id}
          messages={projectedMessages}
          latestPlan={detail.latestPlan}
          turns={projectedTurns}
          active={Boolean(isRunning)}
          locale={locale}
          onOpenFile={onOpenFile}
        />
      )}

      {detail && (
        <RunningBar activity={detail.session.activity} turns={projectedTurns} locale={locale} />
      )}
      {mode !== 'read-only' && approvals.length > 0 && (
        <div
          className="dlg-embed-approvals"
          role="region"
          aria-label={isEn ? 'Pending approvals' : '待审批操作'}
        >
          {approvals.map((approval) => (
            <div key={approval.key} className="dlg-approval-card">
              <div className="dlg-approval-text">
                <strong>{formatApprovalTitle(approval, isEn ? 'en' : 'zh')}</strong>
                {approval.description && <p>{approval.description}</p>}
              </div>
              <div className="dlg-approval-actions">
                {approval.choices.includes('accept') && (
                  <button
                    type="button"
                    className="dlg-embed-btn is-primary"
                    disabled={decidingKey === approval.key}
                    onClick={() => void handleDecision(approval.key, 'accept')}
                  >
                    {isEn ? 'Allow once' : '允许这一次'}
                  </button>
                )}
                {approval.choices.includes('always') && (
                  <button
                    type="button"
                    className="dlg-embed-btn"
                    disabled={decidingKey === approval.key}
                    onClick={() => void handleDecision(approval.key, 'always')}
                  >
                    {isEn ? 'Allow for session' : '始终允许此会话'}
                  </button>
                )}
                {approval.choices.includes('decline') && (
                  <button
                    type="button"
                    className="dlg-embed-btn"
                    disabled={decidingKey === approval.key}
                    onClick={() => void handleDecision(approval.key, 'decline')}
                  >
                    {isEn ? 'Decline' : '拒绝'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {enableQuestions && mode !== 'read-only' && detail && (
        <PierQuestionCard
          requests={pendingQuestions}
          sessionId={activeSessionId}
          client={questionClient}
          locale={locale}
          embedded
          onAnswered={handleQuestionAnswered}
          onError={handleQuestionError}
        />
      )}

      {queuedMessages.length > 0 && (
        <EmbedQueuePreview
          sessionId={activeSessionId}
          detail={detail}
          queuedMessages={queuedMessages}
          client={client}
          readOnly={mode === 'read-only'}
          isEn={isEn}
          onChanged={() => loadDetail(false)}
        />
      )}

      <EmbedComposer
        options={effectiveOptions}
        session={session}
        actions={actions}
        onNavigateSession={handleSessionNavigate}
      />
    </div>
  );
}
