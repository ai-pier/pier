import { useState, type FormEvent } from 'react';
import {
  bucketMeta,
  formatRelativeTime,
  pick,
  type BriefingBucket,
  type BriefingItem,
} from './types.ts';

export interface InboxCardProps {
  item: BriefingItem;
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

export function InboxCard({
  item,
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
  const [expanded, setExpanded] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  const isDone = item.status === 'resolved' || item.status === 'dismissed';
  const meta = bucketMeta(item.bucket, isEn);
  const relTime = formatRelativeTime(item.createdAt, isEn);
  const hasRaw = Boolean(
    item.rawText && item.rawText.trim() && item.rawText.trim() !== item.summary.trim(),
  );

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

  const handleChipClick = (opt: string) => {
    if (isMobile) {
      onOpenMobileReply(item);
      return;
    }
    setReplyOpen(true);
    setReplyText(opt);
  };

  return (
    <article
      className={`pier-inbox-card is-bucket-${item.bucket}${isDone ? ' is-done' : ''}`}
      data-testid={`briefing-card-${item.id}`}
    >
      <div className="pier-inbox-card-meta">
        <div className="pier-inbox-card-tags">
          {item.groupTitle && (
            <span className="pier-inbox-group-badge" data-testid={`briefing-card-group-${item.id}`}>
              {item.groupTitle}
            </span>
          )}
          <button
            type="button"
            className="pier-inbox-lead-link"
            onClick={() => onSelectSession(item.sessionId)}
          >
            {item.sessionTitle}
          </button>
          <span className={`pier-inbox-bucket-pill is-${meta.tone}`}>{meta.label}</span>
          {item.triageStatus === 'queued' && (
            <span className="pier-inbox-triage-pill is-pending">
              {pick(isEn, '待总控分拣', 'Queued')}
            </span>
          )}
          {item.triageStatus === 'triaging' && (
            <span className="pier-inbox-triage-pill is-pending">
              {pick(isEn, '分拣中…', 'Triaging…')}
            </span>
          )}
          {item.triageStatus === 'failed' && (
            <span className="pier-inbox-triage-pill is-error">
              {pick(isEn, '分拣异常', 'Triage Failed')}
            </span>
          )}
          {isDone && (
            <span className="pier-inbox-triage-pill is-done">{pick(isEn, '已处理', 'Done')}</span>
          )}
        </div>
        {relTime && <span className="pier-inbox-card-time">{relTime}</span>}
      </div>

      <h3 className="pier-inbox-card-title">{item.title}</h3>
      <p className="pier-inbox-card-summary">{item.summary}</p>

      {item.triageReason && (
        <p className="pier-inbox-card-reason" data-testid={`briefing-card-reason-${item.id}`}>
          {pick(isEn, '分拣依据：', 'Reason: ')}
          {item.triageReason}
        </p>
      )}

      {item.triageError && (
        <div className="pier-inbox-card-error" role="alert">
          <span>{item.triageError}</span>
          <button
            type="button"
            className="pier-briefing-btn is-sm"
            disabled={busy}
            onClick={() => onRetryTriage(item)}
          >
            {pick(isEn, '重试分拣', 'Retry')}
          </button>
        </div>
      )}

      {hasRaw && (
        <div className="pier-inbox-raw-wrap">
          <button
            type="button"
            className="pier-inbox-raw-toggle"
            data-testid={`briefing-raw-toggle-${item.id}`}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded
              ? pick(isEn, '收起完整原文', 'Hide full message')
              : pick(isEn, '展开完整原文', 'Show full message')}
          </button>
          {expanded && (
            <pre className="pier-inbox-raw-text" data-testid={`briefing-raw-text-${item.id}`}>
              {item.rawText}
            </pre>
          )}
        </div>
      )}

      {!isDone && item.suggestedOptions.length > 0 && (
        <div className="pier-inbox-options" data-testid={`briefing-options-${item.id}`}>
          {item.suggestedOptions.map((opt, idx) => (
            <button
              key={`${idx}-${opt}`}
              type="button"
              className="pier-inbox-option-chip"
              data-testid={`briefing-option-${item.id}-${idx}`}
              disabled={busy || sending}
              onClick={() => handleChipClick(opt)}
            >
              {opt}
            </button>
          ))}
        </div>
      )}

      <div className="pier-inbox-card-actions">
        {!isDone && (
          <button
            type="button"
            className="pier-briefing-btn is-sm is-primary"
            data-testid={`briefing-reply-toggle-${item.id}`}
            disabled={busy}
            onClick={() => {
              if (isMobile) onOpenMobileReply(item);
              else setReplyOpen((v) => !v);
            }}
          >
            {pick(isEn, '原地回复', 'Reply Inline')}
          </button>
        )}
        <button
          type="button"
          className="pier-briefing-btn is-sm"
          onClick={() => onSelectSession(item.sessionId)}
        >
          {pick(isEn, '查看原会话', 'Open Session')}
        </button>
        {!isDone && (
          <button
            type="button"
            className="pier-briefing-btn is-sm is-ghost"
            data-testid={`briefing-resolve-${item.id}`}
            disabled={busy}
            onClick={() => onResolve(item)}
          >
            {pick(isEn, '标为已处理', 'Mark Done')}
          </button>
        )}
        {!isDone && item.bucket !== 'filtered' && (
          <button
            type="button"
            className="pier-briefing-btn is-sm is-ghost"
            data-testid={`briefing-filter-${item.id}`}
            disabled={busy}
            onClick={() => onChangeBucket(item, 'filtered')}
          >
            {pick(isEn, '移至已过滤', 'Move to Filtered')}
          </button>
        )}
        {item.bucket === 'filtered' && (
          <button
            type="button"
            className="pier-briefing-btn is-sm is-subtle"
            data-testid={`briefing-rescue-${item.id}`}
            disabled={busy}
            onClick={() => onChangeBucket(item, 'action_needed')}
          >
            {pick(isEn, '捞回待处理', 'Move to Action')}
          </button>
        )}
        <button
          type="button"
          className="pier-briefing-btn is-sm is-ghost"
          data-testid={`briefing-teach-${item.id}`}
          disabled={busy}
          onClick={() => onTeachRule(item)}
        >
          {pick(isEn, '教分拣规则', 'Teach Rule')}
        </button>
      </div>

      {!isMobile && replyOpen && !isDone && (
        <form className="pier-inbox-reply-form" onSubmit={handleSubmit}>
          <textarea
            className="pier-briefing-textarea"
            data-testid={`briefing-reply-input-${item.id}`}
            rows={2}
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            placeholder={pick(
              isEn,
              '输入回复将直接发回原会话，并自动消红点…',
              'Send directly to the source session and clear badge…',
            )}
          />
          {replyError && <p className="pier-briefing-form-error">{replyError}</p>}
          <div className="pier-inbox-reply-bar">
            <button
              type="submit"
              className="pier-briefing-btn is-sm is-primary"
              data-testid={`briefing-reply-send-${item.id}`}
              disabled={sending || !replyText.trim()}
            >
              {sending
                ? pick(isEn, '发送中…', 'Sending…')
                : pick(isEn, '发送并消红点', 'Send & Clear')}
            </button>
            <button
              type="button"
              className="pier-briefing-btn is-sm is-ghost"
              onClick={() => setReplyOpen(false)}
            >
              {pick(isEn, '取消', 'Cancel')}
            </button>
          </div>
        </form>
      )}
    </article>
  );
}
