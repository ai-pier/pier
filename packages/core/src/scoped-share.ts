import { PierError } from './error.ts';
import type {
  ScopedProjection,
  ScopedProjectionRequest,
  ScopedSubscription,
  ScopedSubscriptionRequest,
} from './scoped-projection.ts';

export const scopedShareModes = ['read-only', 'collaborate'] as const;
export type ScopedShareMode = (typeof scopedShareModes)[number];

export const scopedResourceActions = [
  'list',
  'read',
  'read-history',
  'subscribe',
  'send-text',
] as const;
export type ScopedResourceAction = (typeof scopedResourceActions)[number];

export const SCOPED_SHARE_TOKEN_PREFIX = 'psg_';

export const scopedShareProviderKeyPattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const scopedShareIdPattern = /^[A-Za-z0-9_-]{22}$/;
export const scopedShareSecretPattern = /^[A-Za-z0-9_-]{43}$/;
export const scopedShareTokenPattern = /^psg_([a-z][a-z0-9_-]{0,31})\.([A-Za-z0-9_-]{43})$/;
export const scopedShareFragmentPattern = /^#?([a-z][a-z0-9_-]{0,31})-share=([A-Za-z0-9_-]{22})$/;
export const scopedShareEpochPattern = /^[1-9][0-9]{0,19}$/;
export const scopedShareRevisionPattern = /^(?:0|[1-9][0-9]{0,19})$/;
export const scopedShareUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const SCOPED_SHARE_LIMITS = {
  providerKeyMaxLength: 32,
  displayNameMaxLength: 64,
  passwordMinLength: 6,
  passwordMaxLength: 1024,
  sendTextMaxBytes: 16 * 1024,
  sendBodyMaxBytes: 20 * 1024,
  loginBodyMaxBytes: 8 * 1024,
  defaultShareTtlMs: 7 * 24 * 60 * 60 * 1000,
  defaultLoginTtlMs: 24 * 60 * 60 * 1000,
  maxShareTtlMs: 365 * 24 * 60 * 60 * 1000,
  idMaxLength: 160,
  resourceKindMaxLength: 64,
  generationMaxLength: 64,
  revisionMaxLength: 64,
} as const;

const SCOPED_SHARE_MODE_SET = new Set<string>(scopedShareModes);
const SCOPED_RESOURCE_ACTION_SET = new Set<string>(scopedResourceActions);
const FORBIDDEN_IDENTIFIER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const utf8Encoder = new TextEncoder();

/**
 * Authenticated scoped guest grant resolved strictly server-side.
 * `scopeId` is never chosen or overridden by the client.
 */
export interface ScopedGuestGrant {
  readonly provider: string;
  readonly scopeId: string;
  readonly shareId: string;
  readonly loginId: string;
  readonly subjectId: string;
  readonly issuerScope: string;
  readonly accessEpoch: string;
  readonly mode: ScopedShareMode;
  readonly expiresAt: number;
  readonly displayName?: string;
}

/** Opaque, scope-bounded reference to a resource inside a shared scope. */
export interface ScopedResourceRef {
  readonly kind: string;
  readonly id: string;
  readonly generation?: string;
}

/** Result of authorizing a scoped guest request against a target scope or resource. */
export interface ScopedAuthorization {
  readonly grant: ScopedGuestGrant;
  readonly resource?: ScopedResourceRef;
  readonly revision: string;
  readonly authorizationVersion: string;
  readonly hostAccessVersion?: string;
}

/** Parsed credential reference passed by the host to the owning provider. */
export interface ScopedCredentialRef {
  readonly provider: string;
  readonly tokenDigest: string;
  readonly rawToken?: string;
}

/** Host-to-provider authorization request for one concrete action. */
export interface ScopedAuthorizationRequest {
  readonly grant: ScopedGuestGrant;
  readonly action: ScopedResourceAction;
  readonly resource?: ScopedResourceRef;
  readonly routeTemplate?: string;
  readonly method?: string;
  readonly hostAccessVersion?: string;
}

