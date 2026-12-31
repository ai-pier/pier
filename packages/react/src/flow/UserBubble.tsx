import { PeerBadge } from './PeerBadge.tsx';
import {
  createContext,
  Fragment,
  isValidElement,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { BubblePresentation } from '@ai-pier/core/plugin';
import { parsePromptEnvelopes, type Message, type ParsedSessionMention } from '@ai-pier/core';
import { HighlightedCode } from './HighlightedCode.tsx';
import { markdownTableComponents } from './MarkdownTable.tsx';
import { BubbleTransformer, UserBubbleMarkdown } from './bubble-context.ts';
import { remarkSafeHtml } from './rich-content/safe-html.ts';
import { cardReply } from './rich-content/action.ts';
import { Disclosure } from './Steps.tsx';
import { isInteractiveTarget, useLongPress } from './useLongPress.ts';
import { webLink } from './view-data.ts';
import { parseWorkspaceSessionLink, SessionLinkChip, SessionLinkHandler } from './SessionLink.tsx';

export { BubbleTransformer, UserBubbleMarkdown };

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

interface MentionMatcher {
  byToken: ReadonlyMap<string, ParsedSessionMention>;
  source: string;
}

function buildMentionMatcher(mentions: readonly ParsedSessionMention[]): MentionMatcher | null {
  const named = mentions.filter((m) => m.title.trim().length > 0);
  if (!named.length) return null;
  // Sort longest title first so prefix overlaps resolve to the most specific title.
  const ordered = [...named].sort((a, b) => b.title.length - a.title.length);
  const byToken = new Map<string, ParsedSessionMention>();
  const tokens: string[] = [];
  for (const item of ordered) {
    const token = '@' + item.title;
    if (!byToken.has(token)) {
      byToken.set(token, item);
      tokens.push(escapeRegex(token));
    }
  }
  return { byToken, source: tokens.join('|') };
}

function renderMentionNode(
  target: ParsedSessionMention,
  token: string,
  key: string | undefined,
  onOpenMention?: (mention: ParsedSessionMention) => void,
): ReactNode {
  const title = mentionTooltip(target);
  if (onOpenMention) {
    return (
      <button
        key={key}
        type="button"
        className="flow-mention-inline is-interactive"
        data-testid="message-mention"
        data-session-id={target.sessionId}
        title={title}
        onClick={() => onOpenMention(target)}
      >
        <span>{token}</span>
      </button>
    );
  }
  return (
    <span
      key={key}
      className="flow-mention-inline"
      data-testid="message-mention"
      data-session-id={target.sessionId}
      title={title}
    >
      <span>{token}</span>
    </span>
  );
}

function renderInlineMentions(
  body: string,
  matcher: MentionMatcher | null,
  onOpenMention?: (mention: ParsedSessionMention) => void,
): { nodes: ReactNode; matchedIds: Set<string> } {
  const matchedIds = new Set<string>();
  if (!body || !matcher) return { nodes: body, matchedIds };

  const pattern = new RegExp(matcher.source, 'g');
  const parts: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = pattern.exec(body)) !== null) {
    if (match.index > cursor) {
      parts.push(body.slice(cursor, match.index));
    }
    const token = match[0];
    const target = matcher.byToken.get(token);
    if (target) {
      matchedIds.add(target.sessionId);
      parts.push(renderMentionNode(target, token, `m-${idx++}`, onOpenMention));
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

interface MdastNode {
  type: string;
  value?: string;
  data?: {
    hName?: string;
    hProperties?: Record<string, string>;
  };
  children?: MdastNode[];
}

const skipMentionParents = new Set(['code', 'inlineCode', 'link', 'linkReference', 'html']);
const skipBreakParents = new Set(['code', 'inlineCode', 'html']);

function createRemarkUserMentions(matcher: MentionMatcher | null, matchedIds: Set<string>) {
  return () => (tree: MdastNode) => {
    if (!matcher) return;
    const walk = (node: MdastNode) => {
      if (!Array.isArray(node.children) || skipMentionParents.has(node.type)) return;
      const nextChildren: MdastNode[] = [];
      let changed = false;
      for (const child of node.children) {
        if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('@')) {
          const pattern = new RegExp(matcher.source, 'g');
          const text = child.value;
          let cursor = 0;
          let match: RegExpExecArray | null;
          let matchedAny = false;
          while ((match = pattern.exec(text)) !== null) {
            const token = match[0];
            const target = matcher.byToken.get(token);
            if (!target) continue;
            matchedIds.add(target.sessionId);
            matchedAny = true;
            if (match.index > cursor) {
              nextChildren.push({ type: 'text', value: text.slice(cursor, match.index) });
            }
            nextChildren.push({
              type: 'pierMention',
              data: {
                hName: 'pier-mention',
                hProperties: { dataMentionToken: token },
              },
              children: [{ type: 'text', value: token }],
            });
            cursor = match.index + token.length;
          }
          if (matchedAny) {
            if (cursor < text.length) {
              nextChildren.push({ type: 'text', value: text.slice(cursor) });
            }
            changed = true;
            continue;
          }
        }
        walk(child);
        nextChildren.push(child);
      }
      if (changed) node.children = nextChildren;
    };
    walk(tree);
  };
}

function remarkSoftBreaks() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (!Array.isArray(node.children) || skipBreakParents.has(node.type)) return;
      const nextChildren: MdastNode[] = [];
      let changed = false;
      for (const child of node.children) {
        if (
          child.type === 'text' &&
          typeof child.value === 'string' &&
          child.value.includes('\n')
        ) {
          const segments = child.value.split(/\r?\n/);
          for (let i = 0; i < segments.length; i++) {
            if (segments[i]) nextChildren.push({ type: 'text', value: segments[i] });
            if (i < segments.length - 1) nextChildren.push({ type: 'break' });
          }
          changed = true;
          continue;
        }
        walk(child);
        nextChildren.push(child);
      }
      if (changed) node.children = nextChildren;
    };
    walk(tree);
  };
}

