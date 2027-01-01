export interface SessionTargetResolverResult {
  targetSessionId: string;
  reason?: string;
}

export interface SessionTargetResolution {
  targetSessionId: string;
  reason?: string;
  hops: number;
  chain: readonly string[];
}

export type SessionTargetResolver = (
  sessionId: string,
) => SessionTargetResolverResult | undefined | Promise<SessionTargetResolverResult | undefined>;

export type SessionHealthLevel = 'healthy' | 'notice' | 'retire_recommended';

export type SessionSuccessionDistillStatus = 'ok' | 'degraded' | 'skipped';

export interface SessionHealthSnapshot {
  sessionId: string;
  level: SessionHealthLevel;
  activeContextTokens?: number;
  contextWindowTokens?: number;
  compactionCount?: number;
  postCompactFloorTokens?: number;
  diskBytes?: number;
  callCount?: number;
  humanTurns?: number;
  totalChars?: number;
  distinctScopes?: number;
  externalInputObserved?: boolean;
  sessionCreatedAt?: string;
  agent?: string;
  observedAt?: string;
  reasons: readonly string[];
}

export type SessionHealthProvider = (
  sessionId: string,
) => SessionHealthSnapshot | undefined | Promise<SessionHealthSnapshot | undefined>;

export interface SessionSuccessionCandidate {
  sessionId: string;
  groupId: string;
  groupTitle: string;
  isCutoverBlocked: boolean;
  blockedReason?: string;
  openWorkCount: number;
  ownerId?: string;
  scopeKey?: string;
}

export type SessionSuccessionReason = 'manual' | 'auto_retirement' | 'escape';

export interface SessionSuccessionTargetOverride {
  agent?: string;
  cwd?: string;
  deviceId?: string;
  provider?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export interface ExecuteSessionSuccessionInput {
  fromSessionId: string;
  groupId?: string;
  reason: SessionSuccessionReason;
  requestId: string;
  distillBeforeCutover?: boolean;
  distillTimeoutMs?: number;
  externalInputObserved?: boolean;
  note?: string;
  targetOverride?: SessionSuccessionTargetOverride;
  /** Optional authenticated HTTP request propagated for multi-tenant device/route ACL enforcement. */
  request?: unknown;
}

export interface ExecuteSessionSuccessionResult {
  fromSessionId: string;
  toSessionId: string;
  groupId: string;
  groupTitle?: string;
  distilled: boolean;
  distillNote?: string;
  distillStatus?: SessionSuccessionDistillStatus;
  degradedReason?: string;
  fallbackSummaryUsed?: boolean;
  transferredWorkCount: number;
  reboundDirectoryCount?: number;
  alreadyCompleted?: boolean;
}

export interface InspectSessionSuccessionInput {
  requestId: string;
  fromSessionId?: string;
  groupId?: string;
}

export type InspectSessionSuccessionResult =
  | { status: 'completed'; toSessionId: string; groupId?: string }
  | { status: 'needs_resume'; toSessionId?: string; groupId?: string }
  | { status: 'in_flight'; groupId?: string }
  | { status: 'failed'; reason?: string; groupId?: string }
  | { status: 'not_found' };

export interface SessionSuccessionAdapter {
  listCandidates():
    | readonly SessionSuccessionCandidate[]
    | Promise<readonly SessionSuccessionCandidate[]>;
  execute(
    input: ExecuteSessionSuccessionInput,
  ): Promise<ExecuteSessionSuccessionResult | undefined>;
  /**
   * Read-only inspection of a previously requested succession by its outer `requestId`.
   * Must never mutate persisted state or trigger side effects.
   * Returns `undefined` when this adapter does not own the target.
   */
  inspect?(
    input: InspectSessionSuccessionInput,
  ): Promise<InspectSessionSuccessionResult | undefined>;
}

export interface SessionSuccessionVerifyInput {
  fromSessionId: string;
  toSessionId: string;
  groupId?: string;
  distillStatus?: SessionSuccessionDistillStatus;
  degradedReason?: string;
}

export interface SessionSuccessionVerificationCheck {
  verifierId: string;
  name: string;
  ok: boolean;
  remainingCount: number;
  detail?: string;
}

export interface SessionSuccessionVerificationReceipt {
  fromSessionId: string;
  toSessionId: string;
  verifiedAt: string;
  ok: boolean;
  checks: readonly SessionSuccessionVerificationCheck[];
  distillStatus?: SessionSuccessionDistillStatus;
  degradedReason?: string;
}

export type SessionSuccessionVerifier = (
  input: SessionSuccessionVerifyInput,
) =>
  | readonly Omit<SessionSuccessionVerificationCheck, 'verifierId'>[]
  | Promise<readonly Omit<SessionSuccessionVerificationCheck, 'verifierId'>[]>;
