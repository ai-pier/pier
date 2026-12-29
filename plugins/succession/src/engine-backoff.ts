import { PierError, type Activity } from '@ai-pier/core';
import type { PierPluginServerHost, SessionSuccessionCandidate } from '@ai-pier/core/plugin';
import { verifySuccessionSafe } from './engine-executor.ts';
import type { FallbackHealthCollector } from './health-fallback.ts';
import type { SuccessionPolicy, SuccessionProposal } from './model.ts';
import type { SuccessionStoreLike } from './store-types.ts';
import { evaluateRetirementThresholds, resolveSuccessionProfile } from './strategy.ts';

/**
 * Error codes representing deterministic runtime/capability/configuration failures
 * that will not self-heal within minutes and therefore start with a longer cooldown.
 */
export const DETERMINISTIC_FAILURE_CODES = new Set<string>([
  'pier_mcp_unavailable',
  'succession_unavailable',
  'permission_mode_unavailable',
  'permission_ceiling_exceeded',
  'source_unavailable',
  'create_unsupported',
  'unsupported_agent',
  'device_not_found',
  'forbidden',
  'unauthorized',
  'invalid_request',
]);

/** Base cooldown for transient execution failures (60 minutes; doubles per consecutive same-code failure). */
export const TRANSIENT_FAILURE_BASE_BACKOFF_MS = 60 * 60_000;
/** Base cooldown for deterministic capability/config failures (6 hours; doubles per consecutive same-code failure). */
export const DETERMINISTIC_FAILURE_BASE_BACKOFF_MS = 6 * 60 * 60_000;
/** Hard upper bound on automatic retry backoff (24 hours). */
export const MAX_FAILURE_BACKOFF_MS = 24 * 60 * 60_000;

export interface FailureBackoffState {
  active: boolean;
  latestFailed: SuccessionProposal;
  errorCode: string;
  consecutiveFailures: number;
  deterministic: boolean;
  backoffMs: number;
  retryAfterMs: number;
  cooldownUntilMs: number;
}

function normalizeFailureCode(code: string | undefined): string {
  const normalized = code?.trim().toLowerCase();
  return normalized || 'succession_failed';
}

/**
 * Evaluate persistent failure backoff from recent proposals for a single session
 * (ordered newest-first). Returns `undefined` when the latest proposal is not `failed`.
 */
export function evaluateSessionFailureBackoff(
  recentProposals: readonly SuccessionProposal[],
  nowMs: number,
): FailureBackoffState | undefined {
  const latest = recentProposals[0];
  if (!latest || latest.status !== 'failed') return undefined;

  const errorCode = normalizeFailureCode(latest.errorCode);
  let consecutiveFailures = 0;
  for (const proposal of recentProposals) {
    if (proposal.status !== 'failed') break;
    if (normalizeFailureCode(proposal.errorCode) !== errorCode) break;
    consecutiveFailures += Math.max(1, proposal.failureCount ?? 1);
  }

  const deterministic = DETERMINISTIC_FAILURE_CODES.has(errorCode);
  const baseMs = deterministic
    ? DETERMINISTIC_FAILURE_BASE_BACKOFF_MS
    : TRANSIENT_FAILURE_BASE_BACKOFF_MS;
  const exponent = Math.max(0, Math.min(10, consecutiveFailures - 1));
  const backoffMs = Math.min(MAX_FAILURE_BACKOFF_MS, baseMs * 2 ** exponent);

  const failedAtIso = latest.completedAt ?? latest.updatedAt ?? latest.createdAt;
  const failedAtMs = Date.parse(failedAtIso);
  if (Number.isNaN(failedAtMs)) return undefined;

  const cooldownUntilMs = failedAtMs + backoffMs;
  const retryAfterMs = Math.max(0, cooldownUntilMs - nowMs);
  return {
    active: nowMs < cooldownUntilMs,
    latestFailed: latest,
    errorCode,
    consecutiveFailures,
    deterministic,
    backoffMs,
    retryAfterMs,
    cooldownUntilMs,
  };
}

