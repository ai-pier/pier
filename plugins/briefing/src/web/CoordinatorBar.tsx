import { useState, type FormEvent } from 'react';
import { formatShortTime, pick, type BriefingStatusSnapshot } from './types.ts';

export interface CoordinatorBarProps {
  status: BriefingStatusSnapshot | null;
  isEn: boolean;
  digesting: boolean;
  sendingChat: boolean;
  chatFeedback: string | null;
  onTriggerDigest(): void;
  onToggleDeterministicOnly(next: boolean): void;
  onOpenMemory(): void;
  onOpenSettings(): void;
  onSendChat(text: string): Promise<boolean>;
  onSelectSession(sessionId: string): void;
}

export function CoordinatorBar({
  status,
  isEn,
  digesting,
  sendingChat,
  chatFeedback,
  onTriggerDigest,
  onToggleDeterministicOnly,
  onOpenMemory,
  onOpenSettings,
  onSendChat,
  onSelectSession,
}: CoordinatorBarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [chatText, setChatText] = useState('');

  const config = status?.config;
  const digest = status?.digest;
  const coordinator = status?.coordinatorSession;
  const isDeterministicOnly = config?.deterministicOnly ?? false;
  const hasError = !isDeterministicOnly && digest?.status === 'error' && Boolean(digest.lastError);

  const handleChatSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = chatText.trim();
    if (!trimmed || sendingChat) return;
    const ok = await onSendChat(trimmed);
    if (ok) setChatText('');
  };

  return (
    <section
      className="pier-briefing-coord"
      data-testid="briefing-coordinator-bar"
      aria-label={pick(isEn, '全局总控区', 'Global Coordinator')}
    >
      <div className="pier-briefing-coord-head">
        <div className="pier-briefing-coord-title-group">
          <h1 className="pier-briefing-title">
            {pick(isEn, '待我处理', 'Needs You')}
            {status && status.counts.actionable > 0 && (
              <span className="pier-briefing-count-pill" data-testid="briefing-actionable-count">
                {status.counts.actionable}
              </span>
            )}
          </h1>
          <div className="pier-briefing-coord-meta">
            <span className="pier-briefing-meta-chip">
              {pick(isEn, '最近整理：', 'Last digest: ')}
              {formatShortTime(digest?.lastRunAt, isEn)}
            </span>
            {digest?.nextScheduledAt && (
              <span className="pier-briefing-meta-chip">
                {pick(isEn, '下次定时：', 'Next: ')}
                {formatShortTime(digest.nextScheduledAt, isEn)}
              </span>
            )}
            {digest && digest.pendingBufferCount > 0 && (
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
            {coordinator ? (
              <button
                type="button"
                className={`pier-briefing-link-chip${coordinator.available ? '' : ' is-warn'}`}
                onClick={() => onSelectSession(coordinator.id)}
                title={coordinator.id}
              >
                {pick(isEn, '总控：', 'Coordinator: ')}
                {coordinator.title}
                {!coordinator.available ? pick(isEn, '（不可用）', ' (offline)') : ''}
              </button>
            ) : (
              <span className="pier-briefing-meta-chip is-muted">
                {pick(isEn, '未绑定总控会话', 'No coordinator bound')}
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
            {pick(isEn, '提示词与定时', 'Settings')}
          </button>
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            data-testid="briefing-collapse-btn"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? pick(isEn, '展开总控', 'Expand') : pick(isEn, '收起', 'Collapse')}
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
                '全局总控归纳异常（下方确定性待办清单不受影响，照常可操作）',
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
                    '当前为 0 模型模式，关闭后可一句话批量指挥全局总控…',
                    '0-Model mode is active; turn off to send batch commands to Global Coordinator…',
                  )
                : pick(
                    isEn,
                    '对全局总控一句话批量批示，例如：「1、3 按方案 A 发下去，2 先挂起，以后纯文档同步别打扰我」',
                    'Send a batch command to Global Coordinator, e.g. "Approve #1 & #3 with Plan A, snooze #2"',
                  )
            }
          />
          <button
            type="submit"
            className="pier-briefing-btn is-primary"
            data-testid="briefing-coordinator-send-btn"
            disabled={sendingChat || !chatText.trim() || !config?.coordinatorSessionId}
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
