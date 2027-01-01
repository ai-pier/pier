import { createHash, randomUUID } from 'node:crypto';
import {
  PierError,
  normalizeQueuedSenderLabel,
  sessionQueueLimits,
  type PeerMessageReplyMode,
  type QueuedMessage,
  type QueuedMessageSender,
  type Receipt,
  type ReplyImage,
  type ReplySettings,
} from '@ai-pier/core';
import { messageIdentity, normalizeIdentitySettings } from './storage/message-identity.ts';

export const QUEUE_CLAIM_LEASE_MS = 30_000;

export const sessionQueueStatuses = [
  'queued',
  'dispatching',
  'delivered',
  'cancelled',
  'failed',
] as const;
export type SessionQueueStatus = (typeof sessionQueueStatuses)[number];

export interface StoredQueuedMessagePayload {
  /** Stable address supplied by the sender. The row session owns FIFO order only. */
  logicalTarget?: string;
  text: string;
  images?: ReplyImage[];
  /** Explicit client-supplied settings (never transient daemon-inherited modes). */
  settings?: ReplySettings;
  /** Stable user submission ID (original client `requestId`, preserved across `sendNow` attempts). */
  submissionId?: string;
  /** Authoritative operation ID actually executed (e.g. `sendNow` steer attempt), persisted for recovery & replay. */
  attemptOperationId?: string;
  /** Monotonic dispatch attempt counter incremented on each claim. */
  attemptVersion?: number;
  /** Epoch ms until which the claiming instance owns this dispatching attempt before online recovery may reclaim it. */
  claimLeaseUntil?: number;
  /** Legacy alias for `attemptOperationId`, kept in sync for backward compatibility. */
  activeRequestId?: string;
  /** Final authoritative receipt persisted upon delivery (preserves real `turnId`/`sessionId`/`nativeId`). */
  receipt?: Receipt;
  /** Authenticated sender principal ID (for trusted lifecycle attribution). */
  principalId?: string;
  mentionCount?: number;
  actor?: 'agent';
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  isHumanSend: boolean;
  localAdminInput?: boolean;
  archiveScope?: string;
  sender: QueuedMessageSender;
  digest: string;
}

