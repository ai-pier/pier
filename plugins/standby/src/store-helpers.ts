import { join } from 'node:path';
import type { TrustDomain } from '@ai-pier/core';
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
  type StandbyPolicy,
  type StandbyPolicyPutInput,
  type StandbyPoolEntry,
  type StandbyTargetKind,
} from './model.ts';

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
  status: string;
  switched_at: string;
  recovered_at: string | null;
  returned_at: string | null;
  last_reason: string | null;
  dismissed_return_at: string | null;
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
    revision: typeof row.revision === 'number' && row.revision >= 1 ? row.revision : 1,
    updatedAt: row.updated_at,
  };
}

export function mergeStandbyPolicy(
  current: StandbyPolicy,
  patch: StandbyPolicyPutInput,
  nowIso: string,
): StandbyPolicy {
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
    revision: current.revision + 1,
    updatedAt: nowIso,
  };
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
    status: row.status as StandbyDutyStatus,
    switchedAt: row.switched_at,
    ...(row.recovered_at && { recoveredAt: row.recovered_at }),
    ...(row.returned_at && { returnedAt: row.returned_at }),
    ...(row.last_reason && { lastReason: row.last_reason }),
    ...(row.dismissed_return_at && { dismissedReturnAt: row.dismissed_return_at }),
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
