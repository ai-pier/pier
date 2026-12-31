import {
  agentName,
  parsePromptEnvelopes,
  sessionSearchScopes,
  type ParsedSessionMention,
  type PeerMessageMeta,
  type Agent,
  type Detail,
  type Message,
  type Presentation,
  type Session,
  type SessionContentIndexStatus,
  type SessionContentMatch,
  type SessionContentMatchRange,
  type SessionList,
  type SessionSearchScope,
  type StepStatus,
} from './index.ts';
export {
  sessionSearchScopes,
  type SessionContentIndexStatus,
  type SessionContentMatch,
  type SessionContentMatchRange,
  type SessionSearchScope,
};
import { clipSummaryText, summaryExchange } from './exchange-summary.ts';
import {
  collaborationFilters,
  conversationLimits,
  type CollaborationFilter,
} from './mcp-contracts.ts';
export { collaborationFilters, conversationLimits, type CollaborationFilter };
import { selectLatestPlan, visibleAnswer } from './timeline.ts';

function bounded(value: number | undefined, defaultValue: number, maximum: number) {
  return value === undefined || !Number.isFinite(value)
    ? defaultValue
    : Math.min(maximum, Math.max(1, Math.trunc(value)));
}

export interface SessionMatches extends SessionList {
  totalMatches: number;
  omittedMatches: number;
  contentMatches?: SessionContentMatch[];
  contentIndex?: SessionContentIndexStatus;
}
export interface SessionMatchOptions {
  agent?: Agent;
  limit?: number;
  deviceId?: string;
  collaboration?: CollaborationFilter;
  center?: { id: string; name: string };
  after?: SessionMatchPosition;
}
export interface SessionMatchPosition {
  rank: number;
  updatedAt: string;
  id: string;
}
export interface WorkspaceDeviceSummary {
  id: string;
  name: string;
  role: 'center' | 'node';
  online: boolean;
  maintenance?: import('./maintenance.ts').DeviceMaintenance;
  sessionCount: number;
  creationAgents?: Agent[];
  creationAgentLabels?: Record<string, string>;
}
export interface WorkspaceDeviceInventory {
  workspaceId: string;
  devices: WorkspaceDeviceSummary[];
}
export interface WorkspaceSessionMatches extends SessionMatches {
  workspaceId: string;
  nextCursor?: string;
}
export type WorkspaceDiscovery<T> =
  | (T & { changed: true; revision: string })
  | { changed: false; revision: string };

const normalized = (s: string) => s.normalize('NFKC').trim().toLowerCase();
function matchRank(
  session: Session,
  query: string,
  terms: string[],
  center?: SessionMatchOptions['center'],
) {
  if (!query) return 0;
  const id = normalized(session.id),
    nativeId = normalized(session.nativeId);
  if (query === id || query === nativeId) return 0;
  const title = normalized(session.title),
    cwd = normalized(session.cwd);
  const project = cwd.split(/[/\\]/).filter(Boolean).at(-1) ?? '';
  if (query === title) return 1;
  if (query === project || query === cwd) return 2;
  if (title.includes(query)) return 3;
  if (cwd.includes(query) || nativeId.startsWith(query)) return 4;
  const device = session.device ?? center;
  const fields = [
    title,
    cwd,
    nativeId,
    id,
    normalized(agentName(session.agent, session.agentLabel)),
    ...(device ? [normalized(device.id), normalized(device.name)] : []),
  ];
  return terms.every((term) => fields.some((field) => field.includes(term))) ? 5 : undefined;
}

/** Discovery returns all matching identities up to the limit. A title or a query never becomes a send target. */
export function selectSessions(
  list: SessionList,
  query = '',
  options: SessionMatchOptions = {},
): SessionMatches {
  return selectSessionPage(list, query, options).matches;
}

function sortTime(value: string) {
  const time = Date.parse(value);
  return Number.isNaN(time) ? -Infinity : time;
}

function matchOrder(a: SessionMatchPosition, b: SessionMatchPosition) {
  return (
    a.rank - b.rank ||
    sortTime(b.updatedAt) - sortTime(a.updatedAt) ||
    a.id.localeCompare(b.id, 'en')
  );
}

