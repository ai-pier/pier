export type Agent = string;
export const agentIdPattern = /^[a-z][a-z0-9-]{0,23}$/;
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
  canFork?: boolean;
  supportedWireApis?: readonly ProviderWireApi[];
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
  | { mode: 'read-only'; reason: string; reasonCode?: 'session_in_use' };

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
      kind: 'attachment';
      mediaType?: string;
      name?: string;
      url?: string;
      imageKey?: string;
      imageSource?: 'input' | 'viewed' | 'generated';
    }
  | { kind: 'visualization'; htmlKey: string; mode: 'regular' | 'wide'; title: string }
  | { kind: 'notice'; title: string; status?: StepStatus; detail?: unknown };

export interface NativeSession {
  activity?: Activity;
  nativeId: string;
  title: string;
  cwd: string;
  updatedAt: string;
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
    lastSeen?: string;
    sourceUnavailable?: boolean;
  };
  activity: Activity;
  id: string;
  agent: Agent;
  agentLabel?: string;
}
export interface TurnSummary {
  id: string;
  status: StepStatus | 'incomplete';
  /** Source-provided revision of the transcript before this turn, when the source can verify it. */
  previousRevision?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}
export interface Message {
  completedAt?: string;
  sourceMessageId?: string;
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
  sourceMessageId?: string;
  text: string;
  at: string;
  phase?: Message['phase'];
  provisionalFrom?: 'mid-message';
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
  return message.role === 'user' && message.sourceMessageId === requestId;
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
export type Decision = 'accept' | 'decline';
export interface Approval {
  key: string;
  title: string;
  description: string;
  choices: Decision[];
}
export interface Question {
  id: string;
  title: string;
  options?: { label: string; value: string; description?: string }[];
  allowCustom: boolean;
  /** Native field for a write-in when it differs from the choice field. */
  customId?: string;
  multiple?: boolean;
  /** Questions are required unless the source explicitly marks them optional. */
  required?: boolean;
}
export interface PendingQuestion {
  /** Opaque identity of the live request, including its source turn and questions. */
  key: string;
  turnId: string;
  blocking: boolean;
  skip: 'local' | 'decline' | 'none';
  questions: Question[];
}
export type QuestionResponse =
  | { key: string; action: 'submit'; answers: Record<string, string[]> }
  | { key: string; action: 'skip' };

/** Validate against the originating adapter's current request immediately before delivery. */
export function validateQuestionResponse(
  pending: PendingQuestion | undefined,
  response: QuestionResponse,
): PendingQuestion {
  if (!pending || pending.key !== response.key)
    throw new PierError('question_stale', '问题已失效或已在其他客户端回答。', 409);
  if (response.action === 'skip') {
    if (pending.skip !== 'decline')
      throw new PierError('invalid_request', '此问题不支持向原会话提交跳过操作。', 400);
    return pending;
  }
  const answers = new Map(Object.entries(response.answers));
  if (!answers.size || [...answers.values()].some((values) => !values.length))
    throw new PierError('invalid_request', '请填写回答。', 400);
  for (const q of pending.questions) {
    const values = answers.get(q.id) ?? [];
    const custom = q.customId ? (answers.get(q.customId) ?? []) : [];
    const count = values.length + custom.length;
    const freeText = q.allowCustom && !q.customId;
    if (
      (!count && q.required !== false) ||
      (!q.multiple && count > 1) ||
      custom.length > 1 ||
      custom.some((v) => !q.allowCustom || !v.trim()) ||
      new Set(values).size !== values.length ||
      values.some((v) => !v.trim() || (!freeText && !q.options?.some((o) => o.value === v)))
    )
      throw new PierError('invalid_request', '请按问题要求填写回答。', 400);
    answers.delete(q.id);
    if (q.customId) answers.delete(q.customId);
  }
  if (answers.size) throw new PierError('invalid_request', '回答包含未知的问题。', 400);
  return pending;
}
export interface ReplyImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  data: string;
}
export interface ReplySettings {
  model?: string;
  effort?: string;
  permissionMode?: string;
  /** Model provider profile ID ('native' or a configured proxy gateway ID). */
  provider?: string;
}
export interface PermissionMode {
  id: string;
  label: string;
  description: string;
  isDefault?: boolean;
  requiresConfirmation?: boolean;
}
export type PermissionSemanticTier = 'full' | 'auto' | 'plan' | 'ask' | 'deny';
const permissionSemanticTiers: Readonly<Record<PermissionSemanticTier, readonly string[]>> = {
  full: ['full-access', 'bypassPermissions', 'turbo', 'danger-full-access'],
  auto: ['auto-review', 'auto', 'acceptEdits', 'accept-edits'],
  plan: ['plan', 'read-only'],
  ask: ['ask-user', 'default', 'manual', 'ask'],
  deny: ['dontAsk'],
};
const permissionTierPrivilegeRank: Readonly<Record<PermissionSemanticTier, number>> = {
  plan: 0,
  deny: 0,
  ask: 1,
  auto: 2,
  full: 3,
};
export function permissionSemanticTier(
  mode: string | undefined,
): PermissionSemanticTier | undefined {
  const normalized = mode?.trim();
  if (!normalized) return undefined;
  for (const [tier, ids] of Object.entries(permissionSemanticTiers) as Array<
    [PermissionSemanticTier, readonly string[]]
  >) {
    if (ids.includes(normalized)) return tier;
  }
  return undefined;
}
/**
 * Return the semantic privilege rank for a permission mode:
 * `0` = read-only (`read-only` / `plan` / `dontAsk`), `1` = `ask`, `2` = `auto`, `3` = `full-access`.
 * Unknown modes return `undefined` so ceiling checks fail closed.
 */
