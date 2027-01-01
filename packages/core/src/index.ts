import type { Detail, NativeTransition, PierMcpAccess, Receipt } from './adapter.ts';
import type { ProviderWireApi, TrustDomain } from './providers.ts';
import type { ActivityWaitItem } from './waiting.ts';
import type { ActivityTransientNotice } from './activity-transient-notice.ts';
import type { SessionNativeGroup } from './native-groups.ts';
import type { SourceIssueSeverity } from './issues.ts';
import type { SessionTurnFailure, TurnFailureLink } from './turn-failure.ts';
export * from './error.ts';
export * from './send-in-progress.ts';
export * from './issues.ts';
export * from './runtime-errors.ts';
export * from './maintenance.ts';
export * from './peer-message.ts';
export * from './system-envelope.ts';
export * from './replies.ts';
export * from './attachments.ts';
export * from './tool-policy.ts';
export type {
  ResolveSessionInput,
  ResolveSessionResult,
  SessionResolveSyncMode,
} from './service-resolve.ts';
export * from './approval-display.ts';
export * from './execution-presets.ts';
export * from './waiting.ts';
export * from './queue.ts';
export * from './adapter.ts';
export * from './providers.ts';
export type * from './session-ownership.ts';
export * from './quota.ts';
export * from './quota-attribution.ts';
export * from './quota-binding.ts';
export * from './file-types.ts';
export * from './artifact-policy.ts';
export * from './file-link.ts';
export * from './native-groups.ts';
export * from './turn-failure.ts';
export * from './runtime-broker.ts';
export * from './device.ts';
export * from './routing-constants.ts';
export * from './cron-parser.ts';
export * from './cron-timezone.ts';
export * from './succession.ts';
export * from './topology.ts';
export * from './capabilities.ts';
export * from './activity-tool.ts';
export * from './activity-transient-notice.ts';
export * from './session-activity.ts';
export * from './session-metadata.ts';
export * from './session-read-state.ts';
export * from './session-prompts.ts';
export * from './session-search.ts';
export * from './session-groups.ts';
export * from './input-binding/index.ts';
export type Agent = string;
export { agentIdPattern } from './agent-id.ts';
export const sourceIdPattern = /^[a-z][a-z0-9-]{0,23}\.[a-f0-9]{24}$/;
export const localSessionIdPattern =
  /^[a-z][a-z0-9-]{0,23}\.[a-f0-9]{24}\.[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const legacyAgentNames: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
};
export function agentName(agent: Agent, label?: string): string {
  return label || (Object.hasOwn(legacyAgentNames, agent) ? legacyAgentNames[agent] : agent);
}
export interface RuntimeSource {
  id: Agent;
  label: string;
  canCreate: boolean;
  canListModels?: boolean;
  canFork?: boolean;
  /** True when the unambiguous creation binding supports Pier MCP injection. */
  supportsPierMcp?: boolean;
  supportedWireApis?: readonly ProviderWireApi[];
  /** Unique source binding ID when this agent has an unambiguous creation binding on the device. */
  sourceBindingId?: string;
  /** Workspace directory bound to this runtime when creation is restricted to a project subtree. */
  boundCwd?: string;
  /** Optional read-only trust domain boundary declared by this runtime. */
  readonly trustDomain?: TrustDomain;
}
export interface DirectoryEntry {
  path: string;
  name: string;
  isRepo?: boolean;
}
export interface DirectoryListing {
  home: string;
  current: string;
  parent?: string;
  entries: DirectoryEntry[];
  suggested?: DirectoryEntry[];
}
export type Access =
  | { mode: 'reply' }
  | {
      mode: 'read-only';
      reason: string;
      reasonCode?:
        | 'session_in_use'
        | 'share_read_only'
        | 'native_context_unavailable'
        | 'ownership_unavailable'
        | 'ownership_conflict'
        | 'identity_pending';
    };

