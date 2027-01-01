import { useState, type ReactNode } from 'react';
import type {
  ParsedSessionMention,
  ParsedSystemEnvelope,
  SystemEnvelopeKind,
  SystemEnvelopeSection,
} from '@ai-pier/core';

export interface SystemEnvelopeCardProps {
  envelope: ParsedSystemEnvelope;
  standalone?: boolean;
  onPreviewSession?(sessionId: string): void;
  onOpenMention?(mention: ParsedSessionMention): void;
  timestamp?: ReactNode;
}

export function isEnglishUi(): boolean {
  return (
    typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en')
  );
}

const dateTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function UserStamp({ at, pinned }: { at: string; pinned: boolean }) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return null;
  return (
    <time data-pinned={pinned || undefined} dateTime={at} title={dateTimeFmt.format(d)}>
      {timeFmt.format(d)}
    </time>
  );
}

function badgeLabelFor(kind: SystemEnvelopeKind, itemCount: number, en: boolean): string {
  switch (kind) {
    case 'events':
      if (itemCount > 1) return en ? `Task Updates · ${itemCount}` : `子任务回执 · ${itemCount} 条`;
      return en ? 'Task Update' : '子任务回执';
    case 'alert':
      return en ? 'Escalation Alert' : '父级告警';
    case 'handover':
      return en ? 'Lead Handover' : '主控交接';
    case 'context':
      return en ? 'Context Pack' : '上下文包';
    case 'wakeup':
      return en ? 'System Wakeup' : '系统唤醒';
    case 'cron':
      return en ? 'Scheduled Run' : '定时唤醒';
    case 'memory-updates':
      return en ? 'Memory Sync' : '记忆同步';
    default:
      return en ? 'System Notice' : '系统通知';
  }
}

function sectionTitleFor(section: SystemEnvelopeSection, en: boolean): string {
  if (!en) return section.title;
  switch (section.kind) {
    case 'report':
      return section.title.startsWith('子会话终稿 · ')
        ? `Child Report · ${section.title.slice('子会话终稿 · '.length)}`
        : 'Child Report';
    case 'guidance':
      return 'System Guidance';
    case 'pack':
      return section.title.replace(/^角色上下文/, 'Role Context');
    case 'memory-refs':
      return 'Memory References';
    case 'session-refs':
      return 'Session References';
    default:
      return section.title === '报文内容'
        ? 'Envelope Payload'
        : section.title === '交接上下文'
          ? 'Handover Context'
          : section.title;
  }
}

function primaryChipInfo(envelope: ParsedSystemEnvelope): {
  sessionId?: string;
  label: string;
  tooltip?: string;
} | null {
  const first = envelope.items[0];
  if (first?.sessionId) {
    const suffix =
      envelope.items.length > 1
        ? ` (+${envelope.items.length - 1})`
        : (first.status ? ` · ${first.status}` : '') + (first.rounds ? ` (${first.rounds})` : '');
    return {
      sessionId: first.sessionId,
      label: `${first.title}${suffix}`,
      tooltip: first.scopeTitle || envelope.scopeTitle,
    };
  }
  if (envelope.kind === 'handover' && envelope.toSessionId) {
    return {
      sessionId: envelope.toSessionId,
      label: envelope.scopeTitle || envelope.title,
      tooltip: envelope.note,
    };
  }
  return null;
}

