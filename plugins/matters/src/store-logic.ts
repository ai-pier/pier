import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import {
  delegationStatuses,
  matterContextModes,
  matterDefaultPermissionModes,
  matterGrantModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterStatuses,
  type DelegationStatus,
  type Matter,
  type MatterContextMode,
  type MatterDefaultPermissionMode,
  type MatterDelegation,
  type MatterEscalation,
  type MatterGrantMode,
  type MatterGrantSummary,
  type MatterMemoryEntry,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterStatus,
} from './model.ts';
import type {
  BindingRow,
  DelegationRow,
  MatterGrantRow,
  MatterRow,
  MemoryRow,
} from './store-types.ts';

export const activeDelegationStatusSet = new Set<DelegationStatus>([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

export function clampRounds(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > matterLimits.maxAutoRounds) {
    throw new PierError(
      'invalid_request',
      `自动推进轮次上限必须是 0 到 ${matterLimits.maxAutoRounds} 的整数。`,
      400,
    );
  }
  return value;
}

export function cleanRequired(value: string, label: string, maxChars: number): string {
  const trimmed = value.trim();
  if (!trimmed) throw new PierError('invalid_request', `${label}不能为空。`, 400);
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字。`, 400);
  }
  return trimmed;
}

export function cleanOptional(value: string | undefined, label: string, maxChars: number): string {
  const trimmed = (value ?? '').trim();
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字。`, 400);
  }
  return trimmed;
}

export function cleanDefaultPermissionMode(
  value: MatterDefaultPermissionMode | null | undefined,
  fallback?: MatterDefaultPermissionMode,
): MatterDefaultPermissionMode | undefined {
  if (value === undefined) return fallback;
  if (value === null) return undefined;
  if (!matterDefaultPermissionModes.includes(value)) {
    throw new PierError('invalid_request', '事项默认权限模式无效。', 400);
  }
  return value;
}

export function cleanOptionalId(
  value: string | null | undefined,
  label: string,
  maxChars = 128,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxChars) {
    throw new PierError('invalid_request', `${label}长度不能超过 ${maxChars} 字符。`, 400);
  }
  return trimmed;
}

export function cleanMemoryKey(rawKey: string): string {
  const key = rawKey.trim().toLowerCase();
  if (!matterMemoryKeyPattern.test(key)) {
    throw new PierError(
      'invalid_request',
      '记忆键仅支持小写字母、数字、点、横线或下划线（1-64 字符）。',
      400,
    );
  }
  return key;
}

export function cleanSessionTags(rawTags: readonly unknown[]): string[] {
  if (!Array.isArray(rawTags) || rawTags.length > matterLimits.maxSessionTags) {
    throw new PierError('invalid_request', '会话标签数量超限。', 400);
  }
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of rawTags) {
    if (typeof raw !== 'string') {
      throw new PierError('invalid_request', '会话标签格式无效。', 400);
    }
    const tag = cleanRequired(raw.replace(/\s+/g, ' '), '会话标签', matterLimits.sessionTagChars);
    const key = tag.toLowerCase();
    if (!seen.has(key)) tags.push(tag);
    seen.add(key);
  }
  return tags;
}

export const sha256Hex = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

export function signMatterGrantPayload(
  signingKey: string,
  matterId: string,
  mode: MatterGrantMode,
  payload: string,
): string {
  return createHmac('sha256', signingKey)
    .update(`matter-grant:v1:${matterId}:${mode}:${payload}`)
    .digest('base64url');
}

export function verifyMatterGrantSignature(
  signingKey: string,
  matterId: string,
  mode: MatterGrantMode,
  payload: string,
  providedSig: string,
): boolean {
  const expectedSig = signMatterGrantPayload(signingKey, matterId, mode, payload);
  const providedBuf = Buffer.from(providedSig);
  const expectedBuf = Buffer.from(expectedSig);
  return providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
}

export function mapMatterGrant(row: MatterGrantRow): MatterGrantSummary {
  return {
    grantId: row.id,
    matterId: row.matter_id,
    mode: (matterGrantModes.includes(row.mode as MatterGrantMode)
      ? row.mode
      : 'read-only') as MatterGrantMode,
    ...(row.subject && { subject: row.subject }),
    ...(row.issued_by && { issuedBy: row.issued_by }),
    expiresAt: new Date(Number(row.expires)).toISOString(),
    createdAt: row.created_at,
  };
}