export async function resolveCandidateIdentity(
  host: PierPluginServerHost,
  sessionId: string,
  fallbackAgent?: string,
): Promise<{ agent?: string; model?: string; updatedAt?: string }> {
  try {
    const cfg = await host.readSessionConfiguration?.(sessionId);
    if (cfg) {
      return {
        agent: cfg.session.agent || fallbackAgent,
        model: cfg.replySelection?.model,
        updatedAt: cfg.session.updatedAt,
      };
    }
  } catch (error) {
    // Fail-closed on model lookup: unknown model never matches a verified auto pattern.
    host.log('warn', 'pier.succession.identity_lookup_failed', {
      sessionId,
      code: error instanceof PierError ? error.code : 'identity_lookup_failed',
    });
  }
  return { agent: fallbackAgent, model: undefined };
}

export async function assessCandidateForPolicy(params: {
  host: PierPluginServerHost;
  fallbackHealth: FallbackHealthCollector;
  candidate: SessionSuccessionCandidate;
  policy: SuccessionPolicy;
  nowMs: number;
  knownUpdatedAt?: string;
}) {
  const { host, fallbackHealth, candidate, policy, nowMs, knownUpdatedAt } = params;
  if (policy.exemptGroupIds.includes(candidate.groupId)) return undefined;

  const providerHealth = await host.readSessionHealth?.(candidate.sessionId);
  let identity = await resolveCandidateIdentity(host, candidate.sessionId, providerHealth?.agent);
  let resolved = resolveSuccessionProfile(policy, {
    ...identity,
    groupId: candidate.groupId,
  });
  if (resolved.mode === 'disabled') return undefined;

  const requireVolumeOrCreatedAt = Boolean(
    resolved.dailyRollover ||
    resolved.thresholds.totalCharsNotice !== undefined ||
    resolved.thresholds.totalCharsRetire !== undefined,
  );
  const health = await fallbackHealth.collect(
    host,
    candidate.sessionId,
    nowMs,
    knownUpdatedAt ?? identity.updatedAt,
    {
      providerHealth,
      hasProviderHealth: true,
      requireVolumeOrCreatedAt,
    },
  );
  if (!health) return undefined;

  if (!identity.agent && health.agent) {
    identity = { ...identity, agent: health.agent };
    resolved = resolveSuccessionProfile(policy, {
      ...identity,
      groupId: candidate.groupId,
    });
    if (resolved.mode === 'disabled') return undefined;
  }

  const evaluation = evaluateRetirementThresholds(
    { ...health, ...(identity.agent && { agent: identity.agent }) },
    resolved.thresholds,
    {
      nowMs,
      ...(resolved.dailyRollover && { dailyRollover: resolved.dailyRollover }),
    },
  );
  return { health, resolved, evaluation };
}

export async function clearProposalSchedule(
  store: SuccessionStoreLike,
  proposal: SuccessionProposal,
  nowMs: number,
  healthSnapshot?: SuccessionProposal['healthSnapshot'],
): Promise<void> {
  const expired = proposal.snoozedUntil && Date.parse(proposal.snoozedUntil) <= nowMs;
  if (proposal.autoExecuteAt !== null || expired) {
    await store.updateProposal(proposal.id, {
      autoExecuteAt: null,
      updatedAt: new Date(nowMs).toISOString(),
      ...(healthSnapshot && { healthSnapshot }),
      ...(expired && { snoozedUntil: null }),
    });
  }
}

