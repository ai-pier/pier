import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaCapabilities,
  QuotaReadOptions,
} from './quota.ts';
import type { LocalSessionQuotaAttribution } from './quota-attribution.ts';
import type {
  TurnSummary,
  Agent,
  Message,
  NativeSession,
  Session,
  SessionTurnFailure,
  Access,
  LiveVersion,
  LiveMessage,
  NativeToolBody,
  ToolBodyRef,
  PierError,
  ProviderWireApi,
  TrustDomain,
} from './index.ts';
import type { ActivePlan } from './timeline.ts';
import type { SessionPromptEntry } from './session-prompts.ts';
import type { QueuedMessage, QueuedMessageSender, QueuedMessageSenderKind } from './queue.ts';
export type { QueuedMessage, QueuedMessageSender, QueuedMessageSenderKind };
import type {
  ExternalSessionOwnershipSnapshot,
  NativeOwnershipCandidate,
  NativeSessionRef,
} from './session-ownership.ts';
import type {
  ReplySettings,
  ReplyImage,
  ReplyModels,
  Approval,
  Decision,
  QuestionResponse,
  PendingQuestion,
  PermissionMode,
} from './replies.ts';
import type { ScopedRuntimeCapability, ScopedSendContext } from './scoped-runtime.ts';
import type {
  ControlledAssetRef,
  InputBindingProofKind,
  InputIdentityCapability,
} from './input-binding/contract.ts';
export const historyLimits = { recentTurns: 4, maxTurns: 20, cursorLength: 512 } as const;
export interface TranscriptReadOptions {
  toolBodies?: 'on-demand';
}
export interface DetailReadOptions extends TranscriptReadOptions {
  recentTurns?: number;
}
/**
 * Adapter-facing detail read options extending the public `DetailReadOptions`
 * with trusted in-process maintenance hints (e.g. background search backfill).
 * Never expose `AdapterDetailReadOptions`, `bypassCache`, or `proseOnly` on
 * public HTTP, MCP, device-wire, SDK, or plugin APIs.
 */
