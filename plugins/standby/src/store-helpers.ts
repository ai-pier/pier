import { join } from 'node:path';
import { PierError, type TrustDomain } from '@ai-pier/core';
import {
  DEFAULT_HYSTERESIS_MINUTES,
  DEFAULT_RECOVERY_MIN_REMAIN_PCT,
  defaultStandbyPolicy,
  normalizeProviderId,
  type StandbyDuty,
  type StandbyDutyStatus,
  type StandbyEventKind,
  type StandbyEventRecord,
  type StandbyMatterOverride,
  type StandbyPendingAction,
  type StandbyPolicy,
  type StandbyPolicyPutInput,
  type StandbyPoolEntry,
  type StandbyRoleScope,
  type StandbyTargetKind,
  type StandbyWorkerDuty,
} from './model.ts';
import {
  normalizeLinkedRecipe,
  normalizeRecipeLinks,
  validateAndMergeRecipeLinks,
} from './recipe-links.ts';

export const ACTIVE_DUTY_STATUS_SQL = "('switching', 'on_duty', 'origin_recovered')";

export function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; errcode?: unknown; message?: unknown };
  if (rec.code === '23505') return true;
  if (rec.errcode === 2067 || rec.errcode === 1555) return true;
  if (typeof rec.message === 'string' && rec.message.includes('UNIQUE constraint failed')) {
    return true;
  }
  return false;
}

export function mapUniqueConstraintError(err: unknown): never {
  if (isUniqueConstraintError(err)) {
    throw new PierError(
      'standby_switch_in_progress',
      '该会话或事项已有活跃的顶班记录或正在切换通道。',
      409,
    );
  }
  throw err;
}

export interface PolicyRow {
  id: number;
  policy_json: string;
  revision: number;
  updated_at: string;
}

export interface DutyRow {
  id: string;
  matter_id: string | null;
  target_kind: string;
  origin_session_id: string;
  standby_session_id: string;
  origin_channel_key: string;
  origin_label: string;
  standby_channel_key: string;
  standby_label: string;
  origin_agent: string;
  origin_provider: string;
  origin_model: string | null;
  origin_effort: string | null;
  standby_agent: string;
  standby_provider: string;
  standby_model: string | null;
  standby_effort: string | null;
  trust_domain: string | null;
  role_scope?: string | null;
  group_id?: string | null;
  status: string;
  switched_at: string;
  recovered_at: string | null;
  returned_at: string | null;
  last_reason: string | null;
  dismissed_return_at: string | null;
  pending_request_id: string | null;
  pending_action: string | null;
  pending_from_session_id: string | null;
  pending_target_channel_key: string | null;
  pending_target_label: string | null;
  pending_target_agent: string | null;
  pending_target_provider: string | null;
  pending_target_model: string | null;
  pending_target_effort: string | null;
  pending_reason: string | null;
  pending_previous_status: string | null;
  next_recovery_check_at: string | null;
  updated_at: string;
}

export interface EventRow {
  id: string;
  kind: string;
  duty_id: string | null;
  session_id: string | null;
  matter_id: string | null;
  origin_channel_key: string | null;
  target_channel_key: string | null;
  reason: string | null;
  detail: string | null;
  created_at: string;
}

export function resolveStandbyDataDir(stateDir: string): string {
  return join(stateDir, 'standby');
}

export function standbyDatabaseFile(stateDir: string): string {
  return join(resolveStandbyDataDir(stateDir), 'standby.sqlite');
}

export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizePool(entries: unknown): StandbyPoolEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: StandbyPoolEntry[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<StandbyPoolEntry>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const agent = typeof item.agent === 'string' ? item.agent.trim() : '';
    if (!id || !agent || seen.has(id)) continue;
    seen.add(id);
    const provider = normalizeProviderId(item.provider);
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
    out.push({
      id,
      label,
      agent,
      provider,
      ...(typeof item.model === 'string' && item.model.trim() && { model: item.model.trim() }),
      ...(typeof item.effort === 'string' && item.effort.trim() && { effort: item.effort.trim() }),
      ...(item.trustDomain && { trustDomain: item.trustDomain }),
    });
  }
  return out;
}

function normalizeMatterOverrides(raw: unknown): Record<string, StandbyMatterOverride> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, StandbyMatterOverride> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const id = key.trim();
    if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const item = value as Partial<StandbyMatterOverride>;
    out[id] = {
      ...(typeof item.enabled === 'boolean' && { enabled: item.enabled }),
      ...(Array.isArray(item.priorityPool) && { priorityPool: normalizePool(item.priorityPool) }),
      ...(item.trustDomain && { trustDomain: item.trustDomain }),
    };
  }
  return out;
}