/** Request to resolve an opaque guest resource reference into a host-side target identifier. */
export interface ScopedResourceTargetRequest {
  readonly grant: ScopedGuestGrant;
  readonly resource: ScopedResourceRef;
  readonly action: ScopedResourceAction;
}

/** Authoritative host-side target mapping for an opaque scoped resource reference. */
export interface ScopedResourceTarget {
  readonly resource: ScopedResourceRef;
  readonly targetId: string;
  readonly authorizationVersion: string;
  readonly bindingGeneration?: string;
}

/**
 * Server-stamped, tamper-resistant speaker origin for scoped guest messages.
 * Display names are self-declared labels and never confer authority.
 */
export interface TrustedMessageOrigin {
  readonly kind: 'guest';
  readonly subjectId: string;
  readonly displayName: string;
  readonly loginId: string;
  readonly scopeRef: string;
  readonly operationId: string;
  readonly issuedAt: number;
}

export interface ParsedScopedShareToken {
  readonly provider: string;
  readonly secret: string;
  readonly rawToken: string;
}

export interface ParsedScopedShareFragment {
  readonly provider: string;
  readonly shareId: string;
}

/** Generic presentation labels describing a scoped-share workbench view. */
export interface ScopedShareWorkbenchPresentation {
  readonly provider: string;
  readonly badgeLabel?: string;
  readonly resourceLabel?: string;
  readonly relationsTitle?: string;
  readonly documentsTitle?: string;
  readonly emptySessionsLabel?: string;
}

export interface ScopedShareLoginRequest {
  readonly password: string;
  readonly displayName: string;
}

export interface ScopedShareGuestIdentity {
  readonly subjectId: string;
  readonly loginId: string;
  readonly displayName: string;
}

export interface ScopedShareWorkspaceDescriptor {
  readonly provider: string;
  readonly projectionEndpoint: string;
  readonly eventsEndpoint: string;
  readonly title?: string;
  readonly supportsSendText: boolean;
  readonly presentation?: ScopedShareWorkbenchPresentation;
}

export interface ScopedShareLoginResponse {
  readonly token: string;
  readonly provider: string;
  readonly shareId: string;
  readonly accessEpoch: string;
  readonly mode: ScopedShareMode;
  readonly expiresAt: number;
  readonly guest: ScopedShareGuestIdentity;
  readonly workspace: ScopedShareWorkspaceDescriptor;
}

export interface ScopedShareLogoutResponse {
  readonly ok: true;
}

export type ScopedSharePreflightSeverity = 'blocking' | 'warning';

export interface ScopedSharePreflightIssue {
  readonly code: string;
  readonly message: string;
  readonly severity: ScopedSharePreflightSeverity;
  readonly resource?: ScopedResourceRef;
}

export interface ScopedSharePreflightResult {
  readonly shareable: boolean;
  readonly allowedModes: readonly ScopedShareMode[];
  readonly issues: readonly ScopedSharePreflightIssue[];
  readonly checkedAt: number;
}

export interface ScopedShareCreateRequest {
  readonly mode: ScopedShareMode;
  readonly password: string;
  readonly expiresAt?: string | null;
  readonly displayName?: string;
}

export interface ScopedShareUpdateRequest {
  readonly mode?: ScopedShareMode;
  readonly password?: string;
  readonly expiresAt?: string | null;
  readonly displayName?: string;
}

export interface ScopedShareSummary {
  readonly shareId: string;
  readonly provider: string;
  readonly mode: ScopedShareMode;
  readonly accessEpoch: string;
  readonly expiresAt: string | null;
  readonly displayName?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt?: string | null;
}

export interface ScopedShareCreatedResponse {
  readonly shareId: string;
  readonly mode: ScopedShareMode;
  readonly expiresAt: string | null;
  readonly accessEpoch: string;
  readonly fragment: string;
}

/** Minimal plain-text collaboration payload accepted from a scoped guest. */
export interface ScopedShareTextSendRequest {
  readonly requestId: string;
  readonly text: string;
}

export interface ScopedShareTextSendReceipt {
  readonly operationId: string;
  readonly resource: ScopedResourceRef;
  readonly acceptedAt: number;
  readonly origin: TrustedMessageOrigin;
}

