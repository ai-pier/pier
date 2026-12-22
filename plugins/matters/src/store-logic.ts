import { storedDelegation } from './callback-state.ts';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import { cleanContextPacks, mergeContextPacks, parseStoredContextPacks } from './context-pack.ts';
import { parseStoredDeliveryReceipt } from './delivery-receipt.ts';
import { clampCallbackBatchWindowMs } from './callback-batching.ts';
import {
  delegationStatuses,
  matterContextModes,
  matterDefaultPermissionModes,
  matterGrantModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterStatuses,
  type CreateMatterInput,
  type DelegationStatus,
  type Matter,
  type MatterContextMode,
  type MatterDefaultPermissionMode,
  type MatterDelegation,
  type MatterEscalation,
  type MatterGrantMode,
  type MatterGrantSummary,
  type MatterMemoryEntry,
  type MatterPolicy,
  type MatterSessionBinding,
  type MatterSessionRole,
  type MatterStatus,
  type UpdateMatterInput,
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
  const rawBatchWindow = Number(row.callback_batch_window_ms ?? 0);
  const callbackBatchWindowMs =
    Number.isInteger(rawBatchWindow) &&
    rawBatchWindow > 0 &&
    rawBatchWindow <= matterLimits.maxCallbackBatchWindowMs
      ? rawBatchWindow
      : undefined;
  const contextPacks = parseStoredContextPacks(row.context_packs_json);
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
      ...(callbackBatchWindowMs !== undefined && { callbackBatchWindowMs }),
    },
    ...(contextPacks && { contextPacks }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapBinding(row: BindingRow): MatterSessionBinding {
  const receipt = parseStoredDeliveryReceipt(row.receipt_json);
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
    ...(row.handed_over_to && { handedOverTo: row.handed_over_to }),
    workState: row.work_state,
    ...(row.summary && { summary: row.summary }),
    ...(row.tags_json && { tags: JSON.parse(row.tags_json) }),
    ...(receipt && { receipt }),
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

export interface EscalationClaimTokenPayload {
  requestId: string;
  target: 'child' | 'supervisor';
  optionIndex?: number;
  customText?: string;
}

/**
 * Serialize the atomic claim token. Option tokens keep the historical
 * {requestId,target,optionIndex} shape/key order so in-flight claims survive upgrades.
 */
export function buildEscalationClaimToken(input: EscalationClaimTokenPayload): string {
  if (input.customText !== undefined) {
    return JSON.stringify({
      requestId: input.requestId,
      target: input.target,
      customText: input.customText,
    });
  }
  return JSON.stringify({
    requestId: input.requestId,
    target: input.target,
    optionIndex: input.optionIndex,
  });
}

export function parseEscalationClaimToken(raw: string): EscalationClaimTokenPayload | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed.requestId !== 'string') return undefined;
    if (parsed.target !== 'child' && parsed.target !== 'supervisor') return undefined;
    const token: EscalationClaimTokenPayload = {
      requestId: parsed.requestId,
      target: parsed.target,
    };
    if (typeof parsed.optionIndex === 'number' && Number.isInteger(parsed.optionIndex)) {
      token.optionIndex = parsed.optionIndex;
    } else if (typeof parsed.customText === 'string') {
      token.customText = parsed.customText;
    }
    return token;
  } catch {
    return undefined;
  }
}

export interface EscalationDecisionInput {
  optionIndex?: number;
  customText?: string;
}

export interface ResolvedEscalationDecision extends EscalationDecisionInput {
  optionText: string;
}

/**
 * Validate the decision against the current escalation options and return its canonical
 * text. Custom text is trimmed and length-bounded here as the store-level boundary; the route
 * performs the same checks earlier for fast 400 responses.
 */
export function resolveEscalationDecision(
  options: readonly string[] | undefined,
  decision: EscalationDecisionInput,
): ResolvedEscalationDecision {
  if (decision.customText !== undefined) {
    if (decision.optionIndex !== undefined) {
      throw new PierError('invalid_request', 'optionIndex 与 customText 只能二选一。', 400);
    }
    const customText = decision.customText.trim();
    if (!customText) {
      throw new PierError('invalid_request', '自定义拍板意见不能为空。', 400);
    }
    if (customText.length > matterLimits.escalationCustomReplyChars) {
      throw new PierError(
        'invalid_request',
        `自定义拍板意见不能超过 ${matterLimits.escalationCustomReplyChars} 字。`,
        400,
      );
    }
    return { customText, optionText: customText };
  }
  const { optionIndex } = decision;
  if (
    !Array.isArray(options) ||
    !Number.isInteger(optionIndex) ||
    (optionIndex as number) < 0 ||
    (optionIndex as number) >= options.length ||
    !options[optionIndex as number]?.trim()
  ) {
    throw new PierError('invalid_request', '拍板选项索引无效。', 400);
  }
  const index = optionIndex as number;
  return { optionIndex: index, optionText: options[index].trim() };
}