export function hydratePolicyRow(row: PolicyRow | undefined): StandbyPolicy {
  if (!row) return defaultStandbyPolicy();
  const parsed = parseJsonSafe<Partial<StandbyPolicy>>(row.policy_json, {});
  const base = defaultStandbyPolicy(row.updated_at);
  return {
    enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : base.enabled,
    scope: parsed.scope === 'selected' ? 'selected' : 'all_coordinators',
    selectedMatterIds: Array.isArray(parsed.selectedMatterIds)
      ? [
          ...new Set(
            parsed.selectedMatterIds.filter(
              (x): x is string => typeof x === 'string' && Boolean(x.trim()),
            ),
          ),
        ]
      : [],
    matterOverrides: normalizeMatterOverrides(parsed.matterOverrides),
    priorityPool: normalizePool(parsed.priorityPool),
    hysteresisMinutes:
      typeof parsed.hysteresisMinutes === 'number' && Number.isFinite(parsed.hysteresisMinutes)
        ? Math.max(0, Math.min(1440, Math.trunc(parsed.hysteresisMinutes)))
        : DEFAULT_HYSTERESIS_MINUTES,
    recoveryMinRemainPct:
      typeof parsed.recoveryMinRemainPct === 'number' &&
      Number.isFinite(parsed.recoveryMinRemainPct)
        ? Math.max(0, Math.min(100, Math.trunc(parsed.recoveryMinRemainPct)))
        : DEFAULT_RECOVERY_MIN_REMAIN_PCT,
    returnMode: parsed.returnMode === 'auto_idle' ? 'auto_idle' : 'confirm',
    strictTrustDomain:
      typeof parsed.strictTrustDomain === 'boolean' ? parsed.strictTrustDomain : true,
    ...(parsed.linkedRecipe !== undefined && {
      linkedRecipe: normalizeLinkedRecipe(parsed.linkedRecipe) ?? null,
    }),
    ...(parsed.recipeLinks !== undefined && {
      recipeLinks: normalizeRecipeLinks(parsed.recipeLinks),
    }),
    revision: typeof row.revision === 'number' && row.revision >= 1 ? row.revision : 1,
    updatedAt: row.updated_at,
  };
}

export function mergeStandbyPolicy(
  current: StandbyPolicy,
  patch: StandbyPolicyPutInput,
  nowIso: string,
): StandbyPolicy {
  const { linkedRecipe, recipeLinks } = validateAndMergeRecipeLinks(current, patch);
  return {
    enabled: patch.enabled ?? current.enabled,
    scope: patch.scope ?? current.scope,
    selectedMatterIds:
      patch.selectedMatterIds !== undefined
        ? [...new Set(patch.selectedMatterIds.map((id) => id.trim()).filter(Boolean))]
        : [...current.selectedMatterIds],
    matterOverrides:
      patch.matterOverrides !== undefined
        ? normalizeMatterOverrides(patch.matterOverrides)
        : normalizeMatterOverrides(current.matterOverrides),
    priorityPool:
      patch.priorityPool !== undefined
        ? normalizePool(patch.priorityPool)
        : normalizePool(current.priorityPool),
    hysteresisMinutes: patch.hysteresisMinutes ?? current.hysteresisMinutes,
    recoveryMinRemainPct: patch.recoveryMinRemainPct ?? current.recoveryMinRemainPct,
    returnMode: patch.returnMode ?? current.returnMode,
    strictTrustDomain: patch.strictTrustDomain ?? current.strictTrustDomain,
    ...(linkedRecipe !== undefined && { linkedRecipe }),
    ...(Object.keys(recipeLinks).length > 0 && { recipeLinks }),
    revision: current.revision + 1,
    updatedAt: nowIso,
  };
}

export function hydrateWorkerStandbyRow(
  row: { state_json: string | null } | undefined,
): StandbyWorkerDuty | null {
  if (!row?.state_json) return null;
  const parsed = parseJsonSafe<Partial<StandbyWorkerDuty> | null>(row.state_json, null);
  if (
    !parsed ||
    !parsed.id ||
    (parsed.status !== 'on_duty' && parsed.status !== 'origin_recovered')
  ) {
    return null;
  }
  const revision =
    typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) && parsed.revision >= 1
      ? Math.trunc(parsed.revision)
      : 1;
  return { ...(parsed as StandbyWorkerDuty), revision };
}