export async function recoverStuckExecutingProposals(params: {
  store: SuccessionStoreLike;
  host: PierPluginServerHost;
  now: () => number;
  isClosed: () => boolean;
}): Promise<void> {
  const { store, host, now, isClosed } = params;
  const stuck = await store.listProposals({ statuses: ['executing'] });
  for (const proposal of stuck) {
    if (isClosed()) return;
    const nowIso = new Date(now()).toISOString();
    const resolved = await host.resolveSessionTarget?.(proposal.sessionId);
    if (resolved?.targetSessionId) {
      const receipt = await verifySuccessionSafe(
        host,
        proposal.sessionId,
        resolved.targetSessionId,
        proposal.groupId,
      );
      await store.updateProposal(proposal.id, {
        status: 'completed',
        toSessionId: resolved.targetSessionId,
        ...(receipt && { verificationReceipt: receipt }),
        updatedAt: nowIso,
        completedAt: nowIso,
      });
    } else {
      const shouldRestoreAuto = proposal.profileMode === 'auto' && proposal.autoExecuteAt !== null;
      await store.updateProposal(proposal.id, {
        status: 'reminded',
        autoExecuteAt: shouldRestoreAuto ? nowIso : null,
        updatedAt: nowIso,
      });
    }
  }
}

/**
 * Recheck persisted evidence against the live policy on both policy edits and timer delivery.
 */
