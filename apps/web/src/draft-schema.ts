import type { BrokerBlockingDetails, SendInProgressDetails, TurnDelivery } from '@ai-pier/core';
import { parseSendInProgressDetails } from '@ai-pier/core';
import type { ReplySettings, SessionMention } from '@ai-pier/sdk';
import type { DraftImage } from './draft-images.ts';
import { parseDraftAttachments, type PersistedDraftAttachment } from './draft-attachments.ts';
import { parseBrokerBlockingDetails } from './runtime-reload-details.ts';

export const DRAFT_PREFIX = 'ai-pier.draft.';
export const SHARE_PREFIX = 'share:';
export const ACCOUNT_PREFIX = 'acct:';
export const EPHEMERAL_ACCOUNT_PREFIX = 'unverified:';
export const SENT_PREFIX = 'sent:';
export const NEW_SESSION_PREFIX = 'new-session';

export interface DraftAccountIdentity {
  workspaceId?: string;
  principalId?: string;
  role?: 'admin' | 'user';
}

export interface ResolveDraftScopeInput {
  access?: { id?: string; role?: 'admin' | 'user' };
  workspaceId?: string;
  unverifiedScopeId: string;
}

export function isEphemeralDraftAccountScope(scope: string): boolean {
  return scope.trim().startsWith(EPHEMERAL_ACCOUNT_PREFIX);
}

/**
 * Format a stable namespace key for the authenticated workspace + principal.
 * Never uses short-lived session tokens so same-account token rotation and
 * daemon restarts preserve drafts, while switching accounts isolates them.
 */
export function formatDraftAccountScope(identity?: DraftAccountIdentity | null): string {
  if (!identity) return '';
  const workspaceId = identity.workspaceId?.trim() ?? '';
  const principalId = identity.principalId?.trim() ?? '';
  const role = identity.role === 'user' || identity.role === 'admin' ? identity.role : undefined;
  const isDefaultLocalAdmin =
    !workspaceId && (!principalId || (principalId === 'admin' && role !== 'user'));
  if (isDefaultLocalAdmin) return '';
  const effectiveRole = role ?? (principalId && principalId !== 'admin' ? 'user' : 'admin');
  const effectivePrincipal = principalId || effectiveRole;
  return workspaceId
    ? `${workspaceId}/${effectiveRole}:${effectivePrincipal}`
    : `${effectiveRole}:${effectivePrincipal}`;
}

/**
 * Fail-closed authenticated draft scope resolution. Only an authoritative
 * `/api/access` response with a concrete principal ID and role enters a
 * persistent account namespace; any failure (5xx/network/missing principal)
 * isolates drafts into a per-session ephemeral memory-only namespace instead
 * of falling back to the default `admin` scope.
 */
export function resolveAuthenticatedDraftScope(input: ResolveDraftScopeInput): string {
  const { access, workspaceId, unverifiedScopeId } = input;
  const principalId = access?.id?.trim();
  const role = access?.role;
  if (principalId && (role === 'admin' || role === 'user')) {
    return formatDraftAccountScope({ workspaceId, principalId, role });
  }
  const safeId = unverifiedScopeId.trim() || 'ephemeral';
  return EPHEMERAL_ACCOUNT_PREFIX + safeId;
}

export interface FailedSendRecord {
  message: string;
  code?: string;
  at: number;
  requestId?: string;
  details?: BrokerBlockingDetails;
  sendInProgress?: SendInProgressDetails;
  fromCancelledPending?: boolean;
  boundCwd?: string;
  agent?: string;
  deviceId?: string;
}

export interface PendingReconcileRecord {
  requestId: string;
  at: number;
  textPreview?: string;
  state?: 'submitted' | 'unknown';
  errorMessage?: string;
}

