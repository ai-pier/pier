import { useState, type FormEvent } from 'react';
import {
  formatCoordinatorScopeLabel,
  formatShortTime,
  pick,
  type BriefingAvailableGroup,
  type BriefingCoordinatorSummary,
} from './types.ts';

export interface CoordinatorBarProps {
  coordinator: BriefingCoordinatorSummary;
  availableGroups: readonly BriefingAvailableGroup[];
  isEn: boolean;
  digesting: boolean;
  sendingChat: boolean;
  chatFeedback: string | null;
  onTriggerDigest(): void;
  onToggleEnabled(next: boolean): void;
  onToggleDeterministicOnly(next: boolean): void;
  onOpenMemory(): void;
  onOpenSettings(): void;
  onDeleteCoordinator(): Promise<void>;
  onSendChat(text: string): Promise<boolean>;
  onSelectSession(sessionId: string): void;
}

export function CoordinatorBar({
  coordinator,
  availableGroups,
  isEn,
  digesting,
  sendingChat,
  chatFeedback,
  onTriggerDigest,
  onToggleEnabled,
  onToggleDeterministicOnly,
  onOpenMemory,
  onOpenSettings,
  onDeleteCoordinator,
  onSendChat,
  onSelectSession,
}: CoordinatorBarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [chatText, setChatText] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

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

  const handleChatSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = chatText.trim();
    if (!trimmed || sendingChat) return;
    const ok = await onSendChat(trimmed);
    if (ok) setChatText('');
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    try {
      await onDeleteCoordinator();
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  return (
    <section
      className="pier-briefing-coord"
      data-testid="briefing-coordinator-bar"
      aria-label={pick(isEn, '总控区', 'Coordinator')}
    >
      <div className="pier-briefing-coord-head">
        <div className="pier-briefing-coord-title-group">
          <h1 className="pier-briefing-title">
            {coordinator.name}
            {coordinator.counts.actionable > 0 && (
              <span className="pier-briefing-count-pill" data-testid="briefing-actionable-count">
                {coordinator.counts.actionable}
              </span>
            )}
          </h1>
          <div className="pier-briefing-coord-meta">
            <span
              className="pier-briefing-meta-chip is-scope"
              data-testid="briefing-coord-scope-chip"
            >
              {pick(isEn, '管辖：', 'Scope: ')}
              {scopeLabel}
            </span>
            <span className="pier-briefing-meta-chip">
              {pick(isEn, '最近整理：', 'Last digest: ')}
              {formatShortTime(digest.lastRunAt, isEn)}
            </span>
            {digest.nextScheduledAt && (
              <span className="pier-briefing-meta-chip">
                {pick(isEn, '下次定时：', 'Next: ')}
                {formatShortTime(digest.nextScheduledAt, isEn)}
              </span>
            )}
            {digest.pendingBufferCount > 0 && (
              <span
                className="pier-briefing-meta-chip is-accent"
                data-testid="briefing-buffer-count"
              >
                {pick(
                  isEn,
                  `待合批增量 ${digest.pendingBufferCount}`,
                  `${digest.pendingBufferCount} buffered`,
                )}
              </span>
            )}
            {session ? (
              <button
                type="button"
                className={`pier-briefing-link-chip${session.available ? '' : ' is-warn'}`}
                onClick={() => onSelectSession(session.id)}
                title={session.id}
              >
                {pick(isEn, '会话：', 'Session: ')}
                {session.title}
                {!session.available ? pick(isEn, '（不可用）', ' (offline)') : ''}
              </button>
            ) : (
              <span className="pier-briefing-meta-chip is-muted">
                {pick(isEn, '未绑定总控会话', 'No session bound')}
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
            {digesting ? pick(isEn, '整理中…', 'Digesting…') : pick(isEn, '立即整理', 'Digest Now')}
          </button>
          <button
            type="button"
            className={`pier-briefing-btn${coordinator.enabled ? ' is-active-mode' : ''}`}
            data-testid="briefing-coord-enabled-toggle"
            aria-pressed={coordinator.enabled}
            onClick={() => onToggleEnabled(!coordinator.enabled)}
          >
            {coordinator.enabled
              ? pick(isEn, '状态：运行中', 'Active')
              : pick(isEn, '状态：已停用', 'Paused')}
          </button>
          <button
            type="button"
            className={`pier-briefing-btn${isDeterministicOnly ? ' is-active-mode' : ''}`}
            data-testid="briefing-deterministic-toggle"
            aria-pressed={isDeterministicOnly}
            onClick={() => onToggleDeterministicOnly(!isDeterministicOnly)}
          >
            {isDeterministicOnly
              ? pick(isEn, '0 模型模式：开', '0-Model: ON')
              : pick(isEn, '0 模型模式：关', '0-Model: OFF')}
          </button>
          <button
            type="button"
            className="pier-briefing-btn"
            data-testid="briefing-memory-btn"
            onClick={onOpenMemory}
          >
            {pick(isEn, '总控记忆', 'Memory')}
          </button>
          <button
            type="button"
            className="pier-briefing-btn"
            data-testid="briefing-settings-btn"
            onClick={onOpenSettings}
          >
            {pick(isEn, '作用域与定时', 'Settings')}
          </button>
          {confirmDelete ? (
            <span
              className="pier-briefing-inline-confirm"
              data-testid="briefing-delete-confirm-box"
            >
              <button
                type="button"
                className="pier-briefing-btn is-danger"
                data-testid="briefing-delete-coord-confirm"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
              >
                {deleting ? pick(isEn, '删除中…', 'Deleting…') : pick(isEn, '确认删除', 'Confirm')}
              </button>
              <button
                type="button"
                className="pier-briefing-btn is-ghost"
                onClick={() => setConfirmDelete(false)}
              >
                {pick(isEn, '取消', 'Cancel')}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="pier-briefing-btn is-ghost"
              data-testid="briefing-delete-coord-btn"
              onClick={() => setConfirmDelete(true)}
            >
              {pick(isEn, '删除', 'Delete')}
            </button>
          )}
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            data-testid="briefing-collapse-btn"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? pick(isEn, '展开', 'Expand') : pick(isEn, '收起', 'Collapse')}
          </button>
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
                '总控归纳异常（下方确定性待办清单不受影响，照常可操作）',
                'Coordinator digest failed (deterministic items below remain fully interactive)',
              )}
            </strong>
            <p>{digest.lastError}</p>
          </div>
          <div className="pier-briefing-error-actions">
            <button
              type="button"
              className="pier-briefing-btn is-danger"
              data-testid="briefing-retry-digest-btn"
              disabled={digesting}
              onClick={onTriggerDigest}
            >
              {pick(isEn, '重试整理', 'Retry')}
            </button>
            <button
              type="button"
              className="pier-briefing-btn"
              data-testid="briefing-switch-channel-btn"
              onClick={onOpenSettings}
            >
              {pick(isEn, '切换总控/通道', 'Switch Coordinator')}
            </button>
          </div>
        </div>
      )}

      {!collapsed && (
        <form className="pier-briefing-chat-form" onSubmit={handleChatSubmit}>
          <input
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
                    '当前为 0 模型模式，关闭后可一句话批量指挥该总控…',
                    '0-Model mode is active; turn off to send batch commands…',
                  )
                : pick(
                    isEn,
                    '对该总控一句话批量批示，例如：「1、3 按方案 A 发下去，2 先挂起，以后纯文档同步别打扰我」',
                    'Send a batch command to this coordinator, e.g. "Approve #1 & #3 with Plan A, snooze #2"',
                  )
            }
          />
          <button
            type="submit"
            className="pier-briefing-btn is-primary"
            data-testid="briefing-coordinator-send-btn"
            disabled={sendingChat || !chatText.trim() || !coordinator.coordinatorSessionId}
          >
            {sendingChat ? pick(isEn, '发送中…', 'Sending…') : pick(isEn, '批量批示', 'Dispatch')}
          </button>
        </form>
      )}
      {!collapsed && chatFeedback && (
        <div className="pier-briefing-chat-feedback" data-testid="briefing-chat-feedback">
          {chatFeedback}
        </div>
      )}
    </section>
  );
}