/** Same decision identity (mode + value) for requestId conflict detection. */
export function isSameEscalationDecision(
  a: EscalationDecisionInput,
  b: EscalationDecisionInput,
): boolean {
  if (a.customText !== undefined || b.customText !== undefined) {
    return (
      a.customText !== undefined && b.customText !== undefined && a.customText === b.customText
    );
  }
  return a.optionIndex === b.optionIndex;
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
    const token = parseEscalationClaimToken(row.escalation_claim_request_id);
    if (token && (token.optionIndex !== undefined || token.customText !== undefined)) {
      pendingEscalationClaim = {
        requestId: token.requestId,
        escalationRevision,
        target: token.target,
        ...(token.optionIndex !== undefined && { optionIndex: token.optionIndex }),
        ...(token.customText !== undefined && { customText: token.customText }),
      };
    }
  }
  const pendingCallback =
    typeof row.pending_callback === 'boolean'
      ? row.pending_callback
      : Number(row.pending_callback) === 1;
  const receipt = parseStoredDeliveryReceipt(row.receipt_json);
  return storedDelegation(row, {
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
    ...(receipt && { receipt }),
    ...(escalation && { escalation }),
    escalationRevision,
    ...(pendingEscalationClaim && { pendingEscalationClaim }),
    pendingCallback,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at && { completedAt: row.completed_at }),
  });
}

export function prepareCreateMatterValues(input: CreateMatterInput) {
  const title = cleanRequired(input.title, '事项标题', matterLimits.titleChars);
  const summary = cleanOptional(input.summary, '事项说明', matterLimits.summaryChars);
  const parentId = input.parentId ?? null;
  const ownerId = cleanOptionalId(input.ownerId, '事项所有者', 256) ?? null;
  const scopeKey = cleanOptionalId(input.scopeKey, '作用域标识', 128) ?? null;
  const defaultMaxAutoRounds = clampRounds(
    input.policy?.defaultMaxAutoRounds,
    matterLimits.defaultMaxAutoRounds,
  );
  const autoWakeSupervisors = input.policy?.autoWakeSupervisors ?? true;
  const defaultPermissionMode = cleanDefaultPermissionMode(
    input.policy?.defaultPermissionMode,
    undefined,
  );
  const callbackBatchWindowMs = clampCallbackBatchWindowMs(input.policy?.callbackBatchWindowMs, 0);
  const contextPacks = cleanContextPacks(input.contextPacks);
  return {
    title,
    summary,
    parentId,
    ownerId,
    scopeKey,
    defaultMaxAutoRounds,
    autoWakeSupervisors,
    defaultPermissionMode: defaultPermissionMode ?? null,
    callbackBatchWindowMs,
    contextPacksJson: contextPacks ? JSON.stringify(contextPacks) : null,
  };
}

export function prepareUpdateMatterValues(current: Matter, input: UpdateMatterInput) {
  const title =
    input.title !== undefined
      ? cleanRequired(input.title, '事项标题', matterLimits.titleChars)
      : current.title;
  const summary =
    input.summary !== undefined
      ? cleanOptional(input.summary, '事项说明', matterLimits.summaryChars)
      : current.summary;
  const parentId = input.parentId !== undefined ? input.parentId : current.parentId;
  const status = input.status ?? current.status;
  if (!matterStatuses.includes(status)) {
    throw new PierError('invalid_request', '事项状态无效。', 400);
  }
  const scopeKey =
    input.scopeKey !== undefined
      ? (cleanOptionalId(input.scopeKey, '作用域标识', 128) ?? null)
      : (current.scopeKey ?? null);
  const defaultPermissionMode = cleanDefaultPermissionMode(
    input.policy?.defaultPermissionMode,
    current.policy.defaultPermissionMode,
  );
  const callbackBatchWindowMs = clampCallbackBatchWindowMs(
    input.policy?.callbackBatchWindowMs,
    current.policy.callbackBatchWindowMs ?? 0,
  );
  const contextPacks = mergeContextPacks(current.contextPacks, input.contextPacks);
  const policy: MatterPolicy = {
    defaultMaxAutoRounds: clampRounds(
      input.policy?.defaultMaxAutoRounds,
      current.policy.defaultMaxAutoRounds,
    ),
    autoWakeSupervisors: input.policy?.autoWakeSupervisors ?? current.policy.autoWakeSupervisors,
    ...(defaultPermissionMode && { defaultPermissionMode }),
    ...(callbackBatchWindowMs > 0 && { callbackBatchWindowMs }),
  };
  return {
    title,
    summary,
    parentId,
    status,
    scopeKey,
    policy,
    callbackBatchWindowMs,
    contextPacksJson: contextPacks ? JSON.stringify(contextPacks) : null,
  };
}

export function buildEscalationPayload(input: {
  reason: string;
  options?: readonly string[];
  raisedBy?: string;
}): MatterEscalation {
  const reason = input.reason.trim();
  if (!reason || reason.length > matterLimits.escalationReasonChars) {
    throw new PierError(
      'invalid_request',
      `升级原因不能为空且不超过 ${matterLimits.escalationReasonChars} 字。`,
      400,
    );
  }
  const cleanOptions = (input.options ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, matterLimits.maxEscalationOptions)
    .map((item) => item.slice(0, matterLimits.escalationOptionChars));
  return {
    reason,
    ...(cleanOptions.length && { options: cleanOptions }),
    raisedBy: input.raisedBy?.trim() || 'coordinator',
    raisedAt: new Date().toISOString(),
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