export interface Draft {
  receiptClientId?: string;
  receiptTurnId?: string;
  deliveryMode?: 'steer' | 'queue';
  queued?: boolean;
  queuedId?: string;
  submittedAt?: number;
  acceptedAt?: number;
  images?: DraftImage[];
  attachments?: PersistedDraftAttachment[];
  mentions?: SessionMention[];
  text: string;
  /** Original user-authored text before formatting attachments (used for sent-draft restore). */
  rawText?: string;
  requestId?: string;
  /** Normalized content signature of the draft bound to `requestId`, guarding user edits on settle. */
  requestDraftSignature?: string;
  /** True when `requestId` was preserved after local pending-send cancellation for operation reconciliation. */
  requestCancelled?: boolean;
  /** Legacy single-slot cancelled request (read-compatible, migrated into `pendingReconciles`). */
  pendingReconcile?: PendingReconcileRecord;
  /** Cancelled in-flight requests reconciled independently by `requestId` when user has a new draft. */
  pendingReconciles?: PendingReconcileRecord[];
  forkRequestId?: string;
  requestSettings?: ReplySettings | null;
  requestDelivery?: TurnDelivery;
  requestSendNowIfBusy?: boolean;
  settings?: ReplySettings;
  failedSend?: FailedSendRecord;
  /** When true, the home composer draft requests a standalone session detached from automatic grouping/binding. */
  standalone?: boolean;
  /** When true, the home composer draft requests Pier MCP enabled on creation. */
  enableMcp?: boolean;
  draftVersion?: string;
  updatedAt?: number;
}

/** Single source of truth for clearing transient send-request envelope fields on a Draft. */
export const EMPTY_REQUEST_ENVELOPE = Object.freeze({
  requestId: undefined,
  requestDraftSignature: undefined,
  requestCancelled: undefined,
  requestSettings: undefined,
  requestDelivery: undefined,
  requestSendNowIfBusy: undefined,
});

/** Clears both the transient send-request envelope and any failedSend banner state. */
export const CLEARED_REQUEST_ENVELOPE = Object.freeze({
  ...EMPTY_REQUEST_ENVELOPE,
  failedSend: undefined,
});

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return (
    candidate.name === 'QuotaExceededError' ||
    candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    candidate.code === 22 ||
    candidate.code === 1014
  );
}

function draftMentions(input: unknown): SessionMention[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const list = input.filter(
    (item): item is SessionMention =>
      !!item && typeof item === 'object' && typeof (item as SessionMention).sessionId === 'string',
  );
  return list.length ? list : undefined;
}

function draftSettings(input: unknown): ReplySettings | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const { model, effort, serviceTier, permissionMode, provider } = input as Record<string, unknown>;
  const settings = {
    ...(typeof model === 'string' && model.trim() && { model }),
    ...(typeof effort === 'string' && effort.trim() && { effort }),
    ...(typeof serviceTier === 'string' &&
      serviceTier.trim() && { serviceTier: serviceTier.trim() }),
    ...(typeof permissionMode === 'string' && permissionMode.trim() && { permissionMode }),
    ...(typeof provider === 'string' && provider.trim() && { provider }),
  };
  return settings.model ||
    settings.effort ||
    settings.serviceTier ||
    settings.permissionMode ||
    settings.provider
    ? settings
    : undefined;
}

export function parseDraftImages(input: unknown): DraftImage[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const images = input.filter(
    (item): item is DraftImage =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as DraftImage).key === 'string' &&
      typeof (item as DraftImage).name === 'string' &&
      typeof (item as DraftImage).size === 'number',
  );
  return images.length ? images : undefined;
}

export function parseFailedSend(input: unknown): FailedSendRecord | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const candidate = input as Record<string, unknown>;
  if (typeof candidate.message !== 'string' || !candidate.message.trim()) return undefined;
  const at =
    typeof candidate.at === 'number' && Number.isFinite(candidate.at) ? candidate.at : undefined;
  if (at === undefined) return undefined;
  const details = parseBrokerBlockingDetails(candidate.details);
  const sendInProgress = parseSendInProgressDetails(candidate.sendInProgress);
  const fromCancelledPending = candidate.fromCancelledPending === true ? true : undefined;
  const boundCwd =
    typeof candidate.boundCwd === 'string' && candidate.boundCwd.trim()
      ? candidate.boundCwd.trim()
      : undefined;
  const agent =
    typeof candidate.agent === 'string' && candidate.agent.trim()
      ? candidate.agent.trim()
      : undefined;
  const deviceId = typeof candidate.deviceId === 'string' ? candidate.deviceId : undefined;
  return {
    message: candidate.message,
    ...(typeof candidate.code === 'string' && candidate.code.trim()
      ? { code: candidate.code }
      : {}),
    at,
    ...(typeof candidate.requestId === 'string' && candidate.requestId.trim()
      ? { requestId: candidate.requestId }
      : {}),
    ...(details ? { details } : {}),
    ...(sendInProgress ? { sendInProgress } : {}),
    ...(fromCancelledPending ? { fromCancelledPending } : {}),
    ...(boundCwd ? { boundCwd } : {}),
    ...(agent ? { agent } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
  };
}

