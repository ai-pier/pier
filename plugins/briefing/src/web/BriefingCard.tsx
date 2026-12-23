import { useState, type FormEvent } from 'react';
import { formatShortTime, pick, priorityMeta, type BriefingItem } from './types.ts';

export interface BriefingCardProps {
  item: BriefingItem;
  isEn: boolean;
  isMobile: boolean;
  busy: boolean;
  onReply(item: BriefingItem, text: string): Promise<void>;
  onOpenMobileReply(item: BriefingItem): void;
  onSnooze(item: BriefingItem, minutes: number): Promise<void>;
  onDismiss(item: BriefingItem): Promise<void>;
  onSelectSession(sessionId: string): void;
  onPreviewSession(sessionId: string): void;
}

export function BriefingCard({
  item,
  isEn,
  isMobile,
  busy,
  onReply,
  onOpenMobileReply,
  onSnooze,
  onDismiss,
  onSelectSession,
  onPreviewSession,
}: BriefingCardProps) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [snoozeOpen, setSnoozeOpen] = useState(false);

  const meta = priorityMeta(item.priority, isEn);
  const sourceLabel =
    item.source === 'deterministic'
      ? pick(isEn, '确定性', 'Deterministic')
      : pick(isEn, '总控归纳', 'Coordinator');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || busy) return;
    await onReply(item, trimmed);
    setReplyText('');
    setReplyOpen(false);
  };

  return (
    <article
      className={`pier-briefing-card is-${meta.tone}${item.status === 'snoozed' ? ' is-snoozed' : ''}`}
      data-testid={`briefing-card-${item.id}`}
      data-priority={item.priority}
      data-source={item.source}
    >
      <div className="pier-briefing-card-top">
        <div className="pier-briefing-card-badges">
          <span className={`pier-briefing-source-badge is-${item.source}`}>{sourceLabel}</span>
          {item.groupTitle && (
            <span className="pier-briefing-group-badge" title={item.groupId}>
              {item.groupTitle}
            </span>
          )}
          <span className="pier-briefing-session-chip" title={item.sessionId}>
            {item.sessionTitle}
          </span>
          {item.status === 'snoozed' && item.snoozedUntil && (
            <span className="pier-briefing-snooze-badge">
              {pick(isEn, '暂缓至 ', 'Snoozed until ')}
              {formatShortTime(item.snoozedUntil, isEn)}
            </span>
          )}
        </div>
        <span className="pier-briefing-card-time">{formatShortTime(item.updatedAt, isEn)}</span>
      </div>

      <h3 className="pier-briefing-card-title">
        <span aria-hidden="true">{meta.badge}</span> {item.title}
      </h3>
      <p className="pier-briefing-card-summary">{item.summary}</p>
      {item.recommendedAction && (
        <p className="pier-briefing-card-rec">
          <strong>{pick(isEn, '建议：', 'Suggested: ')}</strong>
          {item.recommendedAction}
        </p>
      )}

      {item.suggestedOptions.length > 0 && (
        <div
          className="pier-briefing-options"
          role="group"
          aria-label={pick(isEn, '建议选项', 'Suggested options')}
        >
          {item.suggestedOptions.map((option, idx) => (
            <button
              key={`${item.id}-opt-${idx}`}
              type="button"
              className="pier-briefing-option-pill"
              data-testid={`briefing-option-${item.id}-${idx}`}
              disabled={busy}
              onClick={() => void onReply(item, option)}
            >
              {option}
            </button>
          ))}
        </div>
      )}

      <div className="pier-briefing-card-actions">
        <button
          type="button"
          className="pier-briefing-btn is-primary"
          data-testid={`briefing-reply-toggle-${item.id}`}
          disabled={busy}
          onClick={() => {
            if (isMobile) onOpenMobileReply(item);
            else setReplyOpen((v) => !v);
          }}
        >
          {pick(isEn, '原地回复', 'Reply')}
        </button>
        <button
          type="button"
          className="pier-briefing-btn"
          data-testid={`briefing-open-session-${item.id}`}
          onClick={() => onSelectSession(item.sessionId)}
        >
          {pick(isEn, '跳原会话', 'Open Session')}
        </button>
        <button
          type="button"
          className="pier-briefing-btn"
          onClick={() => onPreviewSession(item.sessionId)}
        >
          {pick(isEn, '预览', 'Preview')}
        </button>
        <div className="pier-briefing-snooze-wrap">
          <button
            type="button"
            className="pier-briefing-btn"
            data-testid={`briefing-snooze-btn-${item.id}`}
            disabled={busy}
            aria-expanded={snoozeOpen}
            onClick={() => setSnoozeOpen((v) => !v)}
          >
            {pick(isEn, '暂缓', 'Snooze')}
          </button>
          {snoozeOpen && (
            <div className="pier-briefing-snooze-menu" role="menu">
              {[
                { m: 30, zh: '30 分钟', en: '30 min' },
                { m: 120, zh: '2 小时', en: '2 hours' },
                { m: 720, zh: '12 小时', en: '12 hours' },
              ].map((opt) => (
                <button
                  key={opt.m}
                  type="button"
                  role="menuitem"
                  className="pier-briefing-snooze-item"
                  onClick={() => {
                    setSnoozeOpen(false);
                    void onSnooze(item, opt.m);
                  }}
                >
                  {pick(isEn, opt.zh, opt.en)}
                </button>
              ))}
            </div>
          )}
        </div>
        <button
          type="button"
          className="pier-briefing-btn is-ghost"
          data-testid={`briefing-dismiss-btn-${item.id}`}
          disabled={busy}
          onClick={() => void onDismiss(item)}
        >
          {pick(isEn, '忽略已阅', 'Dismiss')}
        </button>
      </div>

      {!isMobile && replyOpen && (
        <form className="pier-briefing-inline-reply" onSubmit={handleSubmit}>
          <input
            type="text"
            className="pier-briefing-reply-input"
            data-testid={`briefing-reply-input-${item.id}`}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            disabled={busy}
            placeholder={pick(
              isEn,
              '输入批示后将直接发往原会话并自动消单…',
              'Type reply to send directly to the session and auto-resolve…',
            )}
          />
          <button
            type="submit"
            className="pier-briefing-btn is-primary"
            data-testid={`briefing-reply-send-${item.id}`}
            disabled={busy || !replyText.trim()}
          >
            {pick(isEn, '发送并消单', 'Send & Resolve')}
          </button>
        </form>
      )}
    </article>
  );
}
