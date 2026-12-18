import type { MatterDelegation } from '../model.ts';

const PENDING_RESOLVE_STORAGE_KEY = 'pier.matters.pendingEscalationResolves.v1';
const PENDING_RESOLVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface EscalationDecisionRef {
  optionIndex?: number;
  customText?: string;
}

/**
 * A pending card entry is either the server-authoritative claim
 * (`MatterPendingEscalationClaim`) or a local localStorage mirror. Both carry the
 * exact decision identity so receipt verification can retry the same parameters.
 */
export interface PendingEscalationResolveEntry extends EscalationDecisionRef {
  delegationId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
  requestId: string;
  updatedAt: number;
}

export type PendingCardEntry = {
  requestId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
} & EscalationDecisionRef;

export function isCustomDecision(decision: EscalationDecisionRef): boolean {
  return decision.customText !== undefined;
}

export function decisionIdentityKey(decision: EscalationDecisionRef): string {
  return decision.customText !== undefined
    ? `custom:${decision.customText}`
    : `option:${decision.optionIndex ?? ''}`;
}

export function pendingResolveKey(
  delegationId: string,
  escalationRevision: number,
  target: 'child' | 'supervisor',
  decision: EscalationDecisionRef,
): string {
  return `${delegationId}:${escalationRevision}:${target}:${decisionIdentityKey(decision)}`;
}

export function sameDecision(a: EscalationDecisionRef, b: EscalationDecisionRef): boolean {
  if (a.customText !== undefined || b.customText !== undefined) {
    return (
      a.customText !== undefined && b.customText !== undefined && a.customText === b.customText
    );
  }
  return a.optionIndex === b.optionIndex;
}

function isValidDecision(entry: unknown): entry is EscalationDecisionRef {
  if (!entry || typeof entry !== 'object') return false;
  const candidate = entry as Record<string, unknown>;
  const hasOption = typeof candidate.optionIndex === 'number';
  const hasCustom = typeof candidate.customText === 'string';
  return hasOption || hasCustom;
}

export function loadPendingResolveMap(): Record<string, PendingEscalationResolveEntry> {
  try {
    const raw = localStorage.getItem(PENDING_RESOLVE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PendingEscalationResolveEntry>;
    if (!parsed || typeof parsed !== 'object') return {};
    const cutoff = Date.now() - PENDING_RESOLVE_MAX_AGE_MS;
    const out: Record<string, PendingEscalationResolveEntry> = {};
    for (const [k, entry] of Object.entries(parsed)) {
      if (
        entry &&
        typeof entry.requestId === 'string' &&
        typeof entry.delegationId === 'string' &&
        typeof entry.escalationRevision === 'number' &&
        (entry.target === 'child' || entry.target === 'supervisor') &&
        isValidDecision(entry) &&
        typeof entry.updatedAt === 'number' &&
        entry.updatedAt >= cutoff
      ) {
        out[k] = entry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function persistPendingResolveMap(map: Record<string, PendingEscalationResolveEntry>) {
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(PENDING_RESOLVE_STORAGE_KEY);
    } else {
      localStorage.setItem(PENDING_RESOLVE_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    /* ignore storage quota / privacy mode errors */
  }
}

export function omitPendingForDelegation(
  prev: Record<string, PendingEscalationResolveEntry>,
  delegationId: string,
): Record<string, PendingEscalationResolveEntry> {
  const next: Record<string, PendingEscalationResolveEntry> = {};
  for (const [k, entry] of Object.entries(prev)) {
    if (entry.delegationId !== delegationId) next[k] = entry;
  }
  return next;
}

export function extractResolveErrorFields(err: unknown): { code: string; requestId: string } {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';
  const requestId =
    err && typeof err === 'object' && 'requestId' in err && typeof err.requestId === 'string'
      ? err.requestId
      : '';
  return { code, requestId };
}

export function resolveDecisionRequest(
  d: MatterDelegation,
  target: 'child' | 'supervisor',
  decision: EscalationDecisionRef,
  explicitRequestId?: string,
) {
  const escalationRevision = d.escalationRevision ?? d.escalation?.escalationRevision ?? 1;
  const key = pendingResolveKey(d.id, escalationRevision, target, decision);
  const serverClaim =
    d.pendingEscalationClaim && d.pendingEscalationClaim.escalationRevision === escalationRevision
      ? d.pendingEscalationClaim
      : undefined;
  const matchedServerClaim =
    serverClaim && serverClaim.target === target && sameDecision(serverClaim, decision)
      ? serverClaim
      : undefined;
  const savedEntry = loadPendingResolveMap()[key];
  const requestId =
    explicitRequestId ||
    matchedServerClaim?.requestId ||
    savedEntry?.requestId ||
    crypto.randomUUID();
  return { escalationRevision, key, requestId };
}

export function findPendingCardEntry(
  d: MatterDelegation,
  pendingResolves: Record<string, PendingEscalationResolveEntry>,
): PendingCardEntry | undefined {
  const revision = d.escalationRevision ?? d.escalation?.escalationRevision ?? 1;
  const serverPendingClaim =
    d.pendingEscalationClaim && d.pendingEscalationClaim.escalationRevision === revision
      ? d.pendingEscalationClaim
      : undefined;
  if (serverPendingClaim) return serverPendingClaim;
  return Object.values(pendingResolves).find(
    (entry) => entry.delegationId === d.id && entry.escalationRevision === revision,
  );
}