export function parsePendingReconcile(input: unknown): PendingReconcileRecord | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const candidate = input as Record<string, unknown>;
  const requestId =
    typeof candidate.requestId === 'string' && candidate.requestId.trim()
      ? candidate.requestId.trim()
      : undefined;
  const at =
    typeof candidate.at === 'number' && Number.isFinite(candidate.at) ? candidate.at : undefined;
  if (!requestId || at === undefined) return undefined;
  const textPreview =
    typeof candidate.textPreview === 'string' && candidate.textPreview.trim()
      ? candidate.textPreview.trim().slice(0, 120)
      : undefined;
  const state =
    candidate.state === 'submitted' || candidate.state === 'unknown' ? candidate.state : undefined;
  const errorMessage =
    typeof candidate.errorMessage === 'string' && candidate.errorMessage.trim()
      ? candidate.errorMessage.trim().slice(0, 300)
      : undefined;
  return {
    requestId,
    at,
    ...(textPreview ? { textPreview } : {}),
    ...(state ? { state } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

export function parsePendingReconciles(
  listInput: unknown,
  legacySingleInput?: unknown,
): PendingReconcileRecord[] | undefined {
  const byId = new Map<string, PendingReconcileRecord>();
  const legacy = parsePendingReconcile(legacySingleInput);
  if (legacy) byId.set(legacy.requestId, legacy);
  if (Array.isArray(listInput)) {
    for (const item of listInput) {
      const parsed = parsePendingReconcile(item);
      if (parsed) byId.set(parsed.requestId, parsed);
    }
  }
  if (!byId.size) return undefined;
  return [...byId.values()];
}

export function readDraftPendingReconciles(draft: Draft): readonly PendingReconcileRecord[] {
  if (draft.pendingReconciles?.length) return draft.pendingReconciles;
  return draft.pendingReconcile ? [draft.pendingReconcile] : [];
}

export function upsertPendingReconcile(
  current: readonly PendingReconcileRecord[],
  entry: PendingReconcileRecord,
): PendingReconcileRecord[] {
  const filtered = current.filter((item) => item.requestId !== entry.requestId);
  return [...filtered, entry];
}

export function removePendingReconcile(
  current: readonly PendingReconcileRecord[],
  requestId: string,
): PendingReconcileRecord[] | undefined {
  const next = current.filter((item) => item.requestId !== requestId);
  return next.length ? next : undefined;
}

export function removePendingReconciles(
  current: readonly PendingReconcileRecord[],
  requestIds: ReadonlySet<string>,
): PendingReconcileRecord[] | undefined {
  const next = current.filter((item) => !requestIds.has(item.requestId));
  return next.length ? next : undefined;
}

export function parseDraftRecord(raw: string): Draft | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.text !== 'string') return undefined;
    const rawDelivery = parsed.requestDelivery as Record<string, unknown> | undefined;
    const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : undefined;
    const requestDelivery: TurnDelivery | undefined =
      requestId &&
      rawDelivery &&
      ((rawDelivery.mode === 'steer' && typeof rawDelivery.turnId === 'string') ||
        (rawDelivery.mode === 'queue' &&
          (rawDelivery.turnId === undefined || typeof rawDelivery.turnId === 'string')))
        ? {
            mode: rawDelivery.mode,
            ...(typeof rawDelivery.turnId === 'string' && { turnId: rawDelivery.turnId }),
          }
        : undefined;
    return {
      text: parsed.text,
      rawText: typeof parsed.rawText === 'string' ? parsed.rawText : undefined,
      receiptClientId:
        typeof parsed.receiptClientId === 'string' ? parsed.receiptClientId : undefined,
      receiptTurnId:
        typeof parsed.receiptTurnId === 'string' && parsed.receiptTurnId.trim()
          ? parsed.receiptTurnId.trim()
          : undefined,
      deliveryMode:
        parsed.deliveryMode === 'steer' || parsed.deliveryMode === 'queue'
          ? parsed.deliveryMode
          : undefined,
      queued: parsed.queued === true ? true : undefined,
      queuedId:
        typeof parsed.queuedId === 'string' && parsed.queuedId.trim() ? parsed.queuedId : undefined,
      submittedAt:
        typeof parsed.submittedAt === 'number' &&
        Number.isFinite(new Date(parsed.submittedAt).getTime())
          ? parsed.submittedAt
          : undefined,
      acceptedAt:
        typeof parsed.acceptedAt === 'number' &&
        parsed.acceptedAt > 0 &&
        Number.isFinite(new Date(parsed.acceptedAt).getTime())
          ? parsed.acceptedAt
          : undefined,
      images: parseDraftImages(parsed.images),
      attachments: parseDraftAttachments(parsed.attachments),
      mentions: draftMentions(parsed.mentions),
      requestId,
      requestDraftSignature:
        requestId && typeof parsed.requestDraftSignature === 'string'
          ? parsed.requestDraftSignature
          : undefined,
      pendingReconciles: parsePendingReconciles(parsed.pendingReconciles, parsed.pendingReconcile),
      forkRequestId:
        typeof parsed.forkRequestId === 'string' && parsed.forkRequestId.trim()
          ? parsed.forkRequestId
          : undefined,
      requestDelivery,
      requestCancelled: requestId && parsed.requestCancelled === true ? true : undefined,
      requestSendNowIfBusy: requestId && parsed.requestSendNowIfBusy === true ? true : undefined,
      requestSettings:
        parsed.requestSettings === null ? null : draftSettings(parsed.requestSettings),
      settings: draftSettings(parsed.settings),
      failedSend: parseFailedSend(parsed.failedSend),
      standalone: parsed.standalone === true ? true : undefined,
      enableMcp: parsed.enableMcp === true ? true : undefined,
      draftVersion:
        typeof parsed.draftVersion === 'string' && parsed.draftVersion.trim()
          ? parsed.draftVersion
          : undefined,
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : undefined,
    };
  } catch {
    return undefined;
  }
}