export function permissionPrivilegeRank(mode: string | undefined): number | undefined {
  const tier = permissionSemanticTier(mode);
  return tier ? permissionTierPrivilegeRank[tier] : undefined;
}
/** True when `mode` belongs to the lowest read-only privilege tier (`read-only` / `plan` / `dontAsk`). */
export function isReadOnlyPermissionMode(mode: string | undefined): boolean {
  return permissionPrivilegeRank(mode) === 0;
}
/**
 * Check whether `requestedMode` does not exceed an immutable `maxPermissionMode` ceiling.
 * Fails closed: unrecognized modes are rejected unless identical to `maxPermissionMode`.
 */
export function isPermissionModeWithinCeiling(
  requestedMode: string | undefined,
  maxPermissionMode: string,
): boolean {
  const max = maxPermissionMode.trim();
  const req = requestedMode?.trim();
  if (!max || !req) return false;
  if (req === max) return true;
  const maxRank = permissionPrivilegeRank(max);
  const reqRank = permissionPrivilegeRank(req);
  if (maxRank === undefined || reqRank === undefined) return false;
  return reqRank <= maxRank;
}
/**
 * Resolve a concrete runtime permission mode compatible with `ceiling` without ever escalating above it.
 */
export function resolvePermissionModeForCeiling(
  ceiling: string,
  targetModes: readonly PermissionMode[],
): string | undefined {
  const max = ceiling.trim();
  if (!max || targetModes.length === 0) return undefined;
  const exact = targetModes.find((mode) => mode.id === max);
  if (exact) return exact.id;
  const inherited = resolveInheritedPermissionMode(max, targetModes);
  if (inherited && isPermissionModeWithinCeiling(inherited, max)) return inherited;
  if (isReadOnlyPermissionMode(max)) {
    const readOnlyFallback = targetModes.find((mode) => isReadOnlyPermissionMode(mode.id));
    if (readOnlyFallback) return readOnlyFallback.id;
  }
  return undefined;
}
/**
 * Map a source runtime's permission mode to a compatible mode on the target runtime.
 * Prefers exact ID match, then same-tier semantic match. Never silently escalates a
 * lower-privilege mode into a confirmation-gated / full-access tier.
 */