/**
 * Host-owned credential primitives shared with scoped-share providers so
 * password verification and token generation stay consistent across backends.
 */
export interface ScopedShareCredentialHost {
  generateShareId(): string;
  generateGuestToken(provider: string): {
    readonly token: string;
    readonly tokenDigest: string;
  };
  hashToken(token: string): string;
  hashPassword(password: string): Promise<string>;
  verifyPassword(password: string, verifier: string): Promise<boolean>;
  formatFragment(provider: string, shareId: string): string;
}

export interface ScopedShareProviderLoginInput {
  readonly shareId: string;
  readonly password: string;
  readonly displayName: string;
  readonly credentials: ScopedShareCredentialHost;
  readonly clientIp?: string;
}

/**
 * Generic provider contract implemented by plugins that offer scoped sharing.
 * Core and Daemon interact strictly through this contract.
 */
export interface ScopedShareProvider {
  readonly key: string;
  resolveGuest(credential: ScopedCredentialRef): Promise<ScopedGuestGrant | undefined>;
  authorize(input: ScopedAuthorizationRequest): Promise<ScopedAuthorization>;
  readProjection(input: ScopedProjectionRequest): Promise<ScopedProjection>;
  subscribe(input: ScopedSubscriptionRequest): Promise<ScopedSubscription>;
  login?(input: ScopedShareProviderLoginInput): Promise<ScopedShareLoginResponse | undefined>;
  logout?(grant: ScopedGuestGrant): Promise<void>;
  resolveResourceTarget?(
    input: ScopedResourceTargetRequest,
  ): Promise<ScopedResourceTarget | undefined>;
  close?(): void | Promise<void>;
}

/** Host registration and credential port exposed to server plugins. */
export interface PierScopedShareHost {
  registerProvider(provider: ScopedShareProvider): () => void;
  unregisterProvider(key: string): boolean;
  readonly credentials: ScopedShareCredentialHost;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeBoundedId(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > maxLength) return false;
  return !CONTROL_CHAR_PATTERN.test(trimmed) && !FORBIDDEN_IDENTIFIER_KEYS.has(trimmed);
}

function requirePlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new PierError('invalid_request', `${label} must be an object.`, 400);
  }
  return value;
}

function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new PierError('invalid_request', `Unexpected ${label} field: ${key}.`, 400);
    }
  }
}

function requireSafeId(
  value: unknown,
  label: string,
  maxLength: number = SCOPED_SHARE_LIMITS.idMaxLength,
): string {
  if (!isSafeBoundedId(value, maxLength)) {
    throw new PierError('invalid_request', `Invalid ${label}.`, 400);
  }
  return value;
}

function requirePositiveTimestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new PierError('invalid_request', `Invalid ${label}.`, 400);
  }
  return value;
}

const RESOURCE_REF_KEYS = new Set(['kind', 'id', 'generation']);
const ORIGIN_KEYS = new Set([
  'kind',
  'subjectId',
  'displayName',
  'loginId',
  'scopeRef',
  'operationId',
  'issuedAt',
]);
const LOGIN_KEYS = new Set(['password', 'displayName']);
const SEND_KEYS = new Set(['requestId', 'text']);

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function isScopedShareMode(value: unknown): value is ScopedShareMode {
  return typeof value === 'string' && SCOPED_SHARE_MODE_SET.has(value);
}

export function isScopedResourceAction(value: unknown): value is ScopedResourceAction {
  return typeof value === 'string' && SCOPED_RESOURCE_ACTION_SET.has(value);
}

export function isValidScopedProviderKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= SCOPED_SHARE_LIMITS.providerKeyMaxLength &&
    scopedShareProviderKeyPattern.test(value) &&
    !FORBIDDEN_IDENTIFIER_KEYS.has(value)
  );
}

export function isValidScopedShareId(value: unknown): value is string {
  return typeof value === 'string' && scopedShareIdPattern.test(value);
}

export function isValidScopedEpoch(value: unknown): value is string {
  return typeof value === 'string' && scopedShareEpochPattern.test(value);
}

