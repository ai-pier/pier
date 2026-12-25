import { createHash, randomUUID } from 'node:crypto';
import {
  PierError,
  normalizeQueuedSenderLabel,
  sessionQueueLimits,
  type PeerMessageReplyMode,
  type QueuedMessage,
  type QueuedMessageSender,
  type ReplyImage,
  type ReplySettings,
} from '@ai-pier/core';
import { messageIdentity } from './storage/message-identity.ts';

export const sessionQueueStatuses = [
  'queued',
  'dispatching',
  'delivered',
  'cancelled',
  'failed',
] as const;
export type SessionQueueStatus = (typeof sessionQueueStatuses)[number];

export interface StoredQueuedMessagePayload {
  text: string;
  images?: ReplyImage[];
  /** Explicit client-supplied settings (never transient daemon-inherited modes). */
  settings?: ReplySettings;
  /** Authoritative operation ID currently dispatching (e.g. steer attempt), persisted for restart recovery & reconciliation. */
  activeRequestId?: string;
  mentionCount?: number;
  actor?: 'agent';
  fromSessionId?: string;
  replyMode?: PeerMessageReplyMode;
  isHumanSend: boolean;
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

export interface EnqueueSessionMessageInput {
  sessionId: string;
  requestId: string;
  ownerId?: string;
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
  enqueue(input: EnqueueSessionMessageInput): Promise<EnqueueSessionMessageResult>;
  listActive(sessionId: string): Promise<StoredQueuedMessageRow[]>;
  activeCounts?(): Promise<Map<string, number>>;
  listQueuedSessionIds(): Promise<string[]>;
  listDispatching(): Promise<StoredQueuedMessageRow[]>;
  hasActive(sessionId: string): Promise<boolean>;
  findByRequestId(requestId: string): Promise<StoredQueuedMessageRow | undefined>;
  findById(sessionId: string, id: string): Promise<StoredQueuedMessageRow | undefined>;
  claimNext(sessionId: string): Promise<StoredQueuedMessageRow | undefined>;
  claimById(
    sessionId: string,
    id: string,
    activeRequestId?: string,
  ): Promise<ClaimQueuedMessageByIdResult>;
  setActiveRequestId(id: string, activeRequestId?: string): Promise<boolean>;
  prioritize(sessionId: string, id: string): Promise<PrioritizeQueuedMessageOutcome>;
  requeue(id: string): Promise<boolean>;
  markDelivered(id: string): Promise<boolean>;
  markFailed(id: string, errorCode: string, errorMessage: string): Promise<boolean>;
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

export function serializeQueuePayload(payload: StoredQueuedMessagePayload): {
  json: string;
  bytes: number;
} {
  const normalizedSender: QueuedMessageSender = {
    kind: payload.sender.kind,
    ...(normalizeQueuedSenderLabel(payload.sender.label) && {
      label: normalizeQueuedSenderLabel(payload.sender.label),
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
  return {
    text: typeof parsed.text === 'string' ? parsed.text : '',
    ...(Array.isArray(parsed.images) && parsed.images.length > 0 && { images: parsed.images }),
    ...(parsed.settings && { settings: parsed.settings }),
    ...(typeof parsed.activeRequestId === 'string' &&
      parsed.activeRequestId.length > 0 && { activeRequestId: parsed.activeRequestId }),
    ...(typeof parsed.mentionCount === 'number' &&
      parsed.mentionCount > 0 && { mentionCount: parsed.mentionCount }),
    ...(parsed.actor === 'agent' && { actor: 'agent' }),
    ...(typeof parsed.fromSessionId === 'string' && { fromSessionId: parsed.fromSessionId }),
    ...(parsed.replyMode && { replyMode: parsed.replyMode }),
    isHumanSend: parsed.isHumanSend === true,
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
  sessionId: string,
  digest: string,
): void {
  if (existing.sessionId !== sessionId || existing.payload.digest !== digest) {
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

export function hasExplicitQueueReplySettings(settings?: ReplySettings): boolean {
  if (!settings) return false;
  return Boolean(
    settings.model ||
    settings.effort ||
    settings.permissionMode ||
    settings.provider ||
    settings.disallowedTools?.length,
  );
}

export function effectiveQueueOperationId(row: StoredQueuedMessageRow): string {
  return row.payload.activeRequestId ?? row.requestId;
}

export function withPayloadActiveRequestId(
  rawPayloadJson: string,
  activeRequestId?: string,
): string {
  const payload = parseQueuePayload(rawPayloadJson);
  if (activeRequestId) {
    payload.activeRequestId = activeRequestId;
  } else {
    delete payload.activeRequestId;
  }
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
