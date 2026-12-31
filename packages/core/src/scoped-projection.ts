import { PierError } from './error.ts';
import {
  isValidScopedEpoch,
  isValidScopedRevision,
  validateScopedResourceRef,
  validateTrustedMessageOrigin,
  type ScopedAuthorization,
  type ScopedGuestGrant,
  type ScopedResourceRef,
  type TrustedMessageOrigin,
} from './scoped-share.ts';

export const SCOPED_PROJECTION_SCHEMA_VERSION = 1;

export const SCOPED_PROJECTION_LIMITS = {
  defaultSessionPageSize: 50,
  defaultRelationPageSize: 50,
  defaultDocumentPageSize: 20,
  defaultMessagePageSize: 50,
  maxIncrementalBatchSize: 64,
  targetProjectionBytes: 128 * 1024,
  maxProjectionBytes: 256 * 1024,
  maxCursorLength: 256,
} as const;

export const scopedChangeEventKinds = [
  'ready',
  'session-upsert',
  'session-remove',
  'message-delta',
  'relation-updated',
  'document-updated',
  'document-removed',
  'reset',
  'revoked',
] as const;
export type ScopedChangeEventKind = (typeof scopedChangeEventKinds)[number];

const SCOPED_CHANGE_EVENT_KIND_SET = new Set<string>(scopedChangeEventKinds);
const SCOPED_EVENT_CURSOR_PATTERN =
  /^v1:(0|[1-9][0-9]{0,19}):(0|[1-9][0-9]{0,9}):(0|[1-9][0-9]{0,19}):([1-9][0-9]{0,19})$/;

export type ScopedSessionActivityState =
  | 'running'
  | 'waiting-approval'
  | 'waiting-input'
  | 'idle'
  | 'failed'
  | 'interrupted'
  | 'unknown';

export interface ScopedApprovalProjection {
  readonly status: 'waiting-approval' | 'resolved' | 'none';
  readonly approvalRequired: boolean;
}

export interface ScopedProjectionResource {
  readonly id: string;
  readonly title: string;
  readonly summary?: string;
}

/** Explicit allowlist summary of a session inside a shared scope. */
export interface ScopedSessionSummary {
  readonly ref: ScopedResourceRef;
  readonly title: string;
  readonly role?: 'lead' | 'member';
  readonly status: 'active' | 'done';
  readonly activityState: ScopedSessionActivityState;
  readonly updatedAt?: string;
  readonly canSendText: boolean;
  readonly approval?: ScopedApprovalProjection;
}

/** Explicit allowlist projection of a directed relationship/progress record within a shared scope. */
export interface ScopedRelation {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly status: string;
  readonly sourceRef?: ScopedResourceRef;
  readonly targetRef?: ScopedResourceRef;
  readonly progress?: string;
  readonly approval?: ScopedApprovalProjection;
  readonly revision: string;
  readonly updatedAt?: string;
}

/** Explicit allowlist projection of a shared document/note inside a scope. */
export interface ScopedDocument {
  readonly id: string;
  readonly key?: string;
  readonly title: string;
  readonly content?: string;
  readonly summary?: string;
  readonly revision: string;
  readonly updatedAt?: string;
}

export type ScopedMessageOrigin =
  | TrustedMessageOrigin
  | { readonly kind: 'owner' | 'assistant' | 'system' };

/** Explicit allowlist projection of one message in a scoped session timeline. */
export interface ScopedMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly text: string;
  readonly at?: string;
  readonly origin?: ScopedMessageOrigin;
  readonly provisional?: boolean;
}

export interface ScopedMessagePage {
  readonly resource: ScopedResourceRef;
  readonly revision: string;
  readonly authorizationVersion: string;
  readonly messages: readonly ScopedMessage[];
  readonly nextCursor?: string;
  readonly canSendText: boolean;
}

export interface ScopedProjectionPageInfo {
  readonly nextCursor?: string;
  readonly hasMore: boolean;
}

/**
 * Generic scope-bounded workspace projection returned by a `ScopedShareProvider`.
 * Implementations MUST construct this DTO via explicit field allowlisting.
 */