export function matchesWorkerStandbyExpected(
  current: StandbyWorkerDuty | null,
  expected: import('./store-types.ts').WorkerStandbyExpected,
): boolean {
  if (expected.absent) return current === null;
  if (!current) return false;
  if (expected.dutyId !== undefined && current.id !== expected.dutyId) return false;
  if (expected.status !== undefined && current.status !== expected.status) return false;
  if (expected.revision !== undefined && (current.revision ?? 1) !== expected.revision) {
    return false;
  }
  return true;
}

export function nextWorkerStandbyState(
  current: StandbyWorkerDuty | null,
  next: StandbyWorkerDuty | null,
): StandbyWorkerDuty | null {
  if (!next) return null;
  const nextRevision = (current?.revision ?? 0) + 1;
  return { ...next, revision: nextRevision };
}

export function normalizeRedirectSessionIds(sessionIds: readonly string[]): string[] {
  return [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))];
}

export function mapDutyRow(row: DutyRow): StandbyDuty {
  return {
    id: row.id,
    ...(row.matter_id && { matterId: row.matter_id }),
    targetKind: row.target_kind as StandbyTargetKind,
    originSessionId: row.origin_session_id,
    standbySessionId: row.standby_session_id,
    originChannelKey: row.origin_channel_key,
    originLabel: row.origin_label,
    standbyChannelKey: row.standby_channel_key,
    standbyLabel: row.standby_label,
    originAgent: row.origin_agent,
    originProvider: row.origin_provider,
    ...(row.origin_model && { originModel: row.origin_model }),
    ...(row.origin_effort && { originEffort: row.origin_effort }),
    standbyAgent: row.standby_agent,
    standbyProvider: row.standby_provider,
    ...(row.standby_model && { standbyModel: row.standby_model }),
    ...(row.standby_effort && { standbyEffort: row.standby_effort }),
    ...(row.trust_domain && { trustDomain: row.trust_domain as TrustDomain }),
    ...(row.role_scope && { roleScope: row.role_scope as StandbyRoleScope }),
    ...(row.group_id && { groupId: row.group_id }),
    status: row.status as StandbyDutyStatus,
    switchedAt: row.switched_at,
    ...(row.recovered_at && { recoveredAt: row.recovered_at }),
    ...(row.returned_at && { returnedAt: row.returned_at }),
    ...(row.last_reason && { lastReason: row.last_reason }),
    ...(row.dismissed_return_at && { dismissedReturnAt: row.dismissed_return_at }),
    ...(row.pending_request_id && { pendingRequestId: row.pending_request_id }),
    ...(row.pending_action && { pendingAction: row.pending_action as StandbyPendingAction }),
    ...(row.pending_from_session_id && { pendingFromSessionId: row.pending_from_session_id }),
    ...(row.pending_target_channel_key && {
      pendingTargetChannelKey: row.pending_target_channel_key,
    }),
    ...(row.pending_target_label && { pendingTargetLabel: row.pending_target_label }),
    ...(row.pending_target_agent && { pendingTargetAgent: row.pending_target_agent }),
    ...(row.pending_target_provider && { pendingTargetProvider: row.pending_target_provider }),
    ...(row.pending_target_model && { pendingTargetModel: row.pending_target_model }),
    ...(row.pending_target_effort && { pendingTargetEffort: row.pending_target_effort }),
    ...(row.pending_reason && { pendingReason: row.pending_reason }),
    ...((row.pending_previous_status === 'on_duty' ||
      row.pending_previous_status === 'origin_recovered') && {
      pendingPreviousStatus: row.pending_previous_status,
    }),
    ...(row.next_recovery_check_at && { nextRecoveryCheckAt: row.next_recovery_check_at }),
    updatedAt: row.updated_at,
  };
}

export function mapEventRow(row: EventRow): StandbyEventRecord {
  return {
    id: row.id,
    kind: row.kind as StandbyEventKind,
    ...(row.duty_id && { dutyId: row.duty_id }),
    ...(row.session_id && { sessionId: row.session_id }),
    ...(row.matter_id && { matterId: row.matter_id }),
    ...(row.origin_channel_key && { originChannelKey: row.origin_channel_key }),
    ...(row.target_channel_key && { targetChannelKey: row.target_channel_key }),
    ...(row.reason && { reason: row.reason }),
    ...(row.detail && { detail: row.detail }),
    createdAt: row.created_at,
  };
}

export const DUTY_MIGRATION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['pending_request_id', 'TEXT'],
  ['pending_action', 'TEXT'],
  ['pending_from_session_id', 'TEXT'],
  ['pending_target_channel_key', 'TEXT'],
  ['pending_target_label', 'TEXT'],
  ['pending_target_agent', 'TEXT'],
  ['pending_target_provider', 'TEXT'],
  ['pending_target_model', 'TEXT'],
  ['pending_target_effort', 'TEXT'],
  ['pending_reason', 'TEXT'],
  ['pending_previous_status', 'TEXT'],
  ['next_recovery_check_at', 'TEXT'],
  ['role_scope', 'TEXT'],
  ['group_id', 'TEXT'],
];

