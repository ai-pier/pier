import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import {
  formatCoordinatorScopeLabel,
  formatShortTime,
  pick,
  resolveQuickCreateTarget,
  type BriefingAvailableGroup,
  type BriefingCoordinatorSummary,
  type BriefingDeviceInfo,
} from './types.ts';

export interface CoordinatorBarProps {
  coordinator: BriefingCoordinatorSummary;
  availableGroups: readonly BriefingAvailableGroup[];
  runtimes: readonly RuntimeSource[];
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  principalRole?: 'admin' | 'user';
  isEn: boolean;
  digesting: boolean;
  sendingChat: boolean;
  chatFeedback: string | null;
  onTriggerDigest(): void;
  onToggleEnabled(next: boolean): void;
  onToggleDeterministicOnly(next: boolean): void;
  onOpenMemory(): void;
  onOpenSettings(): void;
  onCreateSession(input: {
    coordinatorId: string;
    agent: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<void>;
  onDeleteCoordinator(): Promise<void>;
  onSendChat(text: string): Promise<boolean>;
  onSelectSession(sessionId: string): void;
}

const STARTER_PROMPTS = [
  {
    zh: '汇总当前积压事项并给出拍板建议',
    en: 'Summarize pending items and suggest decisions',
  },
  {
    zh: '汇报各事项最新进展与卡点',
    en: 'Brief me on latest progress and blockers',
  },
  {
    zh: '帮我逐条起草待处理回复',
    en: 'Draft replies for the pending items',
  },
] as const;

export function CoordinatorBar({
  coordinator,
  availableGroups,
  runtimes,
  sessions,
  devices,
  principalRole,
  isEn,
  digesting,
  sendingChat,
  chatFeedback,
  onTriggerDigest,
  onToggleEnabled,
  onToggleDeterministicOnly,
  onOpenMemory,
  onOpenSettings,
  onCreateSession,
  onDeleteCoordinator,
  onSendChat,
  onSelectSession,
}: CoordinatorBarProps) {
  const [chatText, setChatText] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);

  const creatableRuntimes = useMemo(() => runtimes.filter((r) => r.canCreate), [runtimes]);
  const createTarget = useMemo(
    () => resolveQuickCreateTarget({ sessions, devices, principalRole, isEn }),
    [sessions, devices, principalRole, isEn],
  );
  const canInlineCreate = creatableRuntimes.length > 0 && createTarget.canCreate;
  const [selectedAgent, setSelectedAgent] = useState(() => creatableRuntimes[0]?.id ?? '');

  useEffect(() => {
    if (!selectedAgent && creatableRuntimes[0]) setSelectedAgent(creatableRuntimes[0].id);
  }, [selectedAgent, creatableRuntimes]);

  useEffect(() => {
    if (!moreOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMoreOpen(false);
        setConfirmDelete(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreOpen]);

  const digest = coordinator.digest;
  const session = coordinator.coordinatorSession;
  const isDeterministicOnly = coordinator.deterministicOnly;
  const hasError =
    coordinator.enabled &&
    !isDeterministicOnly &&
    digest.status === 'error' &&
    Boolean(digest.lastError);

  const groupTitleById = new Map(availableGroups.map((g) => [g.id, g.title]));
  const scopeLabel = formatCoordinatorScopeLabel(coordinator.scope, isEn, groupTitleById);

  const sessionOffline = Boolean(session && !session.available);
  const statusTone = !coordinator.enabled
    ? 'is-paused'
    : isDeterministicOnly
      ? 'is-quiet'
      : sessionOffline
        ? 'is-warn'
        : 'is-live';
  const statusLabel = !coordinator.enabled
    ? pick(isEn, '已暂停', 'Paused')
    : isDeterministicOnly
      ? pick(isEn, '仅看清单', 'Queue Only')
      : sessionOffline
        ? pick(isEn, '会话离线', 'Session Offline')
        : pick(isEn, '值守中', 'Active');
  const sessionDisplayTitle = session
    ? session.title && session.title !== session.id
      ? session.title
      : pick(isEn, '总控会话', 'Coordinator Session')
    : '';

  const handleChatSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = chatText.trim();
    if (!trimmed || sendingChat) return;
    const ok = await onSendChat(trimmed);
    if (ok) setChatText('');
  };

  const handleQuickCreateSession = async () => {
    if (!selectedAgent || !canInlineCreate || creatingSession) return;
    setCreatingSession(true);
    setActionError(null);
    try {
      await onCreateSession({
        coordinatorId: coordinator.id,
        agent: selectedAgent,
        ...(createTarget.cwd && { cwd: createTarget.cwd }),
        ...(createTarget.deviceId && { deviceId: createTarget.deviceId }),
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingSession(false);
    }
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    setActionError(null);
    try {
      await onDeleteCoordinator();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
      setMoreOpen(false);
    }
  };

  const metaParts: string[] = [];
  if (digest.lastRunAt) {
    metaParts.push(
      `${pick(isEn, '上次整理', 'Last digest')} ${formatShortTime(digest.lastRunAt, isEn)}`,
    );
  }
  if (digest.nextScheduledAt) {
    metaParts.push(
      `${pick(isEn, '下次定时', 'Next')} ${formatShortTime(digest.nextScheduledAt, isEn)}`,
    );
  }
  if (digest.pendingBufferCount > 0) {
    metaParts.push(
      pick(
        isEn,
        `${digest.pendingBufferCount} 条增量待整理`,
        `${digest.pendingBufferCount} buffered`,
      ),
    );
  }

  return (
    <section
      className="pier-briefing-coord"
      data-testid="briefing-coordinator-bar"
      aria-label={pick(isEn, '总控指令区', 'Coordinator Command')}
    >
      <div className="pier-briefing-coord-head">
        <div className="pier-briefing-coord-title-group">
          <div className="pier-briefing-title-row">
            <h1 className="pier-briefing-title">{coordinator.name}</h1>
            <span className={`pier-briefing-status-pill ${statusTone}`}>
              <span className="pier-briefing-status-dot" aria-hidden="true" />
              {statusLabel}
            </span>
            {coordinator.counts.actionable > 0 && (
              <span className="pier-briefing-count-pill" data-testid="briefing-actionable-count">
                {pick(
                  isEn,
                  `${coordinator.counts.actionable} 项待处理`,
                  `${coordinator.counts.actionable} pending`,
                )}
              </span>
            )}
          </div>

          <div className="pier-briefing-coord-meta">
            <span className="pier-briefing-meta-chip" data-testid="briefing-coord-scope-chip">
              {scopeLabel}
            </span>
            {session && (
              <button
                type="button"
                className={`pier-briefing-link-chip${session.available ? '' : ' is-warn'}`}
                onClick={() => onSelectSession(session.id)}
                title={session.id}
              >
                {sessionDisplayTitle}
                {session.available ? ' ↗' : ''}
              </button>
            )}
            {digest.pendingBufferCount > 0 && (
              <span
                className="pier-briefing-meta-chip is-accent"
                data-testid="briefing-buffer-count"
              >
                {pick(
                  isEn,
                  `待整理 ${digest.pendingBufferCount}`,
                  `${digest.pendingBufferCount} buffered`,
                )}
              </span>
            )}
          </div>
        </div>

        <div className="pier-briefing-coord-actions">
          <button
            type="button"
            className="pier-briefing-btn is-primary"
            data-testid="briefing-digest-btn"
            disabled={digesting}
            onClick={onTriggerDigest}
          >
            {digesting ? pick(isEn, '整理中…', 'Digesting…') : pick(isEn, '整理进展', 'Digest')}
          </button>
          <button
            type="button"
            className="pier-briefing-btn"
            data-testid="briefing-memory-btn"
            onClick={onOpenMemory}
          >
            {pick(isEn, '记忆', 'Memory')}
          </button>
          <button
            type="button"
            className="pier-briefing-btn"
            data-testid="briefing-settings-btn"
            onClick={onOpenSettings}
          >
            {pick(isEn, '设置', 'Settings')}
          </button>

          <div className="pier-briefing-more-wrap" ref={moreRef}>
            <button
              type="button"
              className="pier-briefing-btn is-icon"
              data-testid="briefing-coord-more-btn"
              aria-label={pick(isEn, '更多操作', 'More actions')}
              aria-expanded={moreOpen}
              onClick={() => {
                setMoreOpen((v) => !v);
                setConfirmDelete(false);
              }}
            >
              ⋯
            </button>
            {moreOpen && (
              <div className="pier-briefing-more-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="pier-briefing-more-item"
                  data-testid="briefing-coord-enabled-toggle"
                  aria-pressed={coordinator.enabled}
                  onClick={() => {
                    onToggleEnabled(!coordinator.enabled);
                    setMoreOpen(false);
                  }}
                >
                  <span>
                    {coordinator.enabled
                      ? pick(isEn, '暂停此总控', 'Pause Coordinator')
                      : pick(isEn, '恢复运行', 'Resume Coordinator')}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="pier-briefing-more-item"
                  data-testid="briefing-deterministic-toggle"
                  aria-pressed={isDeterministicOnly}
                  onClick={() => {
                    onToggleDeterministicOnly(!isDeterministicOnly);
                    setMoreOpen(false);
                  }}
                >
                  <span>{pick(isEn, '仅看清单（不耗模型）', 'Queue-Only (0-Model)')}</span>
                  <span className="pier-briefing-more-state">
                    {isDeterministicOnly ? pick(isEn, '开', 'ON') : pick(isEn, '关', 'OFF')}
                  </span>
                </button>
                <div className="pier-briefing-more-divider" role="separator" />
                {confirmDelete ? (
                  <div
                    className="pier-briefing-more-confirm"
                    data-testid="briefing-delete-confirm-box"
                  >
                    <button
                      type="button"
                      className="pier-briefing-btn is-danger is-sm"
                      data-testid="briefing-delete-coord-confirm"
                      disabled={deleting}
                      onClick={() => void handleConfirmDelete()}
                    >
                      {deleting
                        ? pick(isEn, '删除中…', 'Deleting…')
                        : pick(isEn, '确认删除', 'Confirm')}
                    </button>
                    <button
                      type="button"
                      className="pier-briefing-btn is-ghost is-sm"
                      onClick={() => setConfirmDelete(false)}
                    >
                      {pick(isEn, '取消', 'Cancel')}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="pier-briefing-more-item is-danger"
                    data-testid="briefing-delete-coord-btn"
                    onClick={() => setConfirmDelete(true)}
                  >
                    <span>{pick(isEn, '删除此总控', 'Delete Coordinator')}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {hasError && (
        <div
          className="pier-briefing-error-banner"
          role="alert"
          data-testid="briefing-digest-error-banner"
        >
          <div className="pier-briefing-error-copy">
            <strong>
              {pick(
                isEn,
                '总控整理未完成（下方待办清单仍可直接处理）',
                'Coordinator digest failed (pending items below remain interactive)',
              )}
            </strong>
            <p>{digest.lastError}</p>
          </div>
          <div className="pier-briefing-error-actions">
            <button
              type="button"
              className="pier-briefing-btn is-danger is-sm"
              data-testid="briefing-retry-digest-btn"
              disabled={digesting}
              onClick={onTriggerDigest}
            >
              {pick(isEn, '重试', 'Retry')}
            </button>
            <button
              type="button"
              className="pier-briefing-btn is-sm"
              data-testid="briefing-switch-channel-btn"
              onClick={onOpenSettings}
            >
              {pick(isEn, '检查设置', 'Settings')}
            </button>
          </div>
        </div>
      )}

      {!coordinator.coordinatorSessionId ? (
        <div className="pier-briefing-unbound-strip" data-testid="briefing-unbound-strip">
          <div className="pier-briefing-unbound-copy">
            <strong>{pick(isEn, '尚未安排执行会话', 'No session assigned yet')}</strong>
            <span>
              {pick(
                isEn,
                '创建或绑定一个会话后，即可直接在这里对话批示和自动汇总进展。',
                'Create or bind a session to start dispatching commands and running digests.',
              )}
            </span>
          </div>
          <div className="pier-briefing-unbound-actions">
            {canInlineCreate && (
              <>
                <div className="pier-briefing-runtime-pills">
                  {creatableRuntimes.slice(0, 3).map((rt) => (
                    <button
                      key={rt.id}
                      type="button"
                      className={`pier-briefing-runtime-pill${selectedAgent === rt.id ? ' is-selected' : ''}`}
                      onClick={() => setSelectedAgent(rt.id)}
                    >
                      {rt.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="pier-briefing-btn is-primary is-sm"
                  data-testid="briefing-inline-bind-session-btn"
                  disabled={creatingSession || !selectedAgent}
                  onClick={() => void handleQuickCreateSession()}
                >
                  {creatingSession
                    ? pick(isEn, '创建中…', 'Creating…')
                    : pick(isEn, '一键创建会话', 'Create Session')}
                </button>
              </>
            )}
            <button type="button" className="pier-briefing-btn is-sm" onClick={onOpenSettings}>
              {pick(isEn, '绑定已有会话', 'Bind Existing')}
            </button>
          </div>
        </div>
      ) : (
        <div className="pier-briefing-command-box">
          <form className="pier-briefing-chat-form" onSubmit={handleChatSubmit}>
            <input
              ref={inputRef}
              type="text"
              className="pier-briefing-chat-input"
              data-testid="briefing-coordinator-input"
              value={chatText}
              onChange={(e) => setChatText(e.target.value)}
              disabled={sendingChat}
              placeholder={
                isDeterministicOnly
                  ? pick(
                      isEn,
                      '当前仅看清单；关闭「仅看清单」后可对总控下指令…',
                      'Queue-only mode is on; turn it off to send commands…',
                    )
                  : pick(
                      isEn,
                      `向「${coordinator.name}」一句话下指令，例如：「1、3 按方案 A 推进，其余先暂缓」`,
                      `Instruct ${coordinator.name}, e.g. "Approve #1 & #3 with Plan A, snooze the rest"`,
                    )
              }
            />
            <button
              type="submit"
              className="pier-briefing-btn is-primary"
              data-testid="briefing-coordinator-send-btn"
              disabled={sendingChat || !chatText.trim()}
            >
              {sendingChat ? pick(isEn, '发送中…', 'Sending…') : pick(isEn, '发送', 'Send')}
            </button>
          </form>

          {!isDeterministicOnly && (
            <div className="pier-briefing-starter-chips">
              {STARTER_PROMPTS.map((prompt, idx) => {
                const label = pick(isEn, prompt.zh, prompt.en);
                return (
                  <button
                    key={idx}
                    type="button"
                    className="pier-briefing-starter-chip"
                    data-testid={`briefing-starter-chip-${idx}`}
                    onClick={() => {
                      setChatText(label);
                      inputRef.current?.focus();
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          {chatFeedback && (
            <div className="pier-briefing-chat-feedback" data-testid="briefing-chat-feedback">
              {chatFeedback}
            </div>
          )}
        </div>
      )}

      {actionError && (
        <p className="pier-briefing-form-error" role="alert">
          {actionError}
        </p>
      )}

      {metaParts.length > 0 && (
        <div className="pier-briefing-coord-footnote">{metaParts.join(' · ')}</div>
      )}
    </section>
  );
}
