/**
 * Generic Core primitives for Logical Session Groups (Session Groups),
 * single-active-member invariants, and stable logical target addressing.
 *
 * Strictly plugin-agnostic: zero concrete plugin identities or business labels.
 */

export const SESSION_GROUP_LOGICAL_PREFIX = 'group';
export const SESSION_GROUP_MAX_HANDOFF_HISTORY = 50;

export const sessionGroupIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const logicalTargetPrefixPattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const logicalTargetIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
export const logicalTargetPattern = /^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
export const safeSessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export interface ParsedLogicalTarget {
  readonly prefix: string;
  readonly targetId: string;
  readonly raw: string;
}

export function hasUnsafePathSegment(value: string): boolean {
  return (
    value.includes('..') || value.includes('/') || value.includes('\\') || value.includes('\0')
  );
}

export function isValidSessionGroupId(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    !hasUnsafePathSegment(value) &&
    sessionGroupIdPattern.test(value)
  );
}

export function formatGroupLogicalTarget(groupId: string): string {
  return `${SESSION_GROUP_LOGICAL_PREFIX}:${groupId}`;
}

export function parseLogicalTarget(value: string): ParsedLogicalTarget | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || hasUnsafePathSegment(trimmed)) return undefined;
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0 || colonIdx !== trimmed.lastIndexOf(':')) return undefined;
  const prefix = trimmed.slice(0, colonIdx);
  const targetId = trimmed.slice(colonIdx + 1);
  if (!logicalTargetPrefixPattern.test(prefix) || !logicalTargetIdPattern.test(targetId)) {
    return undefined;
  }
  return { prefix, targetId, raw: trimmed };
}

export function isLogicalTarget(value: string): boolean {
  return parseLogicalTarget(value) !== undefined;
}

export function isValidSessionOrLogicalTarget(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || hasUnsafePathSegment(trimmed)) return false;
  return safeSessionIdPattern.test(trimmed) || parseLogicalTarget(trimmed) !== undefined;
}

export interface SessionGroupMember {
  readonly sessionId: string;
  readonly joinedAt: string;
  readonly orderIndex: number;
}

export interface SessionGroupHandoffRecord {
  readonly id: string;
  readonly groupId: string;
  readonly fromSessionId: string;
  readonly toSessionId: string;
  readonly reason?: string;
  readonly createdAt: string;
}

export interface SessionGroup {
  readonly groupId: string;
  readonly title?: string;
  readonly activeSessionId: string;
  readonly memberSessionIds: readonly string[];
  readonly members: readonly SessionGroupMember[];
  readonly handoffHistory: readonly SessionGroupHandoffRecord[];
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionGroupListResponse {
  readonly groups: readonly SessionGroup[];
}

export interface SessionGroupSwitchContext {
  readonly groupId: string;
  readonly fromSessionId: string;
  readonly toSessionId: string;
  readonly group: SessionGroup;
  readonly reason?: string;
  readonly requestId?: string;
  /** Optional HTTP request passed from REST routes for caller-scoped authorization. */
  readonly authRequest?: unknown;
  /** True when initiated by an internal daemon/plugin system workflow without an external HTTP caller. */
  readonly internalSystem?: boolean;
}

export interface SessionGroupBeforeSwitchResult {
  /** Optional plugin-owned read-only authorization snapshot persisted with the durable sync intent. */
  readonly authorizedScope?: Readonly<Record<string, unknown>>;
}

export interface SessionGroupSwitchedContext extends SessionGroupSwitchContext {
  readonly nextGroup: SessionGroup;
  /** Durable idempotency key for post-commit synchronization and restart replay. */
  readonly operationId: string;
  /** Optional plugin-owned authorization snapshot captured during `beforeSwitch` and persisted atomically. */
  readonly authorizedScope?: Readonly<Record<string, unknown>>;
}

export interface SessionGroupDissolvedContext {
  readonly groupId: string;
  readonly removedSessionId: string;
  readonly promotedSessionId?: string;
  readonly previousMemberSessionIds: readonly string[];
  readonly previousActiveSessionId: string;
  readonly reason?: string;
  /** Durable idempotency key for post-commit dissolution replay. */
  readonly operationId: string;
}

export interface SessionGroupSwitchHook {
  /** Strictly read-only pre-commit guard (authorization and invariant checks). Must not mutate external state. */
  beforeSwitch?(
    ctx: SessionGroupSwitchContext,
  ): void | SessionGroupBeforeSwitchResult | Promise<void | SessionGroupBeforeSwitchResult>;
  /** Post-commit notification invoked after durable commit and replayed on restart until completed. */
  onSwitched?(ctx: SessionGroupSwitchedContext): void | Promise<void>;
  /** Post-commit notification invoked when a group dissolves (<= 1 member remaining) and replayed until completed. */
  onDissolved?(ctx: SessionGroupDissolvedContext): void | Promise<void>;
}

export interface LogicalTargetResolution {
  readonly targetSessionId: string;
  readonly groupId?: string;
  readonly logicalTarget: string;
  readonly reason?: string;
}

export type LogicalTargetResolver = (
  targetId: string,
  rawTarget: string,
) => LogicalTargetResolution | undefined | Promise<LogicalTargetResolution | undefined>;

export interface SessionGroupCreateOrJoinInput {
  readonly groupId?: string;
  readonly title?: string;
  readonly activeSessionId: string;
  readonly memberSessionIds: readonly string[];
  readonly activateSessionId?: string;
  readonly reason?: string;
  readonly requestId?: string;
  readonly authRequest?: unknown;
  readonly internalSystem?: boolean;
  /** Optional server-enforced optimistic precondition: fail 409 if an existing group is hit. */
  readonly expectNewGroup?: boolean;
  /** Optional server-enforced optimistic precondition: bind write to authorized groupId. */
  readonly expectedGroupId?: string;
  /** Optional server-enforced optimistic precondition: bind write to authorized group revision. */
  readonly expectedRevision?: number;
  /** Optional server-enforced optimistic precondition: bind write to authorized activeSessionId. */
  readonly expectedActiveSessionId?: string;
}

export interface SessionGroupSwitchInput {
  readonly expectedActiveSessionId?: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly requestId?: string;
  readonly authRequest?: unknown;
  readonly internalSystem?: boolean;
}

export interface SessionGroupDetachInput {
  readonly expectedRevision?: number;
  readonly promoteSessionId?: string;
  readonly strictPromote?: boolean;
  readonly reason?: string;
  readonly requestId?: string;
  readonly authRequest?: unknown;
  readonly internalSystem?: boolean;
}

export interface SessionGroupDetachResult {
  readonly dissolved: boolean;
  readonly group?: SessionGroup;
  readonly promotedSessionId?: string;
  readonly removedSessionId: string;
}

export interface SessionGroupHostService {
  getByGroupId(groupId: string): Promise<SessionGroup | undefined>;
  getBySessionId(sessionId: string): Promise<SessionGroup | undefined>;
  list(): Promise<SessionGroup[]>;
  createOrJoin(input: SessionGroupCreateOrJoinInput): Promise<SessionGroup>;
  switchActive(
    groupId: string,
    toSessionId: string,
    options?: SessionGroupSwitchInput,
  ): Promise<SessionGroup>;
  detachMember(
    groupId: string,
    sessionId: string,
    options?: SessionGroupDetachInput,
  ): Promise<SessionGroupDetachResult>;
}