export async function reviewProposalSchedule(params: {
  store: SuccessionStoreLike;
  host: PierPluginServerHost;
  proposal: SuccessionProposal;
  policy: SuccessionPolicy;
  nowMs: number;
}) {
  const { store, host, proposal, policy, nowMs } = params;
  const health = proposal.healthSnapshot;
  if (
    !health ||
    policy.exemptGroupIds.includes(proposal.groupId) ||
    (proposal.status === 'snoozed' && !proposal.snoozedUntil)
  ) {
    await clearProposalSchedule(store, proposal, nowMs);
    return undefined;
  }
  const identity = await resolveCandidateIdentity(host, proposal.sessionId, health.agent);
  const resolved = resolveSuccessionProfile(policy, { ...identity, groupId: proposal.groupId });
  const evaluation = evaluateRetirementThresholds(
    { ...health, ...(identity.agent && { agent: identity.agent }) },
    resolved.thresholds,
    { nowMs, dailyRollover: resolved.dailyRollover },
  );
  if (resolved.mode === 'disabled' || !evaluation.shouldPropose) {
    await clearProposalSchedule(store, proposal, nowMs);
    return undefined;
  }
  const automatic = policy.autoEnabled && resolved.mode === 'auto';
  const autoExecuteAt = automatic
    ? (proposal.autoExecuteAt ??
      proposal.snoozedUntil ??
      new Date(nowMs + resolved.graceMinutes * 60_000).toISOString())
    : null;
  if (autoExecuteAt !== proposal.autoExecuteAt || resolved.mode !== proposal.profileMode) {
    await store.updateProposal(proposal.id, {
      profileId: resolved.profile.id,
      profileMode: resolved.mode,
      calibrationStatus: resolved.calibrationStatus,
      autoExecuteAt,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }
  if (automatic) return { resolved, isDailyRollover: evaluation.hasDailyRolloverFinding };
  return undefined;
}

export function emitRetirementRemindedEvent(
  host: PierPluginServerHost,
  proposal: SuccessionProposal,
): void {
  host.emitPluginEvent({
    type: 'succession.retirement_reminded',
    resourceId: proposal.id,
    sessionId: proposal.sessionId,
    ...(proposal.ownerId && { ownerId: proposal.ownerId }),
    payload: {
      proposalId: proposal.id,
      sessionId: proposal.sessionId,
      groupId: proposal.groupId,
      autoExecuteAt: proposal.autoExecuteAt,
      reasonCount: proposal.triggeredReasons.length,
    },
  });
}

export async function readSessionUpdatedAtMap(
  host: PierPluginServerHost,
): Promise<Map<string, string> | undefined> {
  if (typeof host.listSessions !== 'function') return undefined;
  try {
    const listed = await host.listSessions();
    return new Map(listed.sessions.map((s) => [s.id, s.updatedAt]));
  } catch (error) {
    host.log('warn', 'pier.succession.sweep_catalog_unavailable', {
      code: error instanceof PierError ? error.code : 'catalog_unavailable',
    });
    return undefined;
  }
}

export async function readSessionActivityMap(
  host: PierPluginServerHost,
): Promise<Map<string, Activity>> {
  try {
    const listed = await host.listSessions();
    return new Map(listed.sessions.map((s) => [s.id, s.activity]));
  } catch (error) {
    host.log('warn', 'pier.succession.due_catalog_unavailable', {
      code: error instanceof PierError ? error.code : 'catalog_unavailable',
    });
    return new Map();
  }
}

export async function refreshActiveProposalRecord(params: {
  store: SuccessionStoreLike;
  host: PierPluginServerHost;
  existing: SuccessionProposal;
  resolved: {
    profile: { id: string };
    mode: SuccessionProposal['profileMode'];
    calibrationStatus: SuccessionProposal['calibrationStatus'];
  };
  evaluation: { reasons: string[] };
  autoExecuteAt: string | null;
  healthSnapshot: SuccessionProposal['healthSnapshot'];
  nowMs: number;
  nowIso: string;
}): Promise<SuccessionProposal | undefined> {
  const {
    store,
    host,
    existing,
    resolved,
    evaluation,
    autoExecuteAt,
    healthSnapshot,
    nowMs,
    nowIso,
  } = params;
  const reopen = existing.status === 'snoozed';
  if (reopen) {
    if (existing.snoozedUntil && Date.parse(existing.snoozedUntil) > nowMs) {
      return undefined;
    }
    // Atomic CAS reopen: only transitions `snoozed` -> `reminded` when still `snoozed`,
    // `snoozed_until <= nowIso`, and still the latest proposal (never resurrects a concurrent skip!).
    const updated = await store.reopenExpiredSnoozedProposal(
      existing.id,
      existing.sessionId,
      nowIso,
      {
        profileId: resolved.profile.id,
        profileMode: resolved.mode,
        calibrationStatus: resolved.calibrationStatus,
        autoExecuteAt,
        triggeredReasons: evaluation.reasons,
        healthSnapshot,
      },
    );
    if (!updated) return undefined;
    emitRetirementRemindedEvent(host, updated);
    host.notifyWorkspaceChange();
    return updated;
  }
  await store.updateProposal(existing.id, {
    profileId: resolved.profile.id,
    profileMode: resolved.mode,
    calibrationStatus: resolved.calibrationStatus,
    autoExecuteAt: autoExecuteAt ? (existing.autoExecuteAt ?? autoExecuteAt) : autoExecuteAt,
    triggeredReasons: evaluation.reasons,
    healthSnapshot,
    updatedAt: nowIso,
  });
  return undefined;
}

export function findEarliestDueTimestamp(open: readonly SuccessionProposal[]): number | undefined {
  let earliest = Number.POSITIVE_INFINITY;
  for (const proposal of open) {
    const targetIso =
      proposal.status === 'snoozed' ? proposal.snoozedUntil : proposal.autoExecuteAt;
    if (!targetIso) continue;
    const ms = Date.parse(targetIso);
    if (!Number.isNaN(ms) && ms < earliest) earliest = ms;
  }
  return Number.isFinite(earliest) ? earliest : undefined;
}

export async function isDueProposalBlockedByBackoff(
  store: SuccessionStoreLike,
  proposal: SuccessionProposal,
  nowMs: number,
  lookbackLimit: number,
): Promise<boolean> {
  const recentForSession = await store.listProposals({
    sessionId: proposal.sessionId,
    limit: lookbackLimit,
  });
  return Boolean(
    evaluateSessionFailureBackoff(
      recentForSession.filter((p) => p.id !== proposal.id),
      nowMs,
    )?.active,
  );
}
