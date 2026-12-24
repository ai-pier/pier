import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  formatShortTime,
  formatWaitingAge,
  pick,
  priorityMeta,
  reasonBadgeMeta,
  type BriefingItem,
} from './types.ts';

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
}: BriefingCardProps) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const snoozeRef = useRef<HTMLDivElement | null>(null);
  const replyInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (replyOpen) replyInputRef.current?.focus();
  }, [replyOpen]);

  useEffect(() => {
    if (!snoozeOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (snoozeRef.current && !snoozeRef.current.contains(e.target as Node)) {
        setSnoozeOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [snoozeOpen]);

  const meta = priorityMeta(item.priority, isEn);
  const reasonBadge = reasonBadgeMeta(item.reason, item.priority, isEn);
  const waitingAge = item.status === 'open' ? formatWaitingAge(item, isEn) : null;
  const showSessionSubtitle =
    Boolean(item.sessionTitle) &&
    !item.title.toLowerCase().includes(item.sessionTitle.toLowerCase());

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
          <span className={`pier-briefing-reason-pill is-${reasonBadge.tone}`}>
            <span className="pier-briefing-reason-dot" aria-hidden="true" />
            {reasonBadge.text}
          </span>
          {item.groupTitle && (
            <span className="pier-briefing-group-badge" title={item.groupId}>
              {item.groupTitle}
            </span>
          )}
          {item.source === 'coordinator' && (
            <span className="pier-briefing-coord-tag">{pick(isEn, '总控建议', 'Coordinator')}</span>
          )}
          {item.status === 'snoozed' && item.snoozedUntil && (
            <span className="pier-briefing-snooze-badge">
              {pick(isEn, '暂缓至 ', 'Snoozed until ')}
              {formatShortTime(item.snoozedUntil, isEn)}
            </span>
          )}
        </div>
        <span className="pier-briefing-card-time" title={formatShortTime(item.updatedAt, isEn)}>
          {waitingAge ?? formatShortTime(item.updatedAt, isEn)}
        </span>
      </div>

      <div className="pier-briefing-card-body">
        <h3 className="pier-briefing-card-title">{item.title}</h3>
        {showSessionSubtitle && (
          <div className="pier-briefing-card-session-sub" title={item.sessionId}>
            {item.sessionTitle}
          </div>
        )}
        <p className="pier-briefing-card-summary">{item.summary}</p>
        {item.recommendedAction && (
          <p className="pier-briefing-card-rec">
            <span>{pick(isEn, '建议操作：', 'Suggested: ')}</span>
            {item.recommendedAction}
          </p>
        )}
      </div>

      {item.suggestedOptions.length > 0 && (
        <div
          className="pier-briefing-options"
          role="group"
          aria-label={pick(isEn, '快捷选项', 'Quick options')}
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
          {pick(isEn, '回复拍板', 'Reply')}
        </button>
        <button
          type="button"
          className="pier-briefing-btn"
          data-testid={`briefing-open-session-${item.id}`}
          onClick={() => onSelectSession(item.sessionId)}
        >
          {pick(isEn, '打开会话', 'Open Session')}
        </button>

        <div className="pier-briefing-card-actions-secondary">
          <div className="pier-briefing-snooze-wrap" ref={snoozeRef}>
            <button
              type="button"
              className="pier-briefing-btn is-ghost"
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
                  { m: 30, zh: '30 分钟后', en: 'In 30 min' },
                  { m: 120, zh: '2 小时后', en: 'In 2 hours' },
                  { m: 720, zh: '12 小时后', en: 'In 12 hours' },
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
            {pick(isEn, '忽略', 'Dismiss')}
          </button>
        </div>
      </div>

      {!isMobile && replyOpen && (
        <form className="pier-briefing-inline-reply" onSubmit={handleSubmit}>
          <input
            ref={replyInputRef}
            type="text"
            className="pier-briefing-reply-input"
            data-testid={`briefing-reply-input-${item.id}`}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            disabled={busy}
            placeholder={pick(
              isEn,
              '输入回复，直接发往原会话并消单…',
              'Send directly to the session and resolve…',
            )}
          />
          <button
            type="submit"
            className="pier-briefing-btn is-primary"
            data-testid={`briefing-reply-send-${item.id}`}
            disabled={busy || !replyText.trim()}
          >
            {pick(isEn, '发送', 'Send')}
          </button>
        </form>
      )}
    </article>
  );
}