export const DUTY_INSERT_COLUMNS = [
  'id',
  'matter_id',
  'target_kind',
  'origin_session_id',
  'standby_session_id',
  'origin_channel_key',
  'origin_label',
  'standby_channel_key',
  'standby_label',
  'origin_agent',
  'origin_provider',
  'origin_model',
  'origin_effort',
  'standby_agent',
  'standby_provider',
  'standby_model',
  'standby_effort',
  'trust_domain',
  'role_scope',
  'group_id',
  'status',
  'switched_at',
  'recovered_at',
  'returned_at',
  'last_reason',
  'dismissed_return_at',
  'pending_request_id',
  'pending_action',
  'pending_from_session_id',
  'pending_target_channel_key',
  'pending_target_label',
  'pending_target_agent',
  'pending_target_provider',
  'pending_target_model',
  'pending_target_effort',
  'pending_reason',
  'pending_previous_status',
  'next_recovery_check_at',
  'updated_at',
] as const;

export function dutyInsertValues(duty: StandbyDuty): Array<string | null> {
  return [
    duty.id,
    duty.matterId ?? null,
    duty.targetKind,
    duty.originSessionId,
    duty.standbySessionId,
    duty.originChannelKey,
    duty.originLabel,
    duty.standbyChannelKey,
    duty.standbyLabel,
    duty.originAgent,
    duty.originProvider,
    duty.originModel ?? null,
    duty.originEffort ?? null,
    duty.standbyAgent,
    duty.standbyProvider,
    duty.standbyModel ?? null,
    duty.standbyEffort ?? null,
    duty.trustDomain ?? null,
    duty.roleScope ?? null,
    duty.groupId ?? null,
    duty.status,
    duty.switchedAt,
    duty.recoveredAt ?? null,
    duty.returnedAt ?? null,
    duty.lastReason ?? null,
    duty.dismissedReturnAt ?? null,
    duty.pendingRequestId ?? null,
    duty.pendingAction ?? null,
    duty.pendingFromSessionId ?? null,
    duty.pendingTargetChannelKey ?? null,
    duty.pendingTargetLabel ?? null,
    duty.pendingTargetAgent ?? null,
    duty.pendingTargetProvider ?? null,
    duty.pendingTargetModel ?? null,
    duty.pendingTargetEffort ?? null,
    duty.pendingReason ?? null,
    duty.pendingPreviousStatus ?? null,
    duty.nextRecoveryCheckAt ?? null,
    duty.updatedAt,
  ];
}

export function collectDutyPatchColumns(
  patch: import('./store-types.ts').UpdateDutyPatch,
): Array<[string, string | null]> {
  const entries: Array<[string, string | null]> = [];
  const push = (col: string, val: string | null | undefined) => {
    if (val !== undefined) entries.push([col, val]);
  };
  push('standby_session_id', patch.standbySessionId);
  push('standby_channel_key', patch.standbyChannelKey);
  push('standby_label', patch.standbyLabel);
  push('standby_agent', patch.standbyAgent);
  push('standby_provider', patch.standbyProvider);
  push('standby_model', patch.standbyModel);
  push('standby_effort', patch.standbyEffort);
  push('role_scope', patch.roleScope);
  push('group_id', patch.groupId);
  push('status', patch.status);
  push('switched_at', patch.switchedAt);
  push('recovered_at', patch.recoveredAt);
  push('returned_at', patch.returnedAt);
  push('last_reason', patch.lastReason);
  push('dismissed_return_at', patch.dismissedReturnAt);
  push('pending_request_id', patch.pendingRequestId);
  push('pending_action', patch.pendingAction);
  push('pending_from_session_id', patch.pendingFromSessionId);
  push('pending_target_channel_key', patch.pendingTargetChannelKey);
  push('pending_target_label', patch.pendingTargetLabel);
  push('pending_target_agent', patch.pendingTargetAgent);
  push('pending_target_provider', patch.pendingTargetProvider);
  push('pending_target_model', patch.pendingTargetModel);
  push('pending_target_effort', patch.pendingTargetEffort);
  push('pending_reason', patch.pendingReason);
  push('pending_previous_status', patch.pendingPreviousStatus);
  push('next_recovery_check_at', patch.nextRecoveryCheckAt);
  push('updated_at', patch.updatedAt);
  return entries;
}