export function selectSessionPage(
  list: SessionList,
  query = '',
  options: SessionMatchOptions = {},
) {
  const needle = normalized(query);
  const terms = needle.split(/\s+/);
  const matches: { session: Session; position: SessionMatchPosition }[] = [];
  for (const session of list.sessions) {
    if (options.agent && session.agent !== options.agent) continue;
    if (options.deviceId && (session.device?.id ?? options.center?.id) !== options.deviceId)
      continue;
    if (options.collaboration && Boolean(session.pierMcp) !== (options.collaboration === 'enabled'))
      continue;
    const rank = matchRank(session, needle, terms, options.center);
    if (rank !== undefined)
      matches.push({ session, position: { rank, id: session.id, updatedAt: session.updatedAt } });
  }
  matches.sort((a, b) => matchOrder(a.position, b.position));
  const limit = bounded(
    options.limit,
    conversationLimits.defaultMatches,
    conversationLimits.maxMatches,
  );
  const after = options.after;
  const available = after
    ? matches.filter((match) => matchOrder(match.position, after) > 0)
    : matches;
  const page = available.slice(0, limit);
  return {
    matches: {
      ...(list.machineId !== undefined && { machineId: list.machineId }),
      sessions: page.map(({ session }) => session),
      issues: list.issues.filter(
        (issue) =>
          (!options.agent || issue.agent === options.agent) &&
          (!options.deviceId || (issue.deviceId ?? options.center?.id) === options.deviceId),
      ),
      totalMatches: matches.length,
      omittedMatches: available.length - page.length,
    } satisfies SessionMatches,
    next: available.length > page.length ? page.at(-1)?.position : undefined,
  };
}

export interface ConversationMessage {
  id: string;
  role: Message['role'];
  kind: 'text' | NonNullable<Message['presentation']>['kind'];
  text: string;
  at?: string;
  phase?: Message['phase'];
  status?: StepStatus;
  truncated?: true;
  peer?: PeerMessageMeta;
  mentions?: ParsedSessionMention[];
  /** Optional source correlation identity exposed only to authorized non-share callers. */
  sourceMessageId?: string;
  /** Native input group identifier kept separate from Pier `operationId`. */
  nativeGroupId?: string;
  /** Proven Pier operation identifier exposed only to authorized non-share callers on user inputs. */
  operationId?: string;
  provisional?: true;
  provisionalFrom?: 'mid-message';
  /** The producer stopped streaming without confirming this output. */
  streamInterrupted?: true;
}

export interface SelectConversationOptions {
  /**
   * Preserve optional `sourceMessageId` / `nativeGroupId` / `operationId` on authorized views.
   * Defaults to `false` (fail-closed) so share views never leak operation identifiers.
   */
  includeSourceIdentity?: boolean;
}
export interface ConversationExchange {
  id: string;
  turnId?: string;
  /** Native turn status, shared by all user inputs that steered that turn. */
  turnStatus?: StepStatus | 'incomplete';
  messages: ConversationMessage[];
  /** Visible messages excluded by the size limits. Private and empty summaries are never candidates. */
  omittedMessages: number;
}
export interface Conversation {
  latestPlan?: Detail['latestPlan'];
  session: Detail['session'];
  access: Detail['access'];
  exchanges: ConversationExchange[];
  hasEarlier: boolean;
}

function formatQuestionsSummary(p: Extract<Presentation, { kind: 'questions' }>): string {
  if (!p.items.length) return p.status === 'skipped' ? '已跳过问题' : '已回答问题';
  return p.items
    .map((item) => {
      const answer =
        item.skipped || item.answers.length === 0
          ? '已跳过'
          : item.answers.join('；') + (item.writeIn ? '（自填）' : '');
      return `${item.question}\n答：${answer}`;
    })
    .join('\n\n');
}

function compactText(m: Message) {
  const p = m.presentation;
  switch (p?.kind) {
    case 'card':
      return p.card.summary;
    case 'questions':
      return formatQuestionsSummary(p);
    case 'tool':
      return p.name;
    case 'notice':
      return p.title;
    case 'visualization':
      return p.title;
    case 'attachment':
      return p.name || p.mediaType || '附件';
    case 'plan':
      return m.text.trim() || (p.steps?.length ? '计划（' + p.steps.length + ' 步）' : '计划');
    // Older items without a structured tool may carry the entire raw output in text.
    default:
      return m.role === 'tool' ? '工具记录' : m.text;
  }
}
function visible(m: Message) {
  const p = m.presentation;
  if (p?.kind === 'reasoning') return !p.redacted && !!m.text.trim();
  return !!(p || m.role === 'tool' || m.text.trim());
}