export function isValidScopedRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= SCOPED_SHARE_LIMITS.revisionMaxLength &&
    scopedShareRevisionPattern.test(value)
  );
}

export function isScopedShareToken(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(SCOPED_SHARE_TOKEN_PREFIX);
}

export function parseScopedShareToken(value: unknown): ParsedScopedShareToken | undefined {
  if (!isScopedShareToken(value)) return undefined;
  const match = scopedShareTokenPattern.exec(value);
  if (!match) return undefined;
  const [, provider, secret] = match;
  if (!isValidScopedProviderKey(provider) || !scopedShareSecretPattern.test(secret)) {
    return undefined;
  }
  return { provider, secret, rawToken: value };
}

export function parseScopedShareFragment(hash: unknown): ParsedScopedShareFragment | undefined {
  if (typeof hash !== 'string') return undefined;
  const match = scopedShareFragmentPattern.exec(hash);
  if (!match) return undefined;
  const [, provider, shareId] = match;
  if (!isValidScopedProviderKey(provider) || !isValidScopedShareId(shareId)) return undefined;
  return { provider, shareId };
}

export function formatScopedShareFragment(provider: string, shareId: string): string {
  if (!isValidScopedProviderKey(provider)) {
    throw new PierError('invalid_request', 'Invalid scoped share provider key.', 400);
  }
  if (!isValidScopedShareId(shareId)) {
    throw new PierError('invalid_request', 'Invalid scoped share identifier.', 400);
  }
  return `#${provider}-share=${shareId}`;
}

export function isScopedModeActionAllowed(
  mode: ScopedShareMode,
  action: ScopedResourceAction,
): boolean {
  if (!isScopedShareMode(mode) || !isScopedResourceAction(action)) return false;
  return mode === 'read-only' ? action !== 'send-text' : true;
}

export function validateScopedResourceRef(value: unknown): ScopedResourceRef {
  const record = requirePlainRecord(value, 'Scoped resource reference');
  assertOnlyKeys(record, RESOURCE_REF_KEYS, 'resource');
  const kind = requireSafeId(
    record.kind,
    'scoped resource kind',
    SCOPED_SHARE_LIMITS.resourceKindMaxLength,
  );
  const id = requireSafeId(record.id, 'scoped resource identifier');
  const generation =
    record.generation !== undefined
      ? requireSafeId(
          record.generation,
          'scoped resource generation',
          SCOPED_SHARE_LIMITS.generationMaxLength,
        )
      : undefined;
  return generation !== undefined ? { kind, id, generation } : { kind, id };
}

export function isScopedGuestGrantActive(grant: ScopedGuestGrant, nowMs = Date.now()): boolean {
  return (
    isPlainRecord(grant) &&
    Number.isFinite(nowMs) &&
    isValidScopedProviderKey(grant.provider) &&
    isSafeBoundedId(grant.scopeId, SCOPED_SHARE_LIMITS.idMaxLength) &&
    isValidScopedShareId(grant.shareId) &&
    isSafeBoundedId(grant.loginId, SCOPED_SHARE_LIMITS.idMaxLength) &&
    isSafeBoundedId(grant.subjectId, SCOPED_SHARE_LIMITS.idMaxLength) &&
    isSafeBoundedId(grant.issuerScope, SCOPED_SHARE_LIMITS.idMaxLength) &&
    isValidScopedEpoch(grant.accessEpoch) &&
    isScopedShareMode(grant.mode) &&
    typeof grant.expiresAt === 'number' &&
    Number.isFinite(grant.expiresAt) &&
    grant.expiresAt > nowMs
  );
}