function UserCodeBlock({ children }: { children?: ReactNode }) {
  if (
    !isValidElement<{ children?: unknown; className?: string }>(children) ||
    typeof children.props.children !== 'string'
  ) {
    return <pre>{children}</pre>;
  }
  const code = children.props.children.replace(/\n$/, '');
  const language =
    children.props.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1]?.toLowerCase() || '';
  return (
    <div className="flow-user-code">
      {language && <span className="flow-user-code-lang">{language}</span>}
      <pre>
        <HighlightedCode language={language} code={code} settled />
      </pre>
    </div>
  );
}

function UserMarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const onPreviewSession = useContext(SessionLinkHandler);
  const sessionId = parseWorkspaceSessionLink(href);
  if (sessionId && onPreviewSession) {
    return (
      <SessionLinkChip sessionId={sessionId} onPreview={onPreviewSession}>
        {children}
      </SessionLinkChip>
    );
  }
  const external = webLink(href);
  if (external) {
    return (
      <a href={external} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  return <span>{children}</span>;
}

function UserMarkdownImage({ alt, src }: { alt?: string; src?: string }) {
  const external = webLink(src);
  if (external) {
    return (
      <span className="flow-recorded-image">
        <a href={external} target="_blank" rel="noopener noreferrer">
          查看图片{alt ? ' · ' + alt : ''}
        </a>
      </span>
    );
  }
  return <span className="flow-recorded-image">{'［图片' + (alt ? ' · ' + alt : '') + '］'}</span>;
}

interface UserMentionContextValue {
  matcher: MentionMatcher | null;
  onOpenMention?: (mention: ParsedSessionMention) => void;
}

const UserMentionContext = createContext<UserMentionContextValue>({ matcher: null });

function UserMarkdownMention({
  'data-mention-token': dataToken,
  children,
}: {
  'data-mention-token'?: string;
  children?: ReactNode;
}) {
  const { matcher, onOpenMention } = useContext(UserMentionContext);
  const token = dataToken || (typeof children === 'string' ? children : '');
  const target = token ? matcher?.byToken.get(token) : undefined;
  if (!target) return <span>{children}</span>;
  return renderMentionNode(target, token, undefined, onOpenMention);
}

type UserMarkdownComponents = Components & {
  'pier-mention'?: typeof UserMarkdownMention;
};

const userMarkdownComponents: UserMarkdownComponents = {
  pre: UserCodeBlock,
  a: UserMarkdownLink,
  img: UserMarkdownImage,
  ...markdownTableComponents,
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled />,
  'pier-mention': UserMarkdownMention,
};

export function UserBubble({
  messages,
  attachments,
  mentions: explicitMentions,
  onPreviewSession,
  onOpenMention,
  pinnedTime = false,
  actionSlot,
  onLongPress,
  selectableMessage = false,
  multiSelectActive = false,
  multiSelected = false,
  selectControl,
  onToggleMultiSelect,
}: {
  messages: readonly Message[];
  attachments?: ReactNode;
  mentions?: readonly ParsedSessionMention[];
  onPreviewSession?(sessionId: string): void;
  onOpenMention?(mention: ParsedSessionMention): void;
  pinnedTime?: boolean;
  actionSlot?: ReactNode;
  onLongPress?(): void;
  selectableMessage?: boolean;
  multiSelectActive?: boolean;
  multiSelected?: boolean;
  selectControl?: ReactNode;
  onToggleMultiSelect?(): void;
}) {
  const markdownEnabled = useContext(UserBubbleMarkdown);
  const text = messages
    .filter((m) => !m.presentation)
    .map((m) => m.text)
    .join('\n');
  const card = cardReply(text);
  const rawBody = card?.text ?? text;
  const transform = useContext(BubbleTransformer);
  const transformed = transform(rawBody);
  const parsed = parsePromptEnvelopes(transformed.text);
  const inner = parsed.text === transformed.text ? undefined : transform(parsed.text);
  const body = inner?.text ?? parsed.text;
  const pills = [...(transformed.pills ?? []), ...(inner?.pills ?? [])];
  const mergedMentions: ParsedSessionMention[] = [];
  const seenIds = new Set<string>();
  for (const item of [...parsed.mentions, ...(explicitMentions ?? [])]) {
    if (!item.sessionId || seenIds.has(item.sessionId)) continue;
    seenIds.add(item.sessionId);
    mergedMentions.push(item);
  }

  const mentionKey = mergedMentions.map((m) => `${m.sessionId}\0${m.title}`).join('\n');
  const matcher = useMemo(() => buildMentionMatcher(mergedMentions), [mentionKey]);

  const mentionContext = useMemo(() => ({ matcher, onOpenMention }), [matcher, onOpenMention]);

  const markdownResult = useMemo(() => {
    if (!markdownEnabled) return null;
    const matchedIds = new Set<string>();
    const element = Markdown({
      children: body,
      components: userMarkdownComponents as Components,
      remarkPlugins: [
        remarkGfm,
        remarkSafeHtml,
        createRemarkUserMentions(matcher, matchedIds),
        remarkSoftBreaks,
      ],
      urlTransform: defaultUrlTransform,
    });
    return { element, matchedIds };
  }, [markdownEnabled, body, matcher]);

  const plainResult = useMemo(
    () => (markdownEnabled ? null : renderInlineMentions(body, matcher, onOpenMention)),
    [markdownEnabled, body, matcher, onOpenMention],
  );

  const matchedIds = markdownEnabled
    ? (markdownResult?.matchedIds ?? new Set<string>())
    : (plainResult?.matchedIds ?? new Set<string>());

  const inheritedPreviewSession = useContext(SessionLinkHandler);
  const effectivePreviewSession = onPreviewSession ?? inheritedPreviewSession;
  const renderedBody: ReactNode = markdownEnabled ? (
    <SessionLinkHandler.Provider value={effectivePreviewSession}>
      <UserMentionContext.Provider value={mentionContext}>
        {markdownResult?.element}
      </UserMentionContext.Provider>
    </SessionLinkHandler.Provider>
  ) : (
    plainResult?.nodes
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
  }, [body, markdownEnabled]);

  const longPress = useLongPress({
    enabled: Boolean(onLongPress),
    onLongPress: () => onLongPress?.(),
  });

  const first = messages[0];
  return (
    <article
      className={
        'flow-user' +
        (multiSelectActive ? ' is-multiselect' : '') +
        (multiSelected ? ' is-selected' : '')
      }
      data-testid="message"
      data-role="user"
      data-message-id={first.id}
      data-selectable-message={selectableMessage ? 'true' : undefined}
      data-selected={multiSelected ? 'true' : undefined}
      onClick={
        multiSelectActive && onToggleMultiSelect
          ? (event) => {
              if (isInteractiveTarget(event.target)) return;
              onToggleMultiSelect();
            }
          : undefined
      }
      {...longPress}
    >
      {selectControl}
      {(parsed.peer || body || trailingMentions.length > 0) && (
        <div className="flow-user-bubble">
          {parsed.peer && (
            <PeerBadge
              peer={parsed.peer}
              onPreviewSession={onPreviewSession}
              onOpenMention={onOpenMention}
            />
          )}
          {body && (
            <div
              className={'flow-user-words' + (markdownEnabled ? ' is-markdown' : '')}
              data-folded={(long && !open) || undefined}
              data-markdown={markdownEnabled ? 'true' : undefined}
              ref={ref}
            >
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
      <div
        className="flow-user-meta"
        data-pills-only={
          pills.length > 0 &&
          !body &&
          !parsed.peer &&
          trailingMentions.length === 0 &&
          !attachments &&
          !card
            ? 'true'
            : undefined
        }
      >
        {pills.map(({ label, title, tone, sessionId }, index) =>
          sessionId && onOpenMention ? (
            <button
              key={index}
              type="button"
              className="flow-mention-chip is-interactive"
              title={title ? `${title}\n${label}` : label}
              onClick={() => onOpenMention({ sessionId, title: label })}
            >
              <span className="flow-mention-chip-label">{label}</span>
            </button>
          ) : (
            <span key={index} data-tone={tone} className="flow-plugin-tag" title={title || label}>
              {label}
            </span>
          ),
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
      {actionSlot}
    </article>
  );
}
