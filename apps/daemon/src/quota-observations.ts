import {
  PierError,
  type LocalQuotaReadResult,
  type LocalQuotaScope,
  type QuotaTarget,
  type QuotaReadResult,
  type QuotaView,
  type RuntimeQuotaSnapshot,
} from '@ai-pier/core';
import { localQuotaReadSchema } from './quota-schema.ts';

export async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let listener: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = () => reject(signal.reason);
    signal.addEventListener('abort', listener, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener('abort', listener);
  }
}

export function quotaFlightKey(target: QuotaTarget) {
  return JSON.stringify([
    target.deviceId,
    target.sourceBindingId,
    target.owner.kind,
    target.owner.kind === 'runtime' ? target.owner.agent : target.owner.providerId,
    target.quotaScopeId,
    target.accountGeneration,
  ]);
}
export function sameTarget(a: QuotaTarget, b: QuotaTarget) {
  return quotaFlightKey(a) === quotaFlightKey(b);
}
export function snapshotFresh(snapshot: RuntimeQuotaSnapshot, now: number, ttl: number) {
  return (
    now >= Date.parse(snapshot.observedAt) &&
    now - Date.parse(snapshot.observedAt) < ttl &&
    snapshot.windows.every(
      (w) => now >= Date.parse(w.observedAt) && now - Date.parse(w.observedAt) < ttl,
    )
  );
}
export function mergeSnapshot(
  previous: RuntimeQuotaSnapshot | undefined,
  incoming: RuntimeQuotaSnapshot,
): RuntimeQuotaSnapshot {
  if (!previous || !sameTarget(previous.target, incoming.target)) return incoming;
  if (
    Date.parse(incoming.observedAt) < Date.parse(previous.observedAt) &&
    incoming.windows.every((w) => w.source !== 'active')
  )
    return previous;
  if (incoming.completeness === 'complete')
    return Date.parse(incoming.observedAt) < Date.parse(previous.observedAt) ? previous : incoming;
  const windows = new Map(previous.windows.map((w) => [w.id, w]));
  for (const window of incoming.windows) {
    const before = windows.get(window.id);
    if (!before || Date.parse(window.observedAt) >= Date.parse(before.observedAt))
      windows.set(window.id, window);
  }
  return {
    ...previous,
    ...incoming,
    observedAt:
      Date.parse(incoming.observedAt) >= Date.parse(previous.observedAt)
        ? incoming.observedAt
        : previous.observedAt,
    windows: [...windows.values()],
    ...(incoming.plan === undefined && previous.plan && { plan: previous.plan }),
    ...(incoming.extraUsage === undefined &&
      previous.extraUsage && { extraUsage: previous.extraUsage }),
  };
}

/** Cached passive observations are independent facts, never an active retry or failure compensation. */
export async function readPassiveQuotaObservation(
  before: QuotaView,
  read: () => Promise<LocalQuotaReadResult>,
  scope: () => Promise<LocalQuotaScope | undefined>,
  now: number,
  ttl: number,
  preserveActiveFailure: boolean | ((target: QuotaTarget) => boolean) = false,
  latest?: () => Promise<QuotaView>,
): Promise<QuotaView> {
  const raw = await read();
  if (Buffer.byteLength(JSON.stringify(raw)) > 64 * 1024)
    throw new PierError('quota_protocol_error', 'Passive quota observation too large', 502);
  const parsed = localQuotaReadSchema.safeParse(raw);
  if (!parsed.success)
    throw new PierError('quota_protocol_error', 'Invalid passive quota observation', 502);
  const result = parsed.data;
  if (latest) before = await latest();
  const preserveFailure =
    typeof preserveActiveFailure === 'function'
      ? preserveActiveFailure(before.target)
      : preserveActiveFailure;
  if (result.kind === 'unavailable') return before;
  if (result.kind === 'failed')
    return {
      ...before,
      current: preserveFailure && before.current.kind === 'failed' ? before.current : result,
      freshness: 'stale',
    };
  const verified = await scope();
  if (
    !verified ||
    verified.quotaScopeId !== result.snapshot.scope.quotaScopeId ||
    verified.accountGeneration !== result.snapshot.scope.accountGeneration
  )
    return before;
  const { scope: localScope, ...local } = result.snapshot;
  const target = { ...before.target, ...localScope };
  const snapshot = mergeSnapshot(
    sameTarget(before.target, target) ? before.lastSnapshot : undefined,
    { ...local, target },
  );
  const current: QuotaReadResult =
    preserveFailure && sameTarget(before.target, target) && before.current.kind === 'failed'
      ? before.current
      : { kind: 'available', snapshot };
  return {
    target,
    capabilities: before.capabilities,
    current,
    lastSnapshot: snapshot,
    freshness:
      current.kind === 'available' && snapshotFresh(snapshot, now, ttl) ? 'fresh' : 'stale',
    connectivity: before.connectivity,
    fetchedAt: new Date(now).toISOString(),
    ...(sameTarget(before.target, target) &&
      before.nextRefreshAt && { nextRefreshAt: before.nextRefreshAt }),
  };
}