/** Current execution as observed by the native source. Access to send is a separate capability. */
export interface Activity {
  state:
    | 'running'
    | 'waiting-approval'
    | 'waiting-input'
    | 'idle'
    | 'failed'
    | 'interrupted'
    | 'unknown';
  since?: string;
  /** Current native phase. Its clock may start later than the running turn. */
  focus?: { text: string; since?: string };
  /**
   * Sanitized active tool name while the session is running (max 64 chars).
   * Never includes tool arguments, file paths, or credentials.
   */
  activeTool?: string;
  /**
   * Outstanding subagents/background tasks/timers/threads. Unlike `state`, this
   * survives an idle main turn: the reply can be finished while a spawned actor
   * is still running. Empty/absent means nothing is being waited on.
   */
  waiting?: readonly ActivityWaitItem[];
  /** Number of durable messages currently queued or dispatching for this session (omitted when 0). */
  queuedCount?: number;
  /**
   * Non-blocking transient notice observed while `state === 'running'` (e.g. upstream retry).
   * Always omitted outside `running` state and cleared when normal output resumes.
   */
  transientNotice?: ActivityTransientNotice;
}
export type StepStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
export interface FileChange {
  path: string;
  kind?: string;
  diff?: string;
  movePath?: string;
  before?: string;
  after?: string;
}
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
/** A display fact. Executable components, credentials and authority to act belong to the host. */
export interface PierCardData {
  type: string;
  version: number;
  summary: string;
  data: JsonValue;
}
export interface ToolBodyRef {
  turnId: string;
  itemId: string;
  revision: string;
}
export interface ToolBody {
  command?: { text: string; title?: string };
  input?: unknown;
  output?: unknown;
  changes?: FileChange[];
}
export interface NativeToolBody {
  source: Pick<NativeSession, 'nativeId' | 'cwd'>;
  body: ToolBody;
}
export interface QuestionAnswerItem {
  question: string;
  answers: string[];
  /** True when the user entered a free-form answer rather than selecting a predefined option. */
  writeIn?: boolean;
  /** True when this specific question was skipped or left unanswered. */
  skipped?: boolean;
}
export type Presentation =
  | { kind: 'card'; card: PierCardData }
  | { kind: 'reasoning'; redacted?: boolean }
  | (ToolBody & {
      kind: 'tool';
      actionKind?: 'command' | 'read';
      readPath?: string;
      name: string;
      callId?: string;
      status: StepStatus;
      durationMs?: number;
      exitCode?: number;
      bodyRef?: ToolBodyRef;
    })
  | { kind: 'plan'; steps?: { text: string; status: string }[] }
  | {
      kind: 'questions';
      items: QuestionAnswerItem[];
      status?: 'answered' | 'skipped';
    }
  | {
      kind: 'attachment';
      mediaType?: string;
      name?: string;
      url?: string;
      imageKey?: string;
      /** Durable 64-hex controlled asset key independent of mutable turn IDs. */
      assetId?: string;
      imageSource?: 'input' | 'viewed' | 'generated';
    }
  | { kind: 'visualization'; htmlKey: string; mode: 'regular' | 'wide'; title: string }
  | {
      kind: 'notice';
      title: string;
      status?: StepStatus;
      detail?: unknown;
      links?: TurnFailureLink[];
    };

export interface NativeSession {
  activity?: Activity;
  nativeId: string;
  title: string;
  cwd: string;
  updatedAt: string;
  /**
   * Stable timestamp of the latest user-initiated turn (equivalent to Codex's `recency_at`).
   * Advances only when a new turn begins — never while an agent runs tools, streams replies,
   * or finishes a turn. Consumers fall back to `updatedAt` when absent.
   */
  recencyAt?: string;
  nativeGroups?: readonly SessionNativeGroup[];
}

export function sessionRecencyAt(session: Pick<NativeSession, 'recencyAt' | 'updatedAt'>): string {
  return session.recencyAt || session.updatedAt || '';
}

