import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  parseMatterCallbackEnvelope,
  parseMatterEnvelope,
  parseMentionEnvelope,
  type Message,
  type ParsedSessionMention,
} from '@ai-pier/core';
import { cardReply } from './rich-content/action.ts';
import { Disclosure } from './Steps.tsx';

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const time = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function Stamp({ at, pinned }: { at: string; pinned: boolean }) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return null;
  return (
    <time data-pinned={pinned || undefined} dateTime={at} title={dateTime.format(d)}>
      {time.format(d)}
    </time>
  );
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionTooltip(mention: ParsedSessionMention): string {
  const parts = [`提及会话：${mention.title}`];
  if (mention.deviceName) parts.push(`设备：${mention.deviceName}`);
  if (mention.agent) parts.push(`运行时：${mention.agent}`);
  return parts.join('\n');
}

function renderInlineMentions(
  body: string,
  mentions: readonly ParsedSessionMention[],
  onOpenMention?: (mention: ParsedSessionMention) => void,
): { nodes: ReactNode; matchedIds: Set<string> } {
  const matchedIds = new Set<string>();
  const named = mentions.filter((m) => m.title.trim().length > 0);
  if (!body || !named.length) return { nodes: body, matchedIds };

  // Sort longest title first so prefix overlaps resolve to the most specific title.
  const ordered = [...named].sort((a, b) => b.title.length - a.title.length);
  const byToken = new Map<string, ParsedSessionMention>();
  for (const item of ordered) {
    const token = '@' + item.title;
    if (!byToken.has(token)) byToken.set(token, item);
  }
  const pattern = new RegExp(ordered.map((item) => escapeRegex('@' + item.title)).join('|'), 'g');
  const parts: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = pattern.exec(body)) !== null) {
    if (match.index > cursor) {
      parts.push(body.slice(cursor, match.index));
    }
    const token = match[0];
    const target = byToken.get(token);
    if (target) {
      matchedIds.add(target.sessionId);
      const title = mentionTooltip(target);
      if (onOpenMention) {
        parts.push(
          <button
            key={`m-${idx++}`}
            type="button"
            className="flow-mention-inline is-interactive"
            data-testid="message-mention"
            data-session-id={target.sessionId}
            title={title}
            onClick={() => onOpenMention(target)}
          >
            <span>{token}</span>
          </button>,
        );
      } else {
        parts.push(
          <span
            key={`m-${idx++}`}
            className="flow-mention-inline"
            data-testid="message-mention"
            data-session-id={target.sessionId}
            title={title}
          >
            <span>{token}</span>
          </span>,
        );
      }
    } else {
      parts.push(token);
    }
    cursor = match.index + token.length;
  }
  if (cursor === 0) return { nodes: body, matchedIds };
  if (cursor < body.length) parts.push(body.slice(cursor));
  return {
    nodes: parts.map((node, i) => <Fragment key={i}>{node}</Fragment>),
    matchedIds,
  };
}