export interface AdapterDetailReadOptions extends DetailReadOptions {
  /**
   * Trusted in-process maintenance hint (e.g. background search backfill): advise the
   * adapter to skip writing to or polluting its hot LRU detail cache.
   * Never expose this option on public HTTP, MCP, device-wire, or plugin APIs.
   */
  bypassCache?: boolean;
  /**
   * Trusted in-process maintenance hint (e.g. background search backfill): advise the
   * adapter that a lightweight prose-only boundary view (user prompts and assistant
   * prose, skipping tool bodies, reasoning blocks, and images) is sufficient.
   * Never expose this option on public HTTP, MCP, device-wire, or plugin APIs.
   */
  proseOnly?: boolean;
}
export interface HistoryRequest extends TranscriptReadOptions {
  turns: number;
  before: string;
}
export type AdapterHistoryRequest = HistoryRequest;
export interface SessionHistoryRequest extends TranscriptReadOptions {
  turns: number;
  before?: string;
  aroundTurn?: string;
}
export interface TranscriptPage {
  /** Latest structured checklist in the source snapshot, selected before windowing. */
  latestPlan?: ActivePlan;
  messages: Message[];
  turns?: TurnSummary[];
  /** Exclusive cursor toward older history (`before`) and optional detached-window marker (`after`). */
  history?: { before?: string; after?: string };
}
export interface HistoryPage extends TranscriptPage {
  sessionId: string;
}
export interface NativeHistoryPage extends TranscriptPage {
  source: Pick<NativeSession, 'nativeId' | 'cwd'>;
}
export interface NativeSessionPrompts {
  source: Pick<NativeSession, 'nativeId' | 'cwd'>;
  prompts: SessionPromptEntry[];
  truncated?: boolean;
}
export interface TurnDelivery {
  mode: 'steer' | 'queue';
  turnId?: string;
}
export interface NativeDetail extends TranscriptPage {
  /** Only the origin may offer delivery to an active turn or its native queue. */
  steerableTurnId?: string;
  queueableTurnId?: string;
  queuedMessages?: QueuedMessage[];
  /** Only requests this source can currently answer, independent of ordinary message access. */
  pendingQuestions?: PendingQuestion[];
  interruptibleTurnId?: string;
  canReview?: boolean;
  /**
   * Live, actionable native permission requests owned by this adapter process.
   * This is the single projection the UI renders; it must agree with the
   * `waiting-approval` activity and read-only access derived from the same map.
   */
  approvals?: Approval[];
  /**
   * A permission request that was projected earlier but can no longer be answered
   * because its owning transport/request was lost. The session has already
   * converged back to its persistent state; this only carries the recovery hint.
   */
  staleApproval?: { at: string };
  canConfigureReply?: boolean;
  canFork?: boolean;
  forkRequiresPrompt?: boolean;
  provider?: string;
  replySelection?: ReplySettings;
  /** Model reported by the most recent native assistant response. */
  lastReplyModel?: string;
  /** Structured failure fact when the latest turn failed. */
  lastFailure?: SessionTurnFailure;
  resumesOnSend?: boolean;
  session: NativeSession;
  access: Access;
}
export interface Detail extends Omit<NativeDetail, 'session'> {
  acceptsImages: boolean;
  /** Whether the daemon supports durable FIFO queueing for this session. */
  queueable?: boolean;
  session: Session;
  /** Live projection already incorporated in this history snapshot. */
  liveVersion?: LiveVersion;
  /** Unconfirmed outputs for which history supplies no unique input yet. */
  pendingOutputs?: LiveMessage[];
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
  /** True when the message was persisted into a queue instead of starting a turn immediately. */
  queued?: boolean;
  /** The queue returned an existing delivery receipt for a repeated request ID. */
  replayedFromQueue?: boolean;
  queuedId?: string;
  /** 1-based FIFO position in the session queue at enqueue time. */
  queuePosition?: number;
  /** Present when an in-flight turn was interrupted to dispatch this message immediately. */
  interruptedTurnId?: string;
  turnId?: string;
  sessionId?: string;
  /** Client message identity supplied to the source for correlation with history. */
  clientMessageId?: string;
  /** Native input group identity returned when the runtime/bridge can prove causal linkage. */
  nativeGroupId?: string;
  /** Causal proof kind established by the runtime for this receipt. */
  inputProofKind?: InputBindingProofKind;
  /** Durable 64-hex controlled asset IDs attached to this operation. */
  assetIds?: readonly string[];
  /** The message was delivered, but the originating runtime reported a failed turn. */
  turnStatus?: 'failed';
  /** Present when the host transparently redirected a non-human message from a retired session. */
  redirectedFromSessionId?: string;
  /** Present when the host transparently redirected a non-human message to the active successor. */
  redirectedToSessionId?: string;
  /** Concrete native session ID resolved when addressed through a logical target. */
  resolvedSessionId?: string;
  /** Logical session group ID when delivery resolved through or targeted a group. */
  groupId?: string;
  /** Original logical target address supplied by the caller (e.g. `group:<id>`). */
  logicalTarget?: string;
}
export const pierMcpAccessModes = ['read', 'read-write'] as const;
export type PierMcpAccess = (typeof pierMcpAccessModes)[number];
export const pierMcpToolsModes = ['compact', 'full'] as const;
export type PierMcpToolsMode = (typeof pierMcpToolsModes)[number];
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
  /** Exact user sourceMessageId observed before this item within its native turn. */
  inputId?: string;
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
  /** Pure storage identity: never resume, launch or materialize conversation history. */
  nativeSessionRef?(nativeId: string): NativeSessionRef | Promise<NativeSessionRef>;
  /** Cold identity inventory. The host supplies source identity and owns durable claims. */
  externalSessionOwnership?(input: {
    candidates: readonly NativeOwnershipCandidate[];
  }): Promise<ExternalSessionOwnershipSnapshot>;
  readonly quotaCapabilities?: QuotaCapabilities;
  quotaScope?(): Promise<LocalQuotaScope | undefined>;
  readQuota?(options: QuotaReadOptions): Promise<LocalQuotaReadResult>;
  readQuotaAttribution?(nativeId: string): Promise<LocalSessionQuotaAttribution>;
  readonly supportsTurnDelivery?: boolean;
  /** Declared user-input causal identity capability (`native-echo` | `stable-binding` | `unsupported`). */
  readonly inputIdentityCapability?: InputIdentityCapability;
  readonly supportsPierMcp?: boolean;
  readonly supportsDisallowedTools?: boolean;
  readonly supportedWireApis?: readonly ProviderWireApi[];
  /** Optional read-only trust domain boundary declared by this runtime adapter. */
  readonly trustDomain?: TrustDomain;
  readonly forkRequiresPrompt?: boolean;
  /**
   * Explicit five-flag runtime isolation declaration required before the host
   * allows scoped collaborative text turns on this adapter. Absent or partial
   * declarations fail closed.
   */
  readonly scopedRuntimeCapability?: ScopedRuntimeCapability;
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
  /**
   * Apply a permission tier to a session without sending a prompt.
   * Implementations must use the source's real session mode protocol or live
   * approval controls; when an underlying protocol cannot apply a tier live,
   * fail explicitly instead of pretending the live session switched.
   */
  setPermissionMode?(nativeId: string, mode: string): Promise<{ permissionMode: string }>;
  createModels?(cwd: string, options?: { refresh?: boolean }): Promise<ReplyModels>;
  observe?(listener: (hint: NativeChange) => void): Promise<() => void>;
  readHtml?(nativeId: string, key: string): Promise<string>;
  readImage?(nativeId: string, key: string): Promise<Uint8Array>;
  interrupt?(nativeId: string, turnId: string): Promise<void>;
  readonly supportsImageInput?: boolean;
  /**
   * Optional workspace directory bound to this runtime (e.g. an IDE sidecar).
   * When present, new sessions can only be created inside this directory or its subdirectories.
   */
  readonly boundCwd?: string | (() => string | undefined);
  readonly agent: Agent;
  /** Use reportIssue for an incomplete native catalog. Without it, incomplete discovery must fail explicitly. */
  list(reportIssue?: (error: PierError) => void, scan?: CatalogScan): Promise<NativeSession[]>;
  /** Resolve authoritative identity and project scope without materializing history or activity. */
  locate?(nativeId: string): Promise<Pick<NativeSession, 'nativeId' | 'cwd'>>;
  /** Resolve a native session from runtime-specific lookup hints without scanning `list()`. */
  resolveNativeSession?(hint: Readonly<Record<string, string>>): Promise<NativeSession | undefined>;
  lookup(nativeId: string): Promise<NativeSession>;
  read(nativeId: string, options?: AdapterDetailReadOptions): Promise<NativeDetail>;
  readObserved?(nativeId: string, request: HistoryObservationRequest): Promise<NativeObservation>;
  readHistory?(nativeId: string, options: AdapterHistoryRequest): Promise<NativeHistoryPage>;
  /** Optional lightweight prompt index reader avoiding full history pagination. */
  readPrompts?(nativeId: string): Promise<NativeSessionPrompts>;
  readToolBody?(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody>;
  replyModels?(nativeId: string, options?: { refresh?: boolean }): Promise<ReplyModels>;
  send(
    nativeId: string,
    text: string,
    images?: readonly ReplyImage[],
    settings?: ReplySettings,
    context?: {
      requestId: string;
      delivery?: TurnDelivery;
      onStream?: (update: NativeStreamUpdate) => void;
      /** Pre-committed controlled durable image asset refs available before native side-effects. */
      assets?: readonly ControlledAssetRef[];
    },
  ): Promise<Receipt>;
  /**
   * Optional isolated send entry point for scoped collaborative text turns.
   * Implementations MUST enforce `context.trustedPolicyStatement`,
   * `context.origin`, and `context.toolPolicy` independently of untrusted `text`.
   */
  sendScoped?(nativeId: string, text: string, context: ScopedSendContext): Promise<Receipt>;
  inspectApprovals?(nativeId: string): Promise<Approval[]>;
  decideApproval?(nativeId: string, key: string, decision: Decision): Promise<void>;
  answerQuestion?(nativeId: string, response: QuestionResponse, requestId: string): Promise<void>;
  close?(): Promise<void>;
}

export function resolveAdapterBoundCwd(
  adapter: Pick<Adapter, 'boundCwd'> & { agent?: string },
): string | undefined {
  let raw: unknown;
  try {
    raw = typeof adapter.boundCwd === 'function' ? adapter.boundCwd() : adapter.boundCwd;
  } catch (error) {
    console.warn(
      `[ai-pier] adapter boundCwd() failed${adapter.agent ? ` (${adapter.agent})` : ''}:`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}