export function compareIsoTimestamps(a?: string, b?: string): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (!Number.isNaN(pa) && !Number.isNaN(pb) && pa !== pb) {
    return pa < pb ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
export const sessionVisibilities = ['normal', 'hidden'] as const;
export type SessionVisibility = (typeof sessionVisibilities)[number];
/** Source-owned IDs keep their original spelling, including identifiers from existing links. */
export const nativeIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
export const sessionTitleLimits = {
  maxChars: 160,
} as const;
export interface SessionRenameResult {
  sessionId: string;
  title: string;
  customTitle: string | null;
}
export interface SessionArchiveResult {
  sessionId: string;
  archived: boolean;
}
export interface Session extends NativeSession {
  /** User-defined display title override; absent when using the native runtime title. */
  customTitle?: string;
  /** Whether the current Pier principal archived this session in the sidebar (host-side only; never touches native transcripts). */
  archived?: boolean;
  /** Pier tool access saved by this session's owning runtime. */
  pierMcp?: PierMcpAccess;
  /** Bound proxy provider profile ID; absent means native runtime default. */
  provider?: string;
  /** Session visibility in default catalog listings (`'hidden'` is omitted unless `includeHidden=true`). */
  visibility?: SessionVisibility;
  /** Marks a temporary/ephemeral session (e.g., an exploratory read-only fork). */
  ephemeral?: boolean;
  /** Server-enforced immutable permission mode ceiling when locked. */
  maxPermissionMode?: string;
  /** Remote node identity; absent for the local device. */
  device?: {
    id: string;
    name: string;
    online: boolean;
    maintenance?: import('./maintenance.ts').DeviceMaintenance;
    lastSeen?: string;
    sourceUnavailable?: boolean;
  };
  activity: Activity;
  /** Structured failure fact derived from the latest failed turn outcome, when applicable. */
  lastFailure?: SessionTurnFailure;
  /** ISO timestamp of the latest observed `turn.completed` event for this session. */
  lastCompletedAt?: string;
  /** Last known model identifier selected for this session, when observed by the host. */
  model?: string;
  /** Last known reasoning effort selected for this session, when observed by the host. */
  effort?: string;
  /** Last known service tier (e.g. Fast Mode) selected for this session, when observed by the host. */
  serviceTier?: string;
  id: string;
  agent: Agent;
  agentLabel?: string;
}
export interface TurnSummary {
  /** Present for input-scoped streams. Only ordered native item identities prove a binding. */
  liveInputs?: { itemId: string; inputId: string }[];
  id: string;
  status: StepStatus | 'incomplete';
  /** Source-provided revision of the transcript before this turn, when the source can verify it. */
  previousRevision?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}
export interface Message {
  /** Set only by an adapter for a completed, identifiable native compaction. */
  contextCompacted?: boolean;
  completedAt?: string;
  sourceMessageId?: string;
  /** Native-assigned input group identity kept distinct from Pier `operationId`. */
  nativeGroupId?: string;
  /** Causally proven Pier operation/request identity for a user input group. */
  operationId?: string;
  /** Native completion phase, never a text-importance or disclosure hint. Missing phase stays unknown. */
  phase?: 'commentary' | 'final_answer';
  turnId?: string;
  nativeType?: string;
  presentation?: Presentation;
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  at?: string;
  /** Source-produced incremental text not yet reconciled with native history. */
  provisional?: boolean;
  /** The subscription began after this native item had started. */
  provisionalFrom?: 'mid-message';
  /** The producer stopped streaming without confirming this output. */
  streamInterrupted?: true;
}
export interface LiveVersion {
  epoch: string;
  sequence: number;
}
/** Text received from a native stream, anchored to a turn or a persisted user submission. */
export interface LiveMessage {
  id: string;
  turnId: string;
  anchor: 'turn' | 'submission';
  /** Exact user sourceMessageId observed before this item within its native turn. */
  inputId?: string;
  sourceMessageId?: string;
  text: string;
  at: string;
  phase?: Message['phase'];
  provisionalFrom?: 'mid-message';
  /** The producer stopped streaming without confirming this output. */
  streamInterrupted?: true;
}
export interface LiveConversation {
  sessionId: string;
  version: LiveVersion;
  messages: LiveMessage[];
}
/** A provisional submission is reconciled only by the source's exact message identity. */
export function submissionObserved(messages: readonly Message[], requestId: string): boolean {
  return messages.some((message) => matchesSubmission(message, requestId));
}
function matchesSubmission(message: Message, requestId: string) {
  return (
    message.role === 'user' &&
    !message.provisional &&
    (message.sourceMessageId === requestId || message.operationId === requestId)
  );
}

/** Read the acknowledged input and progress after it from the same transcript snapshot. */
export function submissionProgress(
  { messages, turns }: Pick<Detail, 'messages' | 'turns'>,
  requestId: string,
) {
  const index = messages.findLastIndex((message) => matchesSubmission(message, requestId));
  if (index < 0) return;
  const input = messages[index];
  const turn =
    input.turnId === undefined ? undefined : turns?.find(({ id }) => id === input.turnId);
  if (turn && turn.status !== 'running' && turn.status !== 'unknown')
    return { at: input.at, awaitingReply: false };
  // Assistant/tool output or a newer input ends this submission's waiting phase.
  for (let i = index + 1; i < messages.length; i++) {
    const message = messages[i];
    if (
      message.role !== 'system' ||
      (input.turnId && message.turnId && message.turnId !== input.turnId)
    )
      return { at: input.at, awaitingReply: false };
  }
  return { at: input.at, awaitingReply: true };
}
export type EventKind =
  | NativeTransition['type']
  | 'turn.preparing'
  | 'turn.waiting'
  | 'session.discovered'
  | 'session.updated'
  | 'session.capabilities'
  | 'session.activity'
  | 'session.failed'
  | 'session.removed'
  | 'session.read_cursors.updated'
  | 'attention.changed'
  | 'session.queue.changed'
  | 'transcript.changed'
  | 'message.added'
  | 'message.started'
  | 'message.delta'
  | 'message.progress'
  | 'message.completed'
  | 'message.failed'
  | 'message.updated'
  | 'message.removed'
  | 'approval.requested'
  | 'approval.updated'
  | 'approval.resolved'
  | 'tool.started'
  | 'context.compacted'
  | 'tool.completed'
  | 'tool.failed'
  | 'tool.interrupted'
  | 'tool.updated'
  | 'quota.channel_exhausted'
  | 'quota.channel_recovered'
  | 'session_group.updated'
  | 'session_group.deleted'
  | `plugin.${string}`;

/** A source observation. Only durable observations have a replay cursor. */
export interface PierObservation {
  cursor?: number;
  eventId?: string;
  type: EventKind;
  sessionId: string;
  observedAt?: string;
  source: 'snapshot' | 'native' | 'plugin';
  pluginId?: string;
  resourceId?: string;
  ownerId?: string;
  payload?: Record<string, unknown>;
  turnId?: string;
  itemId?: string;
  /** Submission owning an adapter stream, independent of any native turn ID. */
  requestId?: string;
  /** The input dependency first observed for a streaming native item. */
  inputId?: string;
  activity?: Activity;
  previousState?: Activity['state'];
  lastFailure?: SessionTurnFailure;
  messageId?: string;
  sourceMessageId?: string;
  nativeType?: string;
  tool?: { name: string; callId?: string; status: StepStatus };
}

/** Durable observation published by the local pier journal. */
export interface PierEvent extends PierObservation {
  cursor: number;
  agent: Agent;
  observedAt: string;
}

export function isPierTurnTerminal(type: EventKind): boolean {
  return type === 'turn.completed' || type === 'turn.failed' || type === 'turn.interrupted';
}
export {
  extractMentionDigest,
  formatMentionEnvelope,
  parseMentionEnvelope,
  parsePromptEnvelopes,
  resolveMentionSummaryNeed,
  sessionMentionLimits,
  sessionMentionModes,
  shouldAutoSummarizeMention,
  type ParsedSessionMention,
  type ResolvedSessionMention,
  type SessionMention,
  type SessionMentionMode,
} from './mentions.ts';

export {
  FAILED_ATTENTION_WINDOW_MS,
  attentionEventStamp,
  canArchiveSession,
  computeSessionAttention,
  failedAttentionExpiresAtMs,
  isAttentionSession,
  isDismissibleAttention,
  isEffectiveAttentionSession,
  isEffectivelyArchivedSession,
  isRecentFailedSession,
  isSessionAttentionDismissed,
  nextAttentionExpiryMs,
  sortAttentionItems,
  summarizeSessionTriage,
  type AttentionItem,
  type AttentionReason,
  type AttentionSeverity,
  type AttentionSnapshot,
  type ComputeSessionAttentionOptions,
  type EffectiveAttentionOptions,
  type SessionTriageSummary,
} from './attention.ts';

export interface SourceIssue {
  agent: Agent;
  code: string;
  message: string;
  deviceId?: string;
  /**
   * `warning` marks an optional capability gap (e.g. CLI not installed) that
   * must stay out of the blocking sidebar alert. Absent means `error` for
   * backward compatibility with older nodes.
   */
  severity?: SourceIssueSeverity;
}
export interface SessionList {
  machineId?: string;
  /**
   * `stale` means the served snapshot is the last durable catalog because the
   * requested fresh generation did not finish in time. It is still usable and
   * must not be presented as a total initialization failure.
   */
  catalog?: {
    revision: number;
    observedAt?: string;
    reconciledAt?: string;
    refreshState?: 'fresh' | 'stale';
  };
  sessions: Session[];
  issues: SourceIssue[];
}

/** Local dispatch journal. A completed row means the native adapter acknowledged delivery. */
export interface Operation {
  requestId: string;
  sessionId: string;
  cwd: string;
  kind: 'message' | 'approval' | 'question' | 'interrupt' | 'fork';
  recordedAt: string;
  state: 'submitted' | 'completed' | 'failed' | 'unknown';
  receipt?: Receipt;
  binding?: import('./input-binding/contract.ts').InputBindingSummary;
  error?: {
    code: string;
    message: string;
    status: number;
    details?: unknown;
  };
}

export * from './session-share.ts';
export * from './scoped-share.ts';
export * from './scoped-projection.ts';
export * from './scoped-runtime.ts';
export * from './catalog-delta.ts';

export { sessionWaitTargets, type SessionWaitUntil } from './mcp-contracts.ts';

export interface SessionWaitResult {
  sessionId: string;
  matched: boolean;
  timedOut: boolean;
  reason?: string;
  activity: Activity;
  cursor: number;
}

export interface SessionStatusSummary {
  sessionId: string;
  found: boolean;
  archived?: boolean;
  title?: string;
  agent?: Agent;
  cwd?: string;
  updatedAt?: string;
  activity?: Activity;
  lastFailure?: SessionTurnFailure;
  visibility?: SessionVisibility;
  ephemeral?: boolean;
  maxPermissionMode?: string;
  device?: {
    id: string;
    name: string;
    online: boolean;
    maintenance?: import('./maintenance.ts').DeviceMaintenance;
    platform?: string;
  };
}
