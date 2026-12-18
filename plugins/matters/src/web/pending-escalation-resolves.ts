import type { MatterDelegation } from '../model.ts';

const PENDING_RESOLVE_STORAGE_KEY = 'pier.matters.pendingEscalationResolves.v1';
const PENDING_RESOLVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface PendingEscalationResolveEntry {
  delegationId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
  optionIndex: number;
  requestId: string;
  updatedAt: number;
}

export function pendingResolveKey(
  delegationId: string,
  escalationRevision: number,
  target: 'child' | 'supervisor',
  optionIndex: number,
): string {
  return `${delegationId}:${escalationRevision}:${target}:${optionIndex}`;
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
        typeof entry.optionIndex === 'number' &&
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
  optionIndex: number,
  explicitRequestId?: string,
) {
  const escalationRevision = d.escalationRevision ?? d.escalation?.escalationRevision ?? 1;
  const key = pendingResolveKey(d.id, escalationRevision, target, optionIndex);
  const serverClaim =
    d.pendingEscalationClaim && d.pendingEscalationClaim.escalationRevision === escalationRevision
      ? d.pendingEscalationClaim
      : undefined;
  const matchedServerClaim =
    serverClaim && serverClaim.target === target && serverClaim.optionIndex === optionIndex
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
) {
  const revision = d.escalationRevision ?? d.escalation?.escalationRevision ?? 1;
  const serverPendingClaim =
    d.pendingEscalationClaim && d.pendingEscalationClaim.escalationRevision === revision
      ? d.pendingEscalationClaim
      : undefined;
  return (
    serverPendingClaim ??
    Object.values(pendingResolves).find(
      (entry) => entry.delegationId === d.id && entry.escalationRevision === revision,
    )
  );
}