export function extractStoredMeta(raw: string): {
  updatedAt?: number;
  images: DraftImage[];
  hasRequestId: boolean;
} {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { images: [], hasRequestId: false };
    const updatedAt =
      typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : typeof parsed.submittedAt === 'number' && Number.isFinite(parsed.submittedAt)
          ? parsed.submittedAt
          : undefined;
    const hasRequestId = typeof parsed.requestId === 'string' && parsed.requestId.trim().length > 0;
    return { updatedAt, images: parseDraftImages(parsed.images) ?? [], hasRequestId };
  } catch {
    return { images: [], hasRequestId: false };
  }
}

export function hasDraftContent(draft: Draft): boolean {
  return Boolean(
    draft.text ||
    draft.images?.length ||
    draft.attachments?.length ||
    draft.mentions?.length ||
    draft.settings ||
    draft.failedSend ||
    draft.pendingReconcile ||
    draft.pendingReconciles?.length,
  );
}

export function stripScopePrefix(storageKey: string): string {
  const rest = storageKey.slice(DRAFT_PREFIX.length);
  if (rest.startsWith(SHARE_PREFIX)) {
    const secondColon = rest.indexOf(':', SHARE_PREFIX.length);
    return secondColon >= 0 ? rest.slice(secondColon + 1) : rest;
  }
  if (rest.startsWith(ACCOUNT_PREFIX)) {
    const secondColon = rest.indexOf(':', ACCOUNT_PREFIX.length);
    return secondColon >= 0 ? rest.slice(secondColon + 1) : rest;
  }
  return rest;
}

export function isKeyInDraftScope(storageKey: string, scopePrefix: string): boolean {
  if (!storageKey.startsWith(scopePrefix)) return false;
  if (scopePrefix !== DRAFT_PREFIX) return true;
  const rest = storageKey.slice(DRAFT_PREFIX.length);
  return !rest.startsWith(SHARE_PREFIX) && !rest.startsWith(ACCOUNT_PREFIX);
}

export function isSentStorageKey(storageKey: string): boolean {
  return stripScopePrefix(storageKey).startsWith(SENT_PREFIX);
}

export function isNewSessionStorageKey(storageKey: string): boolean {
  const logical = stripScopePrefix(storageKey);
  return logical === NEW_SESSION_PREFIX || logical.startsWith(NEW_SESSION_PREFIX + '.');
}

export function sentDraftId(id: string, requestId: string): string {
  return SENT_PREFIX + encodeURIComponent(id) + ':' + encodeURIComponent(requestId);
}