export interface ScopedProjection {
  readonly schemaVersion: typeof SCOPED_PROJECTION_SCHEMA_VERSION;
  readonly revision: string;
  readonly authorizationVersion: string;
  readonly hostAccessVersion?: string;
  readonly resource: ScopedProjectionResource;
  readonly sessions: readonly ScopedSessionSummary[];
  readonly relations: readonly ScopedRelation[];
  readonly documents: readonly ScopedDocument[];
  readonly capabilities: {
    readonly sendText: boolean;
  };
  readonly pages?: {
    readonly sessions?: ScopedProjectionPageInfo;
    readonly relations?: ScopedProjectionPageInfo;
    readonly documents?: ScopedProjectionPageInfo;
  };
  readonly etag?: string;
}

/**
 * Composite version fence joining provider authorization version, host resource
 * access version, and share access epoch. Any mismatch must fail closed.
 */
export interface ScopeAuthorizationVersion {
  readonly authorizationVersion: string;
  readonly hostAccessVersion: string;
  readonly accessEpoch: string;
}

/** Scope-local incremental stream cursor (never a global event-store cursor). */
export interface ScopedEventCursor {
  readonly revision: string;
  readonly ordinal: number;
  readonly authorizationVersion: string;
  readonly accessEpoch: string;
}

export interface ScopedChangeEventBase {
  readonly revision: string;
  readonly ordinal?: number;
  readonly cursor?: string;
  readonly authorizationVersion: string;
}

export type ScopedResetReason = 'cursor_expired' | 'authorization_changed' | 'resync_required';
export type ScopedRevokeReason = 'revoked' | 'expired' | 'epoch_changed' | 'scope_unavailable';

export type ScopedChangeEvent =
  | (ScopedChangeEventBase & {
      readonly kind: 'ready';
    })
  | (ScopedChangeEventBase & {
      readonly kind: 'session-upsert';
      readonly session: ScopedSessionSummary;
    })
  | (ScopedChangeEventBase & {
      readonly kind: 'session-remove';
      readonly resource: ScopedResourceRef;
    })
  | (ScopedChangeEventBase & {
      readonly kind: 'message-delta';
      readonly resource: ScopedResourceRef;
      readonly message: ScopedMessage;
      readonly mode?: 'append' | 'replace';
    })
  | (ScopedChangeEventBase & {
      readonly kind: 'relation-updated';
      readonly relation: ScopedRelation;
    })
  | (ScopedChangeEventBase & {
      readonly kind: 'document-updated';
      readonly document: ScopedDocument;
    })
  | (ScopedChangeEventBase & {
      readonly kind: 'document-removed';
      readonly documentId: string;
    })
  | (ScopedChangeEventBase & {
      readonly kind: 'reset';
      readonly reason: ScopedResetReason;
    })
  | {
      readonly kind: 'revoked';
      readonly reason?: ScopedRevokeReason;
    };

export interface ScopedProjectionRequest {
  readonly grant: ScopedGuestGrant;
  readonly authorization: ScopedAuthorization;
  readonly ifNoneMatch?: string;
  readonly cursors?: {
    readonly sessions?: string;
    readonly relations?: string;
    readonly documents?: string;
  };
  readonly limits?: {
    readonly sessions?: number;
    readonly relations?: number;
    readonly documents?: number;
  };
}

export interface ScopedSubscriptionRequest {
  readonly grant: ScopedGuestGrant;
  readonly authorization: ScopedAuthorization;
  readonly afterCursor?: string;
  readonly signal?: AbortSignal;
  readonly onEvent: (event: ScopedChangeEvent) => void;
  readonly onError?: (error: Error) => void;
}