export function resolveInheritedPermissionMode(
  sourceMode: string | undefined,
  targetModes: readonly PermissionMode[],
): string | undefined {
  const source = sourceMode?.trim();
  if (!source || targetModes.length === 0) return undefined;
  const exact = targetModes.find((mode) => mode.id === source);
  if (exact) return exact.id;
  const tier = permissionSemanticTier(source);
  if (!tier) return undefined;
  const candidates =
    source === 'acceptEdits'
      ? ['accept-edits', ...permissionSemanticTiers.auto]
      : permissionSemanticTiers[tier];
  for (const candidate of candidates) {
    const matched = targetModes.find((mode) => mode.id === candidate);
    if (!matched) continue;
    if (tier !== 'full' && matched.requiresConfirmation) continue;
    return matched.id;
  }
  return undefined;
}
export interface ReplyControls {
  model: boolean;
  effort: boolean;
}
export interface ReplyModel {
  id: string;
  name: string;
  aliases?: string[];
  description?: string;
  isDefault?: boolean;
  efforts: { id: string; description: string }[];
  defaultEffort?: string;
  acceptsImages?: boolean;
}
export interface ReplyModels {
  current?: ReplySettings;
  controls?: ReplyControls;
  models: ReplyModel[];
}
export function findReplyModel(models: readonly ReplyModel[], id?: string): ReplyModel | undefined {
  if (!id) return;
  return (
    models.find((model) => model.id === id) ?? models.find((model) => model.aliases?.includes(id))
  );
}

export function validateReplySettings(
  catalog: ReplyModels,
  settings: ReplySettings,
  hasImages: boolean,
) {
  if (
    (settings.model && catalog.controls?.model === false) ||
    (settings.effort && catalog.controls?.effort === false)
  ) {
    throw new PierError('reply_settings_unavailable', '该会话的这项设置由原生客户端管理。', 409);
  }
  if (!settings.model && !settings.effort) return;
  const model = findReplyModel(catalog.models, settings.model ?? catalog.current?.model);
  if (!model || (settings.effort && !model.efforts.some(({ id }) => id === settings.effort))) {
    throw new PierError('reply_settings_invalid', '原生客户端当前不支持所选模型或思考深度。', 409);
  }
  if (hasImages && model.acceptsImages === false)
    throw new PierError('image_input_unavailable', '所选模型不支持图片输入。', 409);
}
export const replyImageLimits = {
  count: 4,
  bytesPerImage: 4 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
} as const;
export const historyLimits = { recentTurns: 4, maxTurns: 20, cursorLength: 512 } as const;
export interface TranscriptReadOptions {
  toolBodies?: 'on-demand';
}
export interface DetailReadOptions extends TranscriptReadOptions {
  recentTurns?: number;
}
export interface HistoryRequest extends TranscriptReadOptions {
  turns: number;
  before: string;
}
export interface TranscriptPage {
  messages: Message[];
  turns?: TurnSummary[];
  /** The next exclusive cursor toward older history, issued by the source. */
  history?: { before?: string };
}
export interface HistoryPage extends TranscriptPage {
  sessionId: string;
}
export interface NativeHistoryPage extends TranscriptPage {
  source: Pick<NativeSession, 'nativeId' | 'cwd'>;
}
export interface TurnDelivery {
  mode: 'steer' | 'queue';
  turnId: string;
}
export interface NativeDetail extends TranscriptPage {
  /** Only the origin may offer delivery to an active turn or its native queue. */
  steerableTurnId?: string;
  queueableTurnId?: string;
  queuedMessages?: { id: string; text: string; clientMessageId: string }[];
  /** Only requests this source can currently answer, independent of ordinary message access. */
  pendingQuestions?: PendingQuestion[];
  interruptibleTurnId?: string;
  canReview?: boolean;
  canConfigureReply?: boolean;
  canFork?: boolean;
  forkRequiresPrompt?: boolean;
  provider?: string;
  replySelection?: ReplySettings;
  /** Model reported by the most recent native assistant response. */
  lastReplyModel?: string;
  resumesOnSend?: boolean;
  session: NativeSession;
  access: Access;
}
export interface Detail extends Omit<NativeDetail, 'session'> {
  acceptsImages: boolean;
  session: Session;
  /** Live projection already incorporated in this history snapshot. */
  liveVersion?: LiveVersion;
}
export interface ObservedTurn {
  id: string;
  revision: string;
}
export interface HistoryObservationRequest {
  checkpoint?: readonly ObservedTurn[];
  changedTurns: readonly string[];
  rewritten: boolean;
}
export interface HistoryObservation {
  /** Authoritative inventory of all native turns and the subset whose messages were read. */
  turns: ObservedTurn[];
  readTurns: string[];
}
export interface NativeObservation {
  detail: NativeDetail;
  history?: HistoryObservation;
}
export interface Receipt {
  nativeId: string;
  queuedId?: string;
  turnId?: string;
  sessionId?: string;
  /** Client message identity supplied to the source for correlation with history. */
  clientMessageId?: string;
  /** The message was delivered, but the originating runtime reported a failed turn. */
  turnStatus?: 'failed';
}
export const pierMcpAccessModes = ['read', 'read-write'] as const;
export type PierMcpAccess = (typeof pierMcpAccessModes)[number];
export interface StdioMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}
export interface SessionMcpScope {
  requestId?: string;
  nativeId?: string;
  sessionId?: string;
  restrictedPluginId?: string;
}
/** The host resolves launch configuration and owns the persisted choice for each native session. */
export interface SessionMcpProvider {
  servers(access: PierMcpAccess, scope?: SessionMcpScope): Record<string, StdioMcpServer>;
  remember(nativeId: string, access: PierMcpAccess, scope?: SessionMcpScope): void;
  access(nativeId: string): PierMcpAccess | undefined;
}
export interface NativeTransition {
  type:
    | 'turn.started'
    | 'turn.completed'
    | 'turn.failed'
    | 'turn.interrupted'
    | 'item.started'
    | 'item.completed';
  turnId: string;
  itemId?: string;
  nativeType?: string;
}
export interface NativeChange {
  transition?: NativeTransition;
  liveText?: NativeLiveText;
  changedTurn?: string;
  historyRewritten?: boolean;
  nativeId: string;
  scope: 'session' | 'messages';
}
/** A cumulative observation on a single ordered native connection. */
export interface NativeLiveText {
  turnId: string;
  itemId: string;
  observerId: string;
  fromStart: boolean;
  text: string;
  phase?: Message['phase'];
}
export type NativeStreamUpdate =
  | { type: 'start'; messageId: string; text?: string }
  | { type: 'delta'; messageId: string; text: string }
  | { type: 'complete'; messageId: string; sourceMessageId: string }
  | { type: 'turnFailed'; turnId: string }
  | { type: 'interrupted' };