export interface StoredQueuedMessageRow {
  id: string;
  sessionId: string;
  requestId: string;
  ownerId?: string;
  seq: number;
  payload: StoredQueuedMessagePayload;
  status: SessionQueueStatus;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface QueueAttemptGuard {
  attemptOperationId?: string;
  attemptVersion?: number;
}

export interface MarkDeliveredOptions {
  /** Allow upgrading a `failed` (`delivery_unknown`) row to `delivered` when a late authoritative receipt arrives. */
  allowUpgradeFromUnknownFailed?: boolean;
}

export interface EnqueueSessionMessageInput {
  sessionId: string;
  requestId: string;
  ownerId?: string;
  /** Optional v1 legacy digest for backward-compatible idempotent replay of pre-upgrade queued rows. */
  legacyDigest?: string;
  payload: StoredQueuedMessagePayload;
}

export interface EnqueueSessionMessageResult {
  row: StoredQueuedMessageRow;
  /** 1-based position among active (`queued` / `dispatching`) rows, or 0 when already delivered. */
  position: number;
  deduplicated: boolean;
}

export type CancelQueuedMessageOutcome =
  | 'cancelled'
  | 'not_found'
  | 'already_dispatching'
  | 'already_settled';

export type ClaimQueuedMessageByIdResult =
  | { outcome: 'claimed'; row: StoredQueuedMessageRow }
  | {
      outcome: 'not_found' | 'already_dispatching' | 'already_settled' | 'session_dispatching';
    };

export type PrioritizeQueuedMessageOutcome =
  | 'prioritized'
  | 'not_found'
  | 'already_dispatching'
  | 'already_settled';

export interface SessionQueueStore {
  /** True when multiple daemon instances may share the same queue table (e.g. PostgreSQL). */
  readonly sharedMultiInstance?: boolean;
  enqueue(input: EnqueueSessionMessageInput): Promise<EnqueueSessionMessageResult>;
  listActive(sessionId: string, headOnly?: boolean): Promise<StoredQueuedMessageRow[]>;
  activeCounts?(): Promise<Map<string, number>>;
  listQueuedSessionIds(): Promise<string[]>;
  listDispatching(): Promise<StoredQueuedMessageRow[]>;
  listDispatchingSessions(): Promise<string[]>;
  listDispatchingForDevice(deviceId: string): Promise<StoredQueuedMessageRow[]>;
  listDispatchingForSession(sessionId: string): Promise<StoredQueuedMessageRow[]>;
  hasActive(sessionId: string): Promise<boolean>;
  findByRequestId(requestId: string): Promise<StoredQueuedMessageRow | undefined>;
  findById(sessionId: string, id: string): Promise<StoredQueuedMessageRow | undefined>;
  findFailedUnknownByOperationId?(operationId: string): Promise<StoredQueuedMessageRow | undefined>;
  claimNext(sessionId: string): Promise<StoredQueuedMessageRow | undefined>;
  claimById(
    sessionId: string,
    id: string,
    activeRequestId?: string,
  ): Promise<ClaimQueuedMessageByIdResult>;
  setActiveRequestId(id: string, activeRequestId?: string): Promise<boolean>;
  prioritize(sessionId: string, id: string): Promise<PrioritizeQueuedMessageOutcome>;
  requeue(id: string, guard?: QueueAttemptGuard): Promise<boolean>;
  markDelivered(
    id: string,
    receipt?: Receipt,
    guard?: QueueAttemptGuard,
    options?: MarkDeliveredOptions,
  ): Promise<boolean>;
  markFailed(
    id: string,
    errorCode: string,
    errorMessage: string,
    guard?: QueueAttemptGuard,
  ): Promise<boolean>;
  cancel(sessionId: string, id: string): Promise<CancelQueuedMessageOutcome>;
  pruneHistory(maxAgeMs: number): Promise<number>;
}

export interface RawSessionQueueRow {
  id: string;
  session_id: string;
  request_id: string;
  owner_id: string | null;
  seq: number | string;
  payload_json: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export function generateQueuedMessageId(): string {
  return 'q_' + randomUUID().replaceAll('-', '');
}

export function computeQueueRequestDigest(input: {
  text: string;
  imageFingerprints?: ReadonlyArray<{ mediaType: string; sha256: string }>;
  settings?: ReplySettings;
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  actor?: 'agent';
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'queue',
        messageIdentity(input.text),
        input.imageFingerprints ?? null,
        normalizeIdentitySettings(input.settings),
        input.fromSessionId ?? null,
        input.replyMode ?? null,
        input.actor ?? null,
      ]),
    )
    .digest('hex');
}

export function computeLegacyQueueRequestDigest(input: {
  text: string;
  imageFingerprints?: ReadonlyArray<{ mediaType: string; sha256: string }>;
  settings?: ReplySettings;
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  actor?: 'agent';
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'queue',
        messageIdentity(input.text),
        input.imageFingerprints ?? null,
        input.settings
          ? {
              model: input.settings.model ?? null,
              effort: input.settings.effort ?? null,
              permissionMode: input.settings.permissionMode ?? null,
              provider: input.settings.provider ?? null,
              disallowedTools: input.settings.disallowedTools ?? null,
            }
          : null,
        input.fromSessionId ?? null,
        input.replyMode ?? null,
        input.actor ?? null,
      ]),
    )
    .digest('hex');
}

/**
 * Resolve the optional v1 legacy digest for backward-compatible idempotent replay
 * of pre-upgrade queued rows. Returns `undefined` when the incoming request carries
 * fields that v1 could not represent (such as `serviceTier`), preventing false hits
 * against legacy tier-less rows.
 */
export function resolveLegacyQueueRequestDigest(input: {
  text: string;
  imageFingerprints?: ReadonlyArray<{ mediaType: string; sha256: string }>;
  settings?: ReplySettings;
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  actor?: 'agent';
}): string | undefined {
  if (input.settings?.serviceTier) return undefined;
  return computeLegacyQueueRequestDigest(input);
}

