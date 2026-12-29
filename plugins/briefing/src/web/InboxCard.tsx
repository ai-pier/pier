import { useState, type FormEvent } from 'react';
import { BriefingMenu } from './BriefingMenu.tsx';
import {
  formatRelativeTime,
  pick,
  type BriefingBucket,
  type BriefingItem,
  type InboxTab,
} from './types.ts';

export interface InboxCardProps {
  item: BriefingItem;
  activeTab: InboxTab;
  isEn: boolean;
  isMobile: boolean;
  busy: boolean;
  onReply(item: BriefingItem, text: string): Promise<void>;
  onOpenMobileReply(item: BriefingItem): void;
  onResolve(item: BriefingItem): void;
  onChangeBucket(item: BriefingItem, bucket: BriefingBucket): void;
  onRetryTriage(item: BriefingItem): void;
  onTeachRule(item: BriefingItem): void;
  onSelectSession(sessionId: string): void;
}

/**
 * Linear Inbox / Apple Mail minimalist divider row:
 * - Zero card borders, zero pill soup, zero left-border stripes.
 * - Three clean layers: muted meta line -> title (with 6px coral dot if urgent) + summary -> 2 actions + `···`.
 */
export function InboxCard({
  item,
  activeTab,
  isEn,
  isMobile,
  busy,
  onReply,
  onOpenMobileReply,
  onResolve,
  onChangeBucket,
  onRetryTriage,
  onTeachRule,
  onSelectSession,
}: InboxCardProps) {
  const [rawExpanded, setRawExpanded] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  const isDone = item.status === 'resolved' || item.status === 'dismissed';
  const isUrgentAction = !isDone && item.bucket === 'action_needed';
  const relTime = formatRelativeTime(item.createdAt, isEn);
  const hasRaw = Boolean(
    item.rawText && item.rawText.trim() && item.rawText.trim() !== item.summary.trim(),
  );

  const filteredSubLabel =
    activeTab === 'filtered'
      ? item.bucket === 'auto_handled'
        ? pick(isEn, '已代办', 'Auto-handled')
        : pick(isEn, '已过滤', 'Filtered')
      : null;

  const triageNote =
    item.triageStatus === 'queued'
      ? pick(isEn, '待分拣', 'Queued')
      : item.triageStatus === 'triaging'
        ? pick(isEn, '分拣中', 'Triaging')
        : item.triageStatus === 'failed'
          ? pick(isEn, '分拣异常', 'Triage failed')
          : null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const text = replyText.trim();
    if (!text || sending) return;
    setSending(true);
    setReplyError(null);
    try {
      await onReply(item, text);
      setReplyText('');
      setReplyOpen(false);
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <article
      className={`pier-inbox-row${isDone ? ' is-done' : ''}`}
      data-testid={`briefing-card-${item.id}`}
    >
      {/* Layer 1: Muted metadata line (0 pills) */}
      <div className="pier-inbox-row-meta">
        <div className="pier-inbox-row-source">
          <button
            type="button"
            className="pier-inbox-source-link"
            onClick={() => onSelectSession(item.sessionId)}
          >
            {item.sessionTitle}
          </button>
          {item.groupTitle && (
            <>
              <span className="pier-inbox-meta-sep" aria-hidden="true">
                ·
              </span>
              <span className="pier-inbox-meta-text" data-testid={`briefing-card-group-${item.id}`}>
                {item.groupTitle}
              </span>
            </>
          )}
          {filteredSubLabel && (
            <>
              <span className="pier-inbox-meta-sep" aria-hidden="true">
                ·
              </span>
              <span className="pier-inbox-meta-text" data-testid={`briefing-card-sub-${item.id}`}>
                {filteredSubLabel}
              </span>
            </>
          )}
          {triageNote && (
            <>
              <span className="pier-inbox-meta-sep" aria-hidden="true">
                ·
              </span>
              <span
                className={`pier-inbox-meta-text${item.triageStatus === 'failed' ? ' is-error' : ''}`}
              >
                {triageNote}
              </span>
            </>
          )}
        </div>
        {relTime && <span className="pier-inbox-row-time">{relTime}</span>}
      </div>

      {/* Layer 2: Title (6px coral dot when urgent action_needed) + Summary */}
      <div className="pier-inbox-row-body">
        <h3 className="pier-inbox-row-title">
          {isUrgentAction && (
            <span
              className="pier-inbox-urgent-dot"
              data-testid={`briefing-urgent-dot-${item.id}`}
              aria-label={pick(isEn, '待处理', 'Action needed')}
            />
          )}
          <span>{item.title}</span>
        </h3>
        <p className="pier-inbox-row-summary">{item.summary}</p>
      </div>

      {item.triageError && (
        <div className="pier-inbox-row-error" role="alert">
          <span>{item.triageError}</span>
          <button
            type="button"
            className="pier-inbox-text-action"
            disabled={busy}
            onClick={() => onRetryTriage(item)}
          >
            {pick(isEn, '重试分拣', 'Retry')}
          </button>
        </div>
      )}

      {rawExpanded && hasRaw && (
        <pre className="pier-inbox-raw-text" data-testid={`briefing-raw-text-${item.id}`}>
          {item.rawText}
        </pre>
      )}

      {/* Layer 3: Minimal action bar (Reply + Done + `···` overflow only) */}
      <div className="pier-inbox-row-actions">
        {!isDone ? (
          <>
            <button
              type="button"
              className="pier-inbox-row-action is-primary"
              data-testid={`briefing-reply-toggle-${item.id}`}
              disabled={busy}
              onClick={() => {
                if (isMobile) onOpenMobileReply(item);
                else setReplyOpen((v) => !v);
              }}
            >
              {pick(isEn, '回复', 'Reply')}
            </button>
            <button
              type="button"
              className="pier-inbox-row-action"
              data-testid={`briefing-resolve-${item.id}`}
              disabled={busy}
              onClick={() => onResolve(item)}
            >
              {pick(isEn, '完成', 'Done')}
            </button>
          </>
        ) : (
          <span className="pier-inbox-done-label" data-testid={`briefing-done-label-${item.id}`}>
            {pick(isEn, '已完成', 'Done')}
          </span>
        )}

        <div className="pier-briefing-menu-anchor">
          <button
            type="button"
            className="pier-inbox-more-btn"
            data-testid={`briefing-more-${item.id}`}
            aria-label={pick(isEn, '更多操作', 'More actions')}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            disabled={busy}
            onClick={() => setMenuOpen((v) => !v)}
          >
            ···
          </button>

          <BriefingMenu
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            align="left"
            testId={`briefing-more-menu-${item.id}`}
          >
            <button
              type="button"
              role="menuitem"
              className="pier-briefing-popover-item"
              data-testid={`briefing-open-session-${item.id}`}
              onClick={() => {
                setMenuOpen(false);
                onSelectSession(item.sessionId);
              }}
            >
              <span>{pick(isEn, '查看原会话', 'Open Session')}</span>
            </button>

            {hasRaw && (
              <button
                type="button"
                role="menuitem"
                className="pier-briefing-popover-item"
                data-testid={`briefing-raw-toggle-${item.id}`}
                onClick={() => {
                  setMenuOpen(false);
                  setRawExpanded((v) => !v);
                }}
              >
                <span>
                  {rawExpanded
                    ? pick(isEn, '收起完整原文', 'Hide Full Message')
                    : pick(isEn, '查看完整原文', 'Show Full Message')}
                </span>
              </button>
            )}

            {!isDone && item.bucket !== 'filtered' && (
              <button
                type="button"
                role="menuitem"
                className="pier-briefing-popover-item"
                data-testid={`briefing-filter-${item.id}`}
                onClick={() => {
                  setMenuOpen(false);
                  onChangeBucket(item, 'filtered');
                }}
              >
                <span>{pick(isEn, '移至已过滤', 'Move to Filtered')}</span>
              </button>
            )}

            {item.bucket === 'filtered' && (
              <button
                type="button"
                role="menuitem"
                className="pier-briefing-popover-item"
                data-testid={`briefing-rescue-${item.id}`}
                onClick={() => {
                  setMenuOpen(false);
                  onChangeBucket(item, 'action_needed');
                }}
              >
                <span>{pick(isEn, '移回待处理', 'Move to Pending')}</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              className="pier-briefing-popover-item"
              data-testid={`briefing-teach-${item.id}`}
              onClick={() => {
                setMenuOpen(false);
                onTeachRule(item);
              }}
            >
              <span>{pick(isEn, '教 Agent 分拣规则', 'Teach Triage Rule')}</span>
            </button>
          </BriefingMenu>
        </div>
      </div>

      {/* Inline reply drawer — only shown after clicking Reply (keeps list clean) */}
      {!isMobile && replyOpen && !isDone && (
        <form
          className="pier-inbox-reply-form"
          data-testid={`briefing-reply-form-${item.id}`}
          onSubmit={handleSubmit}
        >
          {item.suggestedOptions.length > 0 && (
            <div className="pier-inbox-suggestions" data-testid={`briefing-options-${item.id}`}>
              {item.suggestedOptions.map((opt, idx) => (
                <button
                  key={`${idx}-${opt}`}
                  type="button"
                  className="pier-inbox-suggestion-link"
                  data-testid={`briefing-option-${item.id}-${idx}`}
                  disabled={busy || sending}
                  onClick={() => setReplyText(opt)}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}

          <div className="pier-inbox-reply-row">
            <input
              type="text"
              className="pier-briefing-input"
              data-testid={`briefing-reply-input-${item.id}`}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder={pick(
                isEn,
                '直接回复原会话并自动完成…',
                'Reply to source session and mark done…',
              )}
              autoFocus
            />
            <button
              type="submit"
              className="pier-briefing-btn is-sm is-primary"
              data-testid={`briefing-reply-send-${item.id}`}
              disabled={sending || !replyText.trim()}
            >
              {sending ? pick(isEn, '发送中…', 'Sending…') : pick(isEn, '发送', 'Send')}
            </button>
            <button
              type="button"
              className="pier-briefing-btn is-sm is-ghost"
              onClick={() => setReplyOpen(false)}
            >
              {pick(isEn, '取消', 'Cancel')}
            </button>
          </div>
          {replyError && <p className="pier-briefing-form-error">{replyError}</p>}
        </form>
      )}
    </article>
  );
}