export function UserBubble({
  messages,
  attachments,
  mentions: explicitMentions,
  onOpenMention,
  pinnedTime = false,
}: {
  messages: readonly Message[];
  attachments?: ReactNode;
  mentions?: readonly ParsedSessionMention[];
  onOpenMention?(mention: ParsedSessionMention): void;
  pinnedTime?: boolean;
}) {
  const text = messages
    .filter((m) => !m.presentation)
    .map((m) => m.text)
    .join('\n');
  const card = cardReply(text);
  const rawBody = card?.text ?? text;
  const callbackParsed = parseMatterCallbackEnvelope(rawBody);
  const matterPass1 = parseMatterEnvelope(rawBody);
  const parsed = parseMentionEnvelope(matterPass1.text);
  const matterPass2 = matterPass1.matter
    ? { text: parsed.text, matter: matterPass1.matter }
    : parseMatterEnvelope(parsed.text);
  const body = callbackParsed.isCallback ? '' : matterPass2.text;
  const matterMeta = callbackParsed.isCallback ? undefined : matterPass2.matter;
  const mergedMentions: ParsedSessionMention[] = [];
  const seenIds = new Set<string>();
  for (const item of [...parsed.mentions, ...(explicitMentions ?? [])]) {
    if (!item.sessionId || seenIds.has(item.sessionId)) continue;
    seenIds.add(item.sessionId);
    mergedMentions.push(item);
  }
  const { nodes: renderedBody, matchedIds } = renderInlineMentions(
    body,
    mergedMentions,
    onOpenMention,
  );
  const trailingMentions = mergedMentions.filter((m) => !matchedIds.has(m.sessionId));

  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || (body.length <= 10 && !body.includes('\n'))) {
      setLong(false);
      return;
    }
    const measure = () => {
      const height = parseFloat(getComputedStyle(node).lineHeight);
      setLong(node.scrollHeight > height * 14.5);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [body]);
  const first = messages[0];
  return (
    <article
      className="flow-user"
      data-testid="message"
      data-role="user"
      data-message-id={first.id}
    >
      {callbackParsed.isCallback && (
        <Disclosure label={`事项自动回调 · ${callbackParsed.items.length} 条下级进展`}>
          <div className="flow-mention-bar" aria-label="回调涉及的子会话">
            {callbackParsed.items.map((item) => {
              const label = `${item.childTitle || item.childSessionId} · ${item.status}${item.rounds ? ` (${item.rounds})` : ''}`;
              return onOpenMention ? (
                <button
                  key={item.delegationId || item.childSessionId}
                  type="button"
                  className="flow-mention-chip is-interactive"
                  onClick={() =>
                    onOpenMention({
                      sessionId: item.childSessionId,
                      title: item.childTitle || item.childSessionId,
                    })
                  }
                >
                  <span className="flow-mention-chip-label">{label}</span>
                  {item.matterTitle && <small>{item.matterTitle}</small>}
                </button>
              ) : (
                <span key={item.delegationId || item.childSessionId} className="flow-mention-chip">
                  <span className="flow-mention-chip-label">{label}</span>
                  {item.matterTitle && <small>{item.matterTitle}</small>}
                </span>
              );
            })}
          </div>
        </Disclosure>
      )}
      {(body || trailingMentions.length > 0) && (
        <div className="flow-user-bubble">
          {body && (
            <div className="flow-user-words" data-folded={(long && !open) || undefined} ref={ref}>
              {renderedBody}
            </div>
          )}
          {trailingMentions.length > 0 && (
            <div className="flow-mention-bar" aria-label="提及的会话">
              {trailingMentions.map((m) => {
                const tooltip = mentionTooltip(m);
                const label = `@${m.title}`;
                return onOpenMention ? (
                  <button
                    key={m.sessionId}
                    type="button"
                    className="flow-mention-chip is-interactive"
                    data-testid="message-mention"
                    data-session-id={m.sessionId}
                    title={tooltip}
                    onClick={() => onOpenMention(m)}
                  >
                    <span className="flow-mention-chip-label">{label}</span>
                    {m.deviceName && <small>{m.deviceName}</small>}
                  </button>
                ) : (
                  <span
                    key={m.sessionId}
                    className="flow-mention-chip"
                    data-testid="message-mention"
                    data-session-id={m.sessionId}
                    title={tooltip}
                  >
                    <span className="flow-mention-chip-label">{label}</span>
                    {m.deviceName && <small>{m.deviceName}</small>}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
      {attachments}
      {card && (
        <Disclosure label="卡片回复记录">
          <p>
            {card.view} · {card.action}
          </p>
          {Object.entries(card.values).map(([k, v]) => (
            <p key={k}>
              {k}：{v}
            </p>
          ))}
        </Disclosure>
      )}
      <div className="flow-user-meta">
        {matterMeta && (
          <span className="flow-matter-tag" title={matterMeta.path ?? matterMeta.matterTitle}>
            事项 · {matterMeta.matterTitle}
            {matterMeta.role === 'coordinator' ? ' · 主控' : ''}
          </span>
        )}
        {long && (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {typeof document !== 'undefined' &&
            document.documentElement.lang.toLowerCase().startsWith('en')
              ? open
                ? 'Collapse'
                : 'Expand'
              : open
                ? '收起'
                : '展开'}
          </button>
        )}
        {first.at && <Stamp at={first.at} pinned={pinnedTime} />}
      </div>
    </article>
  );
}
