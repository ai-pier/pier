import { useState } from 'react';
import type { CaptainInboxItem } from '../model.ts';
import { formatRelativeWait, type CaptainCopy, type CaptainLocale } from './i18n.ts';
import { RichText } from './pier-react.ts';

export interface PendingCardProps {
  item: CaptainInboxItem;
  locale: CaptainLocale;
  copy: CaptainCopy;
  onReply: (item: CaptainInboxItem, text: string) => Promise<void>;
  onSnooze: (item: CaptainInboxItem) => Promise<void>;
  onDismiss: (item: CaptainInboxItem) => Promise<void>;
  onMuteMatter: (matterId: string) => Promise<void>;
  onPreviewSession: (sessionId: string) => void;
}

export function PendingCard({
  item,
  locale,
  copy,
  onReply,
  onSnooze,
  onDismiss,
  onMuteMatter,
  onPreviewSession,
}: PendingCardProps) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const badgeLabel =
    item.bucket === 'action_needed'
      ? copy.badgeActionNeeded
      : item.bucket === 'review'
        ? copy.badgeReview
        : copy.badgeInfo;

  const waitLabel = formatRelativeWait(item.createdAt, locale);

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const submitReply = async (textOverride?: string) => {
    const content = (textOverride ?? replyText).trim();
    if (!content) return;
    await runAction(async () => {
      await onReply(item, content);
      setReplyText('');
      setReplyOpen(false);
    });
  };

  return (
    <article
      className={`pier-cap-pending-card ${item.bucket === 'review' ? 'is-review' : ''}`}
      data-testid="captain-pending-card"
      data-item-id={item.id}
    >
      <div className="pier-cap-card-meta">
        <div className="pier-cap-card-badges">
          <span className={`pier-cap-urgent-pill ${item.bucket === 'review' ? 'is-amber' : ''}`}>
            <span className={`pier-cap-dot ${item.bucket === 'review' ? 'is-amber' : 'is-red'}`} />
            {badgeLabel}
          </span>
          <span className="pier-cap-source-pill">{item.matterTitle}</span>
        </div>
        <span className="pier-cap-wait-time">{waitLabel}</span>
      </div>

      <h3 className="pier-cap-card-title">{item.matterTitle}</h3>

      <div className="pier-cap-card-rich" data-testid="captain-pending-markdown">
        <RichText text={item.summary} />
      </div>

      <div className="pier-cap-card-actions">
        <div className="pier-cap-card-actions-left">
          <button
            type="button"
            className="pier-cap-primary-btn is-sm"
            data-testid={`captain-reply-toggle-${item.id}`}
            disabled={busy}
            onClick={() => setReplyOpen((prev) => !prev)}
          >
            {copy.replyAction}
          </button>
          <button
            type="button"
            className="pier-cap-secondary-btn is-sm"
            data-testid={`captain-preview-btn-${item.id}`}
            disabled={busy}
            onClick={() => onPreviewSession(item.sessionId)}
          >
            {copy.previewAction}
          </button>
        </div>

        <div className="pier-cap-card-actions-right">
          <button
            type="button"
            className="pier-cap-text-btn"
            data-testid={`captain-snooze-btn-${item.id}`}
            disabled={busy}
            onClick={() => void runAction(() => onSnooze(item))}
          >
            {copy.snoozeAction}
          </button>
          <button
            type="button"
            className="pier-cap-text-btn"
            data-testid={`captain-dismiss-btn-${item.id}`}
            disabled={busy}
            onClick={() => void runAction(() => onDismiss(item))}
          >
            {copy.dismissAction}
          </button>
          <button
            type="button"
            className="pier-cap-text-btn"
            data-testid={`captain-mute-btn-${item.id}`}
            disabled={busy}
            onClick={() => void runAction(() => onMuteMatter(item.matterId))}
          >
            {copy.muteMatterAction}
          </button>
        </div>
      </div>

      {replyOpen ? (
        <div className="pier-cap-inline-reply" data-testid={`captain-inline-reply-${item.id}`}>
          <div className="pier-cap-inline-quick-row">
            {copy.quickReplies.map((quick) => (
              <button
                key={quick}
                type="button"
                className="pier-cap-quick-btn"
                disabled={busy}
                onClick={() => void submitReply(quick)}
              >
                {quick}
              </button>
            ))}
          </div>
          <form
            className="pier-cap-inline-reply-row"
            onSubmit={(e) => {
              e.preventDefault();
              void submitReply();
            }}
          >
            <input
              type="text"
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder={copy.replyPlaceholder}
              disabled={busy}
              data-testid={`captain-inline-reply-input-${item.id}`}
            />
            <button
              type="submit"
              className="pier-cap-primary-btn is-sm"
              disabled={busy || !replyText.trim()}
              data-testid={`captain-inline-reply-send-${item.id}`}
            >
              {copy.replySend}
            </button>
            <button
              type="button"
              className="pier-cap-text-btn"
              disabled={busy}
              onClick={() => setReplyOpen(false)}
            >
              {copy.replyCancel}
            </button>
          </form>
        </div>
      ) : null}

      {error ? (
        <div className="pier-cap-inline-error" role="alert">
          {error}
        </div>
      ) : null}
    </article>
  );
}