export type EventKind =
  | NativeTransition['type']
  | 'turn.preparing'
  | 'turn.waiting'
  | 'session.discovered'
  | 'session.updated'
  | 'session.capabilities'
  | 'session.activity'
  | 'session.removed'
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
  | 'tool.completed'
  | 'tool.failed'
  | 'tool.interrupted'
  | 'tool.updated'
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
  activity?: Activity;
  previousState?: Activity['state'];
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
/** Indexed reads enumerate registered sessions. Reconciliation can also discover native history files. */
export type CatalogScan = 'indexed' | 'reconcile';
export interface ForkAdapterOptions {
  text?: string;
  images?: readonly ReplyImage[];
  settings?: ReplySettings;
  pierMcp?: PierMcpAccess;
  requestId?: string;
  onStream?: (nativeId: string, update: NativeStreamUpdate) => void;
}
export interface Adapter {
  readonly supportsTurnDelivery?: boolean;
  readonly supportsPierMcp?: boolean;
  readonly supportedWireApis?: readonly ProviderWireApi[];
  readonly forkRequiresPrompt?: boolean;
  pierMcpAccess?(nativeId: string): PierMcpAccess | undefined;
  sessionProvider?(nativeId: string): string | undefined;
  fork?(nativeId: string, options: ForkAdapterOptions): Promise<Receipt>;
  create?(
    cwd: string,
    text: string,
    images?: readonly ReplyImage[],
    settings?: ReplySettings,
    options?: {
      pierMcp?: PierMcpAccess;
      requestId?: string;
      onStream?: (nativeId: string, update: NativeStreamUpdate) => void;
    },
  ): Promise<Receipt>;
  permissionModes?(nativeId?: string): Promise<PermissionMode[]>;
  createModels?(cwd: string): Promise<ReplyModels>;
  observe?(listener: (hint: NativeChange) => void): Promise<() => void>;
  readHtml?(nativeId: string, key: string): Promise<string>;
  readImage?(nativeId: string, key: string): Promise<Uint8Array>;
  interrupt?(nativeId: string, turnId: string): Promise<void>;
  readonly supportsImageInput?: boolean;
  readonly agent: Agent;
  /** Use reportIssue for an incomplete native catalog. Without it, incomplete discovery must fail explicitly. */
  list(reportIssue?: (error: PierError) => void, scan?: CatalogScan): Promise<NativeSession[]>;
  /** Resolve authoritative identity and project scope without materializing history or activity. */
  locate?(nativeId: string): Promise<Pick<NativeSession, 'nativeId' | 'cwd'>>;
  lookup(nativeId: string): Promise<NativeSession>;
  read(nativeId: string, options?: DetailReadOptions): Promise<NativeDetail>;
  readObserved?(nativeId: string, request: HistoryObservationRequest): Promise<NativeObservation>;
  readHistory?(nativeId: string, options: HistoryRequest): Promise<NativeHistoryPage>;
  readToolBody?(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody>;
  replyModels?(nativeId: string): Promise<ReplyModels>;
  send(
    nativeId: string,
    text: string,
    images?: readonly ReplyImage[],
    settings?: ReplySettings,
    context?: {
      requestId: string;
      delivery?: TurnDelivery;
      onStream?: (update: NativeStreamUpdate) => void;
    },
  ): Promise<Receipt>;
  inspectApprovals?(nativeId: string): Promise<Approval[]>;
  decideApproval?(nativeId: string, key: string, decision: Decision): Promise<void>;
  answerQuestion?(nativeId: string, response: QuestionResponse, requestId: string): Promise<void>;
  close?(): Promise<void>;
}
const pierError = Symbol.for('ai-pier.error.v1');
// Recognize RuntimeExtension v1 errors emitted by previously published @ai-pier/runtime-* packages.
const v1RuntimeError = Symbol.for('agent-dialogue.error.v1');
export {
  extractMentionDigest,
  formatMentionEnvelope,
  parseMentionEnvelope,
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
  isAttentionSession,
  isDismissibleAttention,
  isRecentFailedSession,
  isSessionAttentionDismissed,
  sortAttentionItems,
  type AttentionItem,
  type AttentionReason,
  type AttentionSeverity,
  type AttentionSnapshot,
  type ComputeSessionAttentionOptions,
} from './attention.ts';

export type SessionArtifactKind = 'html' | 'markdown' | 'code' | 'image' | 'text';

export interface SessionArtifact {
  path: string;
  name: string;
  kind: SessionArtifactKind;
  mimeType: string;
  language?: string;
  size: number;
  truncated?: boolean;
  content?: string;
  dataBase64?: string;
}

export class PierError extends Error {
  readonly [pierError] = true;
  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      value instanceof Error &&
      ((value as PierError)[pierError] === true ||
        (value as unknown as Record<symbol, unknown>)[v1RuntimeError] === true)
    );
  }
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'PierError';
    this.code = code;
    this.status = status;
  }
}