function compactExchange(
  { rows, turn, terminalNotice }: ReturnType<typeof summaryExchange>,
  active: boolean,
  includeSourceIdentity: boolean,
): ConversationExchange | undefined {
  const candidates = rows.filter(visible);
  if (!candidates.length) return;
  const answer = visibleAnswer(candidates);
  const answerSet = new Set(answer);
  const firstUser =
    candidates.find((m) => m.role === 'user' && !m.presentation) ??
    candidates.find((m) => m.role === 'user' && m.presentation?.kind !== 'questions');
  const primaryAnswer =
    answer.findLast((m) => !m.presentation && m.phase === 'final_answer') ??
    answer.findLast((m) => !m.presentation) ??
    answer.findLast(
      (m) => m.presentation?.kind !== 'notice' && m.presentation?.kind !== 'questions',
    ) ??
    answer.findLast((m) => m.presentation?.kind !== 'notice');
  const preferRecent = active && (!turn || turn.status === 'running' || turn.status === 'unknown');
  const latestProgress = preferRecent ? candidates.at(-1) : undefined;
  // Two 1,400-unit messages and one 320-unit notice fit before any optional progress.
  // Allocate once per source row, then emit in transcript order.
  const primary: Message[] = [],
    recent: Message[] = [],
    otherWords: Message[] = [],
    failures: Message[] = [],
    steps: Message[] = [];
  for (const m of candidates) {
    if (m === firstUser || m === primaryAnswer || m === terminalNotice) primary.push(m);
    else if (m === latestProgress) recent.push(m);
    else if (m.role === 'user' || answerSet.has(m) || m.phase === 'final_answer')
      otherWords.push(m);
    else if (m.presentation?.kind === 'tool' && m.presentation.status === 'failed')
      failures.push(m);
    else steps.push(m);
  }
  const selected = new Map<Message, ConversationMessage>();
  let remaining: number = conversationLimits.charactersPerExchange;
  for (const bucket of [
    primary,
    recent,
    preferRecent ? otherWords.reverse() : otherWords,
    failures.reverse(),
    steps.reverse(),
  ]) {
    for (const m of bucket) {
      if (selected.size >= conversationLimits.messagesPerExchange || remaining === 0) break;
      const p = m.presentation;
      const words =
        (!p && (m.role === 'user' || m.role === 'assistant')) || p?.kind === 'questions';
      const budget = Math.min(
        remaining,
        words ? conversationLimits.charactersPerMessage : conversationLimits.charactersPerStep,
      );
      const prompt = m.role === 'user' && !p ? parsePromptEnvelopes(m.text) : undefined;
      const source = prompt?.peer ? prompt.text : compactText(m);
      const text = clipSummaryText(source, budget);
      if (!text && source) continue;
      remaining -= text.length;
      selected.set(m, {
        id: m.id,
        role: m.role,
        kind: p?.kind ?? (m.role === 'tool' ? 'tool' : 'text'),
        ...(m.at && { at: m.at }),
        ...(m.phase && { phase: m.phase }),
        ...(m.provisional && { provisional: true as const }),
        ...(m.streamInterrupted && { streamInterrupted: true as const }),
        ...(m.provisionalFrom && { provisionalFrom: m.provisionalFrom }),
        ...(includeSourceIdentity && m.sourceMessageId && { sourceMessageId: m.sourceMessageId }),
        ...(includeSourceIdentity && m.nativeGroupId && { nativeGroupId: m.nativeGroupId }),
        ...(includeSourceIdentity &&
          m.role === 'user' &&
          m.operationId && { operationId: m.operationId }),
        ...((p?.kind === 'tool' || p?.kind === 'notice') && p.status && { status: p.status }),
        ...(prompt?.peer && {
          peer: prompt.peer,
          ...(prompt.mentions.length && { mentions: prompt.mentions }),
        }),
        text,
        ...(text.length < source.length && { truncated: true }),
      });
    }
  }
  return {
    id: candidates[0].id,
    ...(rows[0].turnId && { turnId: rows[0].turnId }),
    messages: candidates.flatMap((m) => selected.get(m) ?? []),
    omittedMessages: candidates.length - selected.size,
    ...(turn && { turnStatus: turn.status }),
  };
}

/** Read the last visual exchanges using the same native user/steer boundaries as the transcript. */
export function selectConversation(
  detail: Detail,
  turns: number = conversationLimits.defaultTurns,
  options?: SelectConversationOptions,
): Conversation {
  const limit = bounded(turns, conversationLimits.defaultTurns, conversationLimits.maxTurns);
  const includeSourceIdentity = options?.includeSourceIdentity === true;
  const exchanges: ConversationExchange[] = [];
  const state = detail.session.activity.state;
  const active = state === 'running' || state === 'waiting-input' || state === 'waiting-approval';
  let end = detail.messages.length;
  while (end > 0 && exchanges.length < limit) {
    const segment = summaryExchange(detail, end);
    const exchange = compactExchange(
      segment,
      active && end === detail.messages.length,
      includeSourceIdentity,
    );
    if (exchange) exchanges.push(exchange);
    end = segment.start;
  }
  const latestPlan = detail.latestPlan ?? selectLatestPlan(detail.messages);
  return {
    ...(latestPlan && { latestPlan }),
    session: detail.session,
    access: detail.access,
    exchanges: exchanges.reverse(),
    // A source window can omit earlier exchanges before this projection receives any messages.
    hasEarlier:
      Boolean(detail.history?.before) ||
      (end > 0 && detail.messages.some((m, i) => i < end && visible(m))),
  };
}