export function mapMatter(row: MatterRow): Matter {
  const defaultPermissionMode =
    row.default_permission_mode &&
    matterDefaultPermissionModes.includes(
      row.default_permission_mode as MatterDefaultPermissionMode,
    )
      ? (row.default_permission_mode as MatterDefaultPermissionMode)
      : undefined;
  const autoWake =
    typeof row.auto_wake_supervisors === 'boolean'
      ? row.auto_wake_supervisors
      : Number(row.auto_wake_supervisors) === 1;
  return {
    id: row.id,
    parentId: row.parent_id,
    title: row.title,
    summary: row.summary,
    status: (matterStatuses.includes(row.status as MatterStatus)
      ? row.status
      : 'active') as MatterStatus,
    ...(row.owner_id && { ownerId: row.owner_id }),
    ...(row.scope_key && { scopeKey: row.scope_key }),
    policy: {
      defaultMaxAutoRounds: Number(row.default_max_auto_rounds),
      autoWakeSupervisors: autoWake,
      ...(defaultPermissionMode && { defaultPermissionMode }),
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapBinding(row: BindingRow): MatterSessionBinding {
  return {
    sessionId: row.session_id,
    matterId: row.matter_id,
    role: (matterSessionRoles.includes(row.role as MatterSessionRole)
      ? row.role
      : 'member') as MatterSessionRole,
    contextMode: (matterContextModes.includes(row.context_mode as MatterContextMode)
      ? row.context_mode
      : 'organize') as MatterContextMode,
    ...(row.introduced_signature && { introducedSignature: row.introduced_signature }),
    workState: row.work_state,
    ...(row.summary && { summary: row.summary }),
    ...(row.tags_json && { tags: JSON.parse(row.tags_json) }),
    ...(row.last_digest && { lastDigest: row.last_digest }),
    ...(row.last_reply_at && { lastReplyAt: row.last_reply_at }),
    ...(row.last_reply_preview && { lastReplyPreview: row.last_reply_preview }),
    ...(row.indexed_session_updated_at && {
      indexedSessionUpdatedAt: row.indexed_session_updated_at,
    }),
    ...(row.indexed_at && { indexedAt: row.indexed_at }),
    ...(row.indexed_by && { indexedBy: row.indexed_by }),
    joinedAt: row.joined_at,
    updatedAt: row.updated_at,
  };
}

export function mapMemory(row: MemoryRow): MatterMemoryEntry {
  return {
    id: row.id,
    matterId: row.matter_id,
    key: row.key,
    title: row.title,
    content: row.content,
    ...(row.updated_by && { updatedBy: row.updated_by }),
    updatedAt: row.updated_at,
  };
}

function parseEscalation(raw: string | null): MatterEscalation | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as MatterEscalation;
  } catch {
    return undefined;
  }
}

export function mapDelegation(row: DelegationRow): MatterDelegation {
  const rawEscalation = parseEscalation(row.escalation_json);
  const escalationRevision = Number(row.escalation_revision ?? 0);
  const escalation =
    rawEscalation && rawEscalation.escalationRevision === undefined && escalationRevision > 0
      ? { ...rawEscalation, escalationRevision }
      : rawEscalation;
  const status = (
    delegationStatuses.includes(row.status as DelegationStatus) ? row.status : 'active'
  ) as DelegationStatus;
  let pendingEscalationClaim: MatterDelegation['pendingEscalationClaim'];
  if (status === 'needs-human' && row.escalation_claim_request_id) {
    try {
      const parsed = JSON.parse(row.escalation_claim_request_id) as {
        requestId?: unknown;
        target?: unknown;
        optionIndex?: unknown;
      };
      if (
        typeof parsed?.requestId === 'string' &&
        (parsed.target === 'child' || parsed.target === 'supervisor') &&
        typeof parsed.optionIndex === 'number' &&
        Number.isInteger(parsed.optionIndex)
      ) {
        pendingEscalationClaim = {
          requestId: parsed.requestId,
          escalationRevision,
          target: parsed.target,
          optionIndex: parsed.optionIndex,
        };
      }
    } catch {
      /* ignore legacy non-JSON claim */
    }
  }
  const pendingCallback =
    typeof row.pending_callback === 'boolean'
      ? row.pending_callback
      : Number(row.pending_callback) === 1;
  const autoCallback =
    row.auto_callback === undefined || row.auto_callback === null
      ? true
      : typeof row.auto_callback === 'boolean'
        ? row.auto_callback
        : Number(row.auto_callback) === 1;
  return {
    id: row.id,
    matterId: row.matter_id,
    supervisorSessionId: row.supervisor_session_id,
    childSessionId: row.child_session_id,
    goal: row.goal,
    ...(row.acceptance_criteria && { acceptanceCriteria: row.acceptance_criteria }),
    status,
    autoRounds: Number(row.auto_rounds),
    maxAutoRounds: Number(row.max_auto_rounds),
    ...(row.last_child_activity && {
      lastChildActivity: row.last_child_activity as MatterDelegation['lastChildActivity'],
    }),
    ...(row.last_summary && { lastSummary: row.last_summary }),
    ...(escalation && { escalation }),
    escalationRevision,
    ...(pendingEscalationClaim && { pendingEscalationClaim }),
    pendingCallback,
    autoCallback,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at && { completedAt: row.completed_at }),
  };
}

export function hasDelegationCycleFromEdges(
  openDelegations: readonly MatterDelegation[],
  supervisorSessionId: string,
  childSessionId: string,
  ignoreDelegationId?: string,
): boolean {
  if (supervisorSessionId === childSessionId) return true;
  const childrenOf = new Map<string, string[]>();
  for (const edge of openDelegations) {
    if (ignoreDelegationId && edge.id === ignoreDelegationId) continue;
    const list = childrenOf.get(edge.supervisorSessionId);
    if (list) list.push(edge.childSessionId);
    else childrenOf.set(edge.supervisorSessionId, [edge.childSessionId]);
  }
  const visited = new Set<string>([childSessionId]);
  const queue = [childSessionId];
  while (queue.length) {
    const node = queue.shift()!;
    for (const next of childrenOf.get(node) ?? []) {
      if (next === supervisorSessionId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}