export interface SourceIssue {
  agent: Agent;
  code: string;
  message: string;
  deviceId?: string;
}
export interface SessionList {
  machineId?: string;
  catalog?: { revision: number; observedAt?: string; reconciledAt?: string };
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
  error?: { code: string; message: string; status: number };
}

export const shareModes = ['read-only', 'reply'] as const;
export type ShareMode = (typeof shareModes)[number];
export const shareIdPattern = /^[A-Za-z0-9_-]{22}$/;

/** Password-protected, single-session share grant metadata (never contains password secrets). */
export interface SessionShare {
  id: string;
  sessionId: string;
  mode: ShareMode;
  expiresAt: string | null;
  createdAt: string;
}

export interface CreateSessionShareInput {
  password: string;
  mode?: ShareMode;
  /** Optional lifetime in hours; omit or pass null for no expiration. */
  ttlHours?: number | null;
}

export interface SessionShareStatus {
  available: true;
  mode: ShareMode;
  expiresAt: string | null;
}

export interface ShareLoginResult {
  token: string;
  sessionId: string;
  mode: ShareMode;
  expiresAt: string | null;
}

/** Passwordless, short-lived, single-session capability grant issued by a trusted host/admin. */
export interface SessionGrantSummary {
  grantId: string;
  sessionId: string;
  mode: ShareMode;
  subject?: string;
  expiresAt: string;
  createdAt: string;
}

export interface IssuedSessionGrant extends SessionGrantSummary {
  token: string;
}

export interface IssueSessionGrantInput {
  mode?: ShareMode;
  /** Lifetime in seconds (default 3600, min 60, max 2592000). */
  ttlSeconds?: number;
  /** Optional host-defined subject/user identifier for audit visibility. */
  subject?: string;
}