export function serializeQueuePayload(payload: StoredQueuedMessagePayload): {
  json: string;
  bytes: number;
} {
  const normalizedSender: QueuedMessageSender = {
    kind: payload.sender.kind,
    ...(normalizeQueuedSenderLabel(payload.sender.label) && {
      label: normalizeQueuedSenderLabel(payload.sender.label),
    }),
    ...(normalizeQueuedSenderLabel(payload.sender.pluginId) && {
      pluginId: normalizeQueuedSenderLabel(payload.sender.pluginId),
    }),
    ...(payload.sender.sessionId && { sessionId: payload.sender.sessionId }),
    ...(payload.sender.agent && { agent: payload.sender.agent }),
    ...(normalizeQueuedSenderLabel(payload.sender.deviceName) && {
      deviceName: normalizeQueuedSenderLabel(payload.sender.deviceName),
    }),
    ...(payload.sender.replyMode && { replyMode: payload.sender.replyMode }),
  };
  const normalized: StoredQueuedMessagePayload = {
    ...payload,
    sender: normalizedSender,
  };
  const json = JSON.stringify(normalized);
  const bytes = Buffer.byteLength(json, 'utf8');
  const maxBytes = payload.images?.length
    ? sessionQueueLimits.maxPayloadBytesWithImages
    : sessionQueueLimits.maxTextPayloadBytes;
  if (bytes > maxBytes) {
    throw new PierError(
      'queue_payload_too_large',
      '排队消息体积超过上限，请精简文本或减少附件后重试。',
      413,
    );
  }
  return { json, bytes };
}

export function parseQueuePayload(raw: string): StoredQueuedMessagePayload {
  const parsed = JSON.parse(raw) as Partial<StoredQueuedMessagePayload>;
  const attemptOpId =
    typeof parsed.attemptOperationId === 'string' && parsed.attemptOperationId.length > 0
      ? parsed.attemptOperationId
      : typeof parsed.activeRequestId === 'string' && parsed.activeRequestId.length > 0
        ? parsed.activeRequestId
        : undefined;
  return {
    ...(typeof parsed.logicalTarget === 'string' && { logicalTarget: parsed.logicalTarget }),
    text: typeof parsed.text === 'string' ? parsed.text : '',
    ...(Array.isArray(parsed.images) && parsed.images.length > 0 && { images: parsed.images }),
    ...(parsed.settings && { settings: parsed.settings }),
    ...(typeof parsed.submissionId === 'string' &&
      parsed.submissionId.length > 0 && { submissionId: parsed.submissionId }),
    ...(attemptOpId && { attemptOperationId: attemptOpId, activeRequestId: attemptOpId }),
    ...(typeof parsed.attemptVersion === 'number' &&
      Number.isInteger(parsed.attemptVersion) &&
      parsed.attemptVersion > 0 && { attemptVersion: parsed.attemptVersion }),
    ...(typeof parsed.claimLeaseUntil === 'number' &&
      Number.isFinite(parsed.claimLeaseUntil) &&
      parsed.claimLeaseUntil > 0 && { claimLeaseUntil: parsed.claimLeaseUntil }),
    ...(parsed.receipt && typeof parsed.receipt === 'object' && { receipt: parsed.receipt }),
    ...(typeof parsed.principalId === 'string' &&
      parsed.principalId.length > 0 && { principalId: parsed.principalId }),
    ...(typeof parsed.mentionCount === 'number' &&
      parsed.mentionCount > 0 && { mentionCount: parsed.mentionCount }),
    ...(parsed.actor === 'agent' && { actor: 'agent' }),
    ...(typeof parsed.fromSessionId === 'string' && { fromSessionId: parsed.fromSessionId }),
    ...(parsed.replyMode && { replyMode: parsed.replyMode }),
    isHumanSend: parsed.isHumanSend === true,
    ...(parsed.localAdminInput === true && { localAdminInput: true }),
    ...(typeof parsed.archiveScope === 'string' && { archiveScope: parsed.archiveScope }),
    sender: parsed.sender ?? { kind: 'system' },
    digest: typeof parsed.digest === 'string' ? parsed.digest : '',
  };
}