export function validateScopedGuestGrant(value: unknown): ScopedGuestGrant {
  const record = requirePlainRecord(value, 'Scoped guest grant');
  if (!isValidScopedProviderKey(record.provider)) {
    throw new PierError('invalid_request', 'Invalid scoped guest grant provider.', 400);
  }
  if (!isValidScopedShareId(record.shareId)) {
    throw new PierError('invalid_request', 'Invalid scoped guest grant shareId.', 400);
  }
  if (!isValidScopedEpoch(record.accessEpoch)) {
    throw new PierError('invalid_request', 'Invalid scoped guest grant accessEpoch.', 400);
  }
  if (!isScopedShareMode(record.mode)) {
    throw new PierError('invalid_request', 'Invalid scoped guest grant mode.', 400);
  }
  const normalizedDisplayName =
    record.displayName !== undefined
      ? normalizeScopedGuestDisplayName(record.displayName)
      : undefined;
  return {
    provider: record.provider,
    scopeId: requireSafeId(record.scopeId, 'scoped guest grant scopeId'),
    shareId: record.shareId,
    loginId: requireSafeId(record.loginId, 'scoped guest grant loginId'),
    subjectId: requireSafeId(record.subjectId, 'scoped guest grant subjectId'),
    issuerScope: requireSafeId(record.issuerScope, 'scoped guest grant issuerScope'),
    accessEpoch: record.accessEpoch,
    mode: record.mode,
    expiresAt: requirePositiveTimestamp(record.expiresAt, 'scoped guest grant expiresAt'),
    ...(normalizedDisplayName !== undefined && { displayName: normalizedDisplayName }),
  };
}

export function normalizeScopedGuestDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PierError('invalid_request', 'Display name must be a non-empty string.', 400);
  }
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    throw new PierError('invalid_request', 'Display name contains disallowed control chars.', 400);
  }
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > SCOPED_SHARE_LIMITS.displayNameMaxLength) {
    throw new PierError(
      'invalid_request',
      `Display name must be between 1 and ${SCOPED_SHARE_LIMITS.displayNameMaxLength} characters.`,
      400,
    );
  }
  return normalized;
}

export function validateTrustedMessageOrigin(value: unknown): TrustedMessageOrigin {
  const record = requirePlainRecord(value, 'Trusted message origin');
  assertOnlyKeys(record, ORIGIN_KEYS, 'origin');
  if (record.kind !== 'guest') {
    throw new PierError('invalid_request', 'Trusted message origin kind must be "guest".', 400);
  }
  return {
    kind: 'guest',
    subjectId: requireSafeId(record.subjectId, 'trusted message origin subjectId'),
    displayName: normalizeScopedGuestDisplayName(record.displayName),
    loginId: requireSafeId(record.loginId, 'trusted message origin loginId'),
    scopeRef: requireSafeId(record.scopeRef, 'trusted message origin scopeRef'),
    operationId: requireSafeId(record.operationId, 'trusted message origin operationId'),
    issuedAt: requirePositiveTimestamp(record.issuedAt, 'trusted message origin issuedAt'),
  };
}

export function validateScopedShareLoginRequest(value: unknown): ScopedShareLoginRequest {
  const record = requirePlainRecord(value, 'Login payload');
  assertOnlyKeys(record, LOGIN_KEYS, 'login');
  const { password, displayName } = record;
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > SCOPED_SHARE_LIMITS.passwordMaxLength
  ) {
    throw new PierError('invalid_request', 'Password must be a bounded non-empty string.', 400);
  }
  return { password, displayName: normalizeScopedGuestDisplayName(displayName) };
}

export function validateScopedShareTextSendRequest(value: unknown): ScopedShareTextSendRequest {
  const record = requirePlainRecord(value, 'Scoped send payload');
  assertOnlyKeys(record, SEND_KEYS, 'scoped send');
  const { requestId, text } = record;
  if (typeof requestId !== 'string' || !scopedShareUuidPattern.test(requestId)) {
    throw new PierError('invalid_request', 'Scoped send requestId must be a valid UUID.', 400);
  }
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')) {
    throw new PierError(
      'invalid_request',
      'Scoped send text must be a valid non-empty string.',
      400,
    );
  }
  if (utf8ByteLength(text) > SCOPED_SHARE_LIMITS.sendTextMaxBytes) {
    throw new PierError(
      'payload_too_large',
      `Scoped send text exceeds ${SCOPED_SHARE_LIMITS.sendTextMaxBytes} UTF-8 bytes.`,
      413,
    );
  }
  return { requestId, text };
}