export const sessionWaitTargets = ['idle', 'turn_end', 'approval', 'any_change'] as const;
export type SessionWaitUntil = (typeof sessionWaitTargets)[number];

export interface SessionWaitResult {
  sessionId: string;
  matched: boolean;
  timedOut: boolean;
  reason?: string;
  activity: Activity;
  cursor: number;
}

export interface DeviceEnrollInput {
  origin: string;
  authToken: string;
  pin?: string;
  name?: string;
}

export interface DeviceEnrollResult {
  hubId: string;
  origin: string;
  ownerId?: string;
}

export interface DevicePairCodeResult {
  code: string;
  hubId: string;
  expiresIn: number;
  command?: string;
}

export interface DevicePairRedeemInput {
  origin: string;
  code: string;
  pin?: string;
  name?: string;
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
  visibility?: SessionVisibility;
  ephemeral?: boolean;
  maxPermissionMode?: string;
  device?: {
    id: string;
    name: string;
    online: boolean;
    platform?: string;
  };
}

export const providerWireApis = ['anthropic-messages', 'openai-responses', 'openai-chat'] as const;
export type ProviderWireApi = (typeof providerWireApis)[number];
export const providerIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const nativeProviderId = 'native';

/** Mapping from protocol wireApi to default proxy provider ID (absent means native). */
export type ProviderDefaults = Partial<Record<ProviderWireApi, string>>;

/** Public model gateway profile metadata (never exposes secret API keys). */
export interface ProviderProfile {
  id: string;
  label: string;
  mode: 'native' | 'proxy';
  /** Where this gateway came from: built-in native, installed provider extension, or user custom config. */
  source?: 'native' | 'extension' | 'custom';
  extensionId?: string;
  wireApi?: ProviderWireApi;
  baseUrl?: string;
  defaultModel?: string;
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  apiKeyEnv?: string;
  agents?: readonly Agent[];
  hasCredentials: boolean;
  /** Whether this proxy gateway is currently the default provider for its wireApi. */
  isDefault?: boolean;
}

export interface UpsertProviderInput {
  id: string;
  label: string;
  wireApi: ProviderWireApi;
  baseUrl: string;
  defaultModel?: string;
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  apiKeyEnv?: string;
  apiKey?: string;
  agents?: readonly Agent[];
}

export interface ProviderProbeResult {
  ok: boolean;
  latencyMs: number;
  status?: number;
  models: string[];
  endpoint?: string;
  error?: string;
}

export interface ProbeProviderDraftInput {
  wireApi: ProviderWireApi;
  baseUrl: string;
  publicHeaders?: Readonly<Record<string, string>>;
  apiKeyEnv?: string;
  apiKey?: string;
  /** Optional saved provider ID whose stored secret should be reused when apiKey is omitted. */
  existingId?: string;
}

/** Local-only launch material resolved strictly on the executing device. */
export interface ResolvedProvider {
  profile: ProviderProfile;
  apiKey?: string;
  /** Optional cleanup hook when a protocol translator allocated a local endpoint. */
  release?(): void | Promise<void>;
}

/** Reserved hook for cross-protocol translation (e.g. Anthropic <-> OpenAI loopback proxy). */
export interface ProviderTranslationTarget {
  baseUrl: string;
  apiKey?: string;
  publicHeaders?: Readonly<Record<string, string>>;
  release?(): void | Promise<void>;
}

export interface ProviderTranslator {
  readonly fromWireApi: ProviderWireApi;
  readonly toWireApi: ProviderWireApi;
  prepare(resolved: ResolvedProvider): Promise<ProviderTranslationTarget>;
}

/** Host-owned provider registry and per-session provider persistence. */
export interface SessionProviderResolver {
  list(filter?: { agent?: Agent; wireApis?: readonly ProviderWireApi[] }): ProviderProfile[];
  resolve(
    providerId: string | undefined,
    expectedWireApis?: readonly ProviderWireApi[],
  ): Promise<ResolvedProvider>;
  models?(
    providerId: string,
    options?: { refresh?: boolean; currentModel?: string },
  ): Promise<ReplyModels>;
  remember(nativeId: string, providerId: string): void;
  assigned(nativeId: string): string | undefined;
}