export function mapSessionQueueRow(row: RawSessionQueueRow): StoredQueuedMessageRow {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    requestId: String(row.request_id),
    ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}),
    seq: Number(row.seq),
    payload: parseQueuePayload(String(row.payload_json)),
    status: row.status as SessionQueueStatus,
    ...(row.error_code ? { errorCode: String(row.error_code) } : {}),
    ...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function assertExistingQueueRowMatches(
  existing: StoredQueuedMessageRow,
  input: EnqueueSessionMessageInput,
): void {
  const {
    sessionId,
    legacyDigest,
    payload: { digest, settings: incomingSettings, logicalTarget },
  } = input;
  const legacyAllowed =
    legacyDigest !== undefined &&
    !existing.payload.settings?.serviceTier &&
    !incomingSettings?.serviceTier;
  const digestMatches =
    existing.payload.digest === digest ||
    (legacyAllowed && existing.payload.digest === legacyDigest);
  const sameAddress =
    logicalTarget !== undefined
      ? existing.payload.logicalTarget === logicalTarget
      : existing.payload.logicalTarget === undefined && existing.sessionId === sessionId;
  if (!sameAddress || !digestMatches) {
    throw new PierError('request_conflict', '这个请求标识已用于另一次操作。', 409);
  }
  if (existing.status === 'cancelled') {
    throw new PierError('queue_cancelled', '该排队消息已取消，请使用新的请求标识重新发送。', 409);
  }
  if (existing.status === 'failed') {
    throw new PierError(
      existing.errorCode ?? 'send_failed',
      existing.errorMessage ?? '该排队消息投递失败。',
      409,
    );
  }
}

export function matchesAttemptGuard(
  row: StoredQueuedMessageRow,
  guard?: QueueAttemptGuard,
): boolean {
  if (!guard) return true;
  if (guard.attemptVersion !== undefined && row.payload.attemptVersion !== guard.attemptVersion) {
    return false;
  }
  if (
    guard.attemptOperationId !== undefined &&
    effectiveQueueOperationId(row) !== guard.attemptOperationId
  ) {
    return false;
  }
  return true;
}

export function hasExplicitQueueReplySettings(settings?: ReplySettings): boolean {
  if (!settings) return false;
  return Boolean(
    settings.model ||
    settings.effort ||
    settings.serviceTier ||
    settings.permissionMode ||
    settings.provider ||
    settings.disallowedTools?.length,
  );
}

export function effectiveQueueOperationId(row: StoredQueuedMessageRow): string {
  return row.payload.attemptOperationId ?? row.payload.activeRequestId ?? row.requestId;
}

export function effectiveQueueSubmissionId(row: StoredQueuedMessageRow): string {
  return row.payload.submissionId ?? row.requestId;
}

export function effectiveQueuePrincipalId(row: StoredQueuedMessageRow): string | undefined {
  return row.payload.principalId ?? row.ownerId;
}

export function withPayloadActiveRequestId(
  rawPayloadJson: string,
  activeRequestId?: string,
  options?: { incrementAttemptVersion?: boolean; claimLeaseMs?: number; clearClaimLease?: boolean },
): string {
  const payload = parseQueuePayload(rawPayloadJson);
  if (activeRequestId) {
    payload.activeRequestId = activeRequestId;
    payload.attemptOperationId = activeRequestId;
  } else {
    delete payload.activeRequestId;
    delete payload.attemptOperationId;
  }
  if (options?.incrementAttemptVersion) {
    payload.attemptVersion = (payload.attemptVersion ?? 0) + 1;
    payload.claimLeaseUntil = Date.now() + (options.claimLeaseMs ?? QUEUE_CLAIM_LEASE_MS);
  } else if (options?.clearClaimLease) {
    delete payload.claimLeaseUntil;
  } else {
    payload.claimLeaseUntil = Date.now() + (options?.claimLeaseMs ?? QUEUE_CLAIM_LEASE_MS);
  }
  return JSON.stringify(payload);
}

export function withPayloadReceipt(rawPayloadJson: string, receipt?: Receipt): string {
  if (!receipt) return rawPayloadJson;
  const payload = parseQueuePayload(rawPayloadJson);
  payload.receipt = receipt;
  return JSON.stringify(payload);
}

export function toQueuedMessage(row: StoredQueuedMessageRow): QueuedMessage {
  return {
    id: row.id,
    text: row.payload.text,
    clientMessageId: row.requestId,
    enqueuedAt: row.createdAt,
    sender: row.payload.sender,
    source: 'daemon',
    cancellable: row.status === 'queued',
    ...(row.payload.images?.length ? { hasImages: true } : {}),
    ...(hasExplicitQueueReplySettings(row.payload.settings) ? { hasSettings: true } : {}),
    ...(row.payload.mentionCount && row.payload.mentionCount > 0
      ? { mentionCount: row.payload.mentionCount }
      : {}),
  };
}