export function SystemEnvelopeCard({
  envelope,
  standalone = false,
  onPreviewSession,
  onOpenMention,
  timestamp,
}: SystemEnvelopeCardProps) {
  const [expanded, setExpanded] = useState(false);
  const en = isEnglishUi();
  const badge = badgeLabelFor(envelope.kind, envelope.items.length, en);
  const chip = primaryChipInfo(envelope);
  const canOpen = Boolean(onPreviewSession || onOpenMention);

  const openSession = (sessionId: string, title: string) => {
    if (onPreviewSession) {
      onPreviewSession(sessionId);
    } else if (onOpenMention) {
      onOpenMention({ sessionId, title });
    }
  };

  const showScopePill =
    Boolean(envelope.scopeTitle) && (!chip || !chip.label.includes(envelope.scopeTitle!));
  const showStatusPill =
    Boolean(envelope.status) && (!chip || !chip.label.includes(envelope.status!));
  const showSummary =
    !expanded &&
    Boolean(envelope.summary) &&
    envelope.summary !== envelope.title &&
    (!chip || envelope.summary !== chip.label);

  const traceRows: Array<{ label: string; value: string }> = [
    { label: 'tag', value: `<${envelope.trace.tagName}>` },
  ];
  if (envelope.trace.requestId) {
    traceRows.push({ label: 'requestId', value: envelope.trace.requestId });
  }
  if (envelope.trace.sessionIds.length) {
    traceRows.push({ label: 'sessionId', value: envelope.trace.sessionIds.join(', ') });
  }
  if (envelope.trace.delegationIds.length) {
    traceRows.push({ label: 'delegationId', value: envelope.trace.delegationIds.join(', ') });
  }
  if (envelope.trace.scopeIds.length) {
    traceRows.push({ label: 'scopeId', value: envelope.trace.scopeIds.join(', ') });
  }

  return (
    <section
      className="flow-sys-card"
      data-testid="system-envelope-card"
      data-envelope-kind={envelope.kind}
      data-tone={envelope.tone}
      data-standalone={standalone ? 'true' : undefined}
      data-expanded={expanded ? 'true' : 'false'}
      aria-label={badge}
    >
      <div
        className="flow-sys-head flow-user-meta"
        data-pills-only={standalone ? 'true' : undefined}
      >
        <span className="flow-plugin-tag flow-sys-badge" data-tone={envelope.tone} title={badge}>
          {badge}
        </span>

        {chip ? (
          canOpen && chip.sessionId ? (
            <button
              type="button"
              className="flow-mention-chip is-interactive flow-sys-session-chip"
              data-testid="system-envelope-primary-session"
              data-session-id={chip.sessionId}
              title={chip.tooltip ? `${chip.tooltip}\n${chip.label}` : chip.label}
              onClick={() => openSession(chip.sessionId!, chip.label)}
            >
              <span className="flow-mention-chip-label">{chip.label}</span>
            </button>
          ) : (
            <span
              className="flow-mention-chip flow-sys-session-chip"
              data-session-id={chip.sessionId}
              title={chip.tooltip ? `${chip.tooltip}\n${chip.label}` : chip.label}
            >
              <span className="flow-mention-chip-label">{chip.label}</span>
            </span>
          )
        ) : (
          envelope.title &&
          envelope.title !== badge && <span className="flow-sys-title">{envelope.title}</span>
        )}

        {showScopePill && <span className="flow-sys-scope">{envelope.scopeTitle}</span>}
        {showStatusPill && (
          <span className="flow-sys-status" data-tone={envelope.tone}>
            {envelope.status}
          </span>
        )}

        <span className="flow-sys-head-actions">
          <button
            type="button"
            className="flow-sys-toggle"
            data-testid="system-envelope-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <span>{expanded ? (en ? 'Hide' : '收起') : en ? 'Details' : '详情'}</span>
            <svg
              className="flow-sys-chevron"
              width="12"
              height="12"
              viewBox="0 0 12 12"
              aria-hidden="true"
            >
              <path
                d="M4.2 2.5L7.8 6L4.2 9.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          {timestamp}
        </span>
      </div>

      {showSummary && (
        <div className="flow-sys-summary" data-testid="system-envelope-summary">
          {envelope.summary}
        </div>
      )}

      {expanded && (
        <div className="flow-sys-body" data-testid="system-envelope-body">
          {envelope.redirectNotice && (
            <div className="flow-sys-note-line">
              {en ? 'Redirected: ' : '自动转投：'}
              {envelope.redirectNotice}
            </div>
          )}

          {envelope.kind === 'handover' && (
            <div className="flow-sys-kv-block">
              {envelope.note && (
                <p className="flow-sys-note-line">
                  <strong>{en ? 'Note: ' : '交接备注：'}</strong>
                  {envelope.note}
                </p>
              )}
              {(envelope.toSessionId || envelope.fromSessionIds?.length) && canOpen && (
                <div className="flow-sys-link-row">
                  {envelope.toSessionId && (
                    <button
                      type="button"
                      className="flow-sys-open-btn"
                      data-testid="system-envelope-open-session"
                      data-session-id={envelope.toSessionId}
                      onClick={() =>
                        openSession(
                          envelope.toSessionId!,
                          envelope.scopeTitle || (en ? 'Incoming lead' : '接任会话'),
                        )
                      }
                    >
                      {en ? 'Open target session' : '查看接任会话'}
                    </button>
                  )}
                  {envelope.fromSessionIds?.map((sid) => (
                    <button
                      key={sid}
                      type="button"
                      className="flow-sys-open-btn"
                      data-testid="system-envelope-open-session"
                      data-session-id={sid}
                      onClick={() =>
                        openSession(sid, envelope.scopeTitle || (en ? 'Previous lead' : '原会话'))
                      }
                    >
                      {en ? 'Open source session' : '查看交出方会话'}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {envelope.memoryKeys && envelope.memoryKeys.length > 0 && (
            <div className="flow-sys-keys" aria-label={en ? 'Memory keys' : '记忆键'}>
              <span className="flow-sys-keys-label">{en ? 'Memory keys:' : '记忆键：'}</span>
              {envelope.memoryKeys.map((key) => (
                <code key={key} className="flow-sys-key-pill">
                  {key}
                </code>
              ))}
            </div>
          )}

          {envelope.items.length > 0 && (
            <ul className="flow-sys-items">
              {envelope.items.map((item, idx) => (
                <li key={item.delegationId || item.sessionId || idx} className="flow-sys-item">
                  <div className="flow-sys-item-head">
                    <span className="flow-sys-item-title">{item.title}</span>
                    {item.scopeTitle && <span className="flow-sys-scope">{item.scopeTitle}</span>}
                    {item.status && (
                      <span className="flow-sys-status" data-tone={envelope.tone}>
                        {item.status}
                      </span>
                    )}
                    {item.rounds && <span className="flow-sys-rounds">{item.rounds}</span>}
                    {item.sessionId && canOpen && (
                      <button
                        type="button"
                        className="flow-sys-open-btn"
                        data-testid="system-envelope-open-session"
                        data-session-id={item.sessionId}
                        onClick={() => openSession(item.sessionId!, item.title)}
                      >
                        {en ? 'Open session' : '查看原会话'}
                      </button>
                    )}
                  </div>
                  {item.goal && item.goal !== item.title && (
                    <div className="flow-sys-item-line">
                      <strong>{en ? 'Goal: ' : '目标：'}</strong>
                      {item.goal}
                    </div>
                  )}
                  {item.reason && (
                    <div className="flow-sys-item-line">
                      <strong>{en ? 'Reason: ' : '原因：'}</strong>
                      {item.reason}
                    </div>
                  )}
                  {item.digest && (
                    <div className="flow-sys-item-line">
                      <strong>{en ? 'Digest: ' : '摘要：'}</strong>
                      {item.digest}
                    </div>
                  )}
                  {item.doneWhen && (
                    <div className="flow-sys-item-line">
                      <strong>doneWhen: </strong>
                      {item.doneWhen}
                    </div>
                  )}
                  {item.escalation && (
                    <div className="flow-sys-item-line">
                      <strong>{en ? 'Escalation: ' : '升级说明：'}</strong>
                      {item.escalation}
                    </div>
                  )}
                  {(item.failureKind || item.code || item.resetsAt) && (
                    <div className="flow-sys-item-line is-muted">
                      {[
                        item.failureKind && `failure=${item.failureKind}`,
                        item.code && `code=${item.code}`,
                        item.resetsAt && `resetsAt=${item.resetsAt}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}

          {envelope.sections.map((section, idx) => (
            <div
              key={`${section.kind}-${section.id ?? idx}`}
              className="flow-sys-section"
              data-section-kind={section.kind}
            >
              <div className="flow-sys-section-title">{sectionTitleFor(section, en)}</div>
              <div className="flow-sys-section-body">{section.body}</div>
            </div>
          ))}

          <details className="flow-sys-raw-drawer" data-testid="system-envelope-raw-drawer">
            <summary>{en ? 'Raw protocol & trace IDs' : '原始协议与追踪 ID'}</summary>
            <div className="flow-sys-raw-content">
              <dl className="flow-sys-trace-grid">
                {traceRows.map((row) => (
                  <div key={row.label} className="flow-sys-trace-row">
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
              </dl>
              <pre className="flow-sys-raw-pre">{envelope.raw}</pre>
            </div>
          </details>
        </div>
      )}
    </section>
  );
}

export function SystemEnvelopeList({
  envelopes,
  standalone,
  onPreviewSession,
  onOpenMention,
  timestamp,
}: {
  envelopes: readonly ParsedSystemEnvelope[];
  standalone: boolean;
  onPreviewSession?(sessionId: string): void;
  onOpenMention?(mention: ParsedSessionMention): void;
  timestamp?: ReactNode;
}) {
  return (
    <>
      {envelopes.map((envelope, idx) => (
        <SystemEnvelopeCard
          key={idx}
          envelope={envelope}
          standalone={standalone}
          onPreviewSession={onPreviewSession}
          onOpenMention={onOpenMention}
          timestamp={standalone && idx === 0 ? timestamp : undefined}
        />
      ))}
    </>
  );
}