export interface ScopedSubscription {
  readonly revision: string;
  readonly authorizationVersion: string;
  close(): void | Promise<void>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isScopedChangeEventKind(value: unknown): value is ScopedChangeEventKind {
  return typeof value === 'string' && SCOPED_CHANGE_EVENT_KIND_SET.has(value);
}

export function compareScopeRevisions(a: string, b: string): -1 | 0 | 1 {
  if (!isValidScopedRevision(a) || !isValidScopedRevision(b)) {
    throw new PierError('invalid_request', 'Scope revisions must be non-negative integers.', 400);
  }
  const left = BigInt(a);
  const right = BigInt(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function isValidScopeAuthorizationVersion(
  value: unknown,
): value is ScopeAuthorizationVersion {
  if (!isPlainRecord(value)) return false;
  return (
    isValidScopedRevision(value.authorizationVersion) &&
    isValidScopedRevision(value.hostAccessVersion) &&
    isValidScopedEpoch(value.accessEpoch)
  );
}

export function sameScopeAuthorizationVersion(
  a: ScopeAuthorizationVersion,
  b: ScopeAuthorizationVersion,
): boolean {
  if (!isValidScopeAuthorizationVersion(a) || !isValidScopeAuthorizationVersion(b)) {
    return false;
  }
  return (
    a.authorizationVersion === b.authorizationVersion &&
    a.hostAccessVersion === b.hostAccessVersion &&
    a.accessEpoch === b.accessEpoch
  );
}

export function formatScopedEventCursor(cursor: ScopedEventCursor): string {
  if (
    !isValidScopedRevision(cursor.revision) ||
    !Number.isSafeInteger(cursor.ordinal) ||
    cursor.ordinal < 0 ||
    cursor.ordinal > 9_999_999_999 ||
    !isValidScopedRevision(cursor.authorizationVersion) ||
    !isValidScopedEpoch(cursor.accessEpoch)
  ) {
    throw new PierError('invalid_request', 'Invalid scoped event cursor.', 400);
  }
  const encoded = `v1:${cursor.revision}:${cursor.ordinal}:${cursor.authorizationVersion}:${cursor.accessEpoch}`;
  if (encoded.length > SCOPED_PROJECTION_LIMITS.maxCursorLength) {
    throw new PierError('invalid_request', 'Scoped event cursor exceeds maximum length.', 400);
  }
  return encoded;
}

export function parseScopedEventCursor(raw: unknown): ScopedEventCursor | undefined {
  if (typeof raw !== 'string' || raw.length > SCOPED_PROJECTION_LIMITS.maxCursorLength) {
    return undefined;
  }
  const match = SCOPED_EVENT_CURSOR_PATTERN.exec(raw);
  if (!match) return undefined;
  const revision = match[1];
  const ordinal = Number(match[2]);
  const authorizationVersion = match[3];
  const accessEpoch = match[4];
  if (
    !Number.isSafeInteger(ordinal) ||
    !isValidScopedRevision(revision) ||
    !isValidScopedRevision(authorizationVersion) ||
    !isValidScopedEpoch(accessEpoch)
  ) {
    return undefined;
  }
  return { revision, ordinal, authorizationVersion, accessEpoch };
}

function validateBaseEventFields(record: Record<string, unknown>): void {
  if (!isValidScopedRevision(record.revision)) {
    throw new PierError('invalid_request', 'Scoped change event requires a valid revision.', 400);
  }
  if (!isValidScopedRevision(record.authorizationVersion)) {
    throw new PierError(
      'invalid_request',
      'Scoped change event requires a valid authorizationVersion.',
      400,
    );
  }
  if (
    record.ordinal !== undefined &&
    (typeof record.ordinal !== 'number' ||
      !Number.isSafeInteger(record.ordinal) ||
      record.ordinal < 0)
  ) {
    throw new PierError('invalid_request', 'Scoped change event ordinal must be >= 0.', 400);
  }
  if (record.cursor !== undefined && !parseScopedEventCursor(record.cursor)) {
    throw new PierError('invalid_request', 'Scoped change event carries an invalid cursor.', 400);
  }
}

export function validateScopedChangeEvent(value: unknown): ScopedChangeEvent {
  if (!isPlainRecord(value) || !isScopedChangeEventKind(value.kind)) {
    throw new PierError('invalid_request', 'Invalid scoped change event.', 400);
  }
  if (value.kind === 'revoked') {
    for (const key of Object.keys(value)) {
      if (key !== 'kind' && key !== 'reason') {
        throw new PierError(
          'invalid_request',
          `Revoked event must not carry extra field "${key}".`,
          400,
        );
      }
    }
    if (
      value.reason !== undefined &&
      value.reason !== 'revoked' &&
      value.reason !== 'expired' &&
      value.reason !== 'epoch_changed' &&
      value.reason !== 'scope_unavailable'
    ) {
      throw new PierError('invalid_request', 'Invalid revoked event reason.', 400);
    }
    return value as ScopedChangeEvent;
  }

  validateBaseEventFields(value);

  switch (value.kind) {
    case 'ready':
      return value as ScopedChangeEvent;
    case 'session-remove':
      validateScopedResourceRef(value.resource);
      return value as ScopedChangeEvent;
    case 'session-upsert':
      if (!isPlainRecord(value.session)) {
        throw new PierError('invalid_request', 'session-upsert requires a session object.', 400);
      }
      validateScopedResourceRef(value.session.ref);
      if (
        typeof value.session.title !== 'string' ||
        (value.session.status !== 'active' && value.session.status !== 'done') ||
        typeof value.session.canSendText !== 'boolean'
      ) {
        throw new PierError(
          'invalid_request',
          'session-upsert requires valid title, status, and canSendText fields.',
          400,
        );
      }
      return value as ScopedChangeEvent;
    case 'message-delta':
      validateScopedResourceRef(value.resource);
      if (value.mode !== undefined && value.mode !== 'append' && value.mode !== 'replace') {
        throw new PierError(
          'invalid_request',
          'message-delta mode must be append or replace.',
          400,
        );
      }
      if (
        !isPlainRecord(value.message) ||
        typeof value.message.id !== 'string' ||
        !value.message.id ||
        (value.message.role !== 'user' &&
          value.message.role !== 'assistant' &&
          value.message.role !== 'system') ||
        typeof value.message.text !== 'string'
      ) {
        throw new PierError('invalid_request', 'message-delta requires a valid message.', 400);
      }
      if (value.message.origin !== undefined) {
        if (!isPlainRecord(value.message.origin)) {
          throw new PierError('invalid_request', 'Invalid message origin.', 400);
        }
        if (value.message.origin.kind === 'guest') {
          validateTrustedMessageOrigin(value.message.origin);
        } else if (
          value.message.origin.kind !== 'owner' &&
          value.message.origin.kind !== 'assistant' &&
          value.message.origin.kind !== 'system'
        ) {
          throw new PierError('invalid_request', 'Invalid message origin kind.', 400);
        }
      }
      return value as ScopedChangeEvent;
    case 'relation-updated':
      if (
        !isPlainRecord(value.relation) ||
        typeof value.relation.id !== 'string' ||
        !value.relation.id ||
        !isValidScopedRevision(value.relation.revision)
      ) {
        throw new PierError('invalid_request', 'relation-updated requires a valid relation.', 400);
      }
      return value as ScopedChangeEvent;
    case 'document-updated':
      if (
        !isPlainRecord(value.document) ||
        typeof value.document.id !== 'string' ||
        !value.document.id ||
        !isValidScopedRevision(value.document.revision)
      ) {
        throw new PierError('invalid_request', 'document-updated requires a valid document.', 400);
      }
      return value as ScopedChangeEvent;
    case 'document-removed':
      if (typeof value.documentId !== 'string' || !value.documentId.trim()) {
        throw new PierError(
          'invalid_request',
          'document-removed requires a non-empty documentId.',
          400,
        );
      }
      return value as ScopedChangeEvent;
    case 'reset':
      if (
        value.reason !== 'cursor_expired' &&
        value.reason !== 'authorization_changed' &&
        value.reason !== 'resync_required'
      ) {
        throw new PierError('invalid_request', 'Invalid reset event reason.', 400);
      }
      return value as ScopedChangeEvent;
  }
}
