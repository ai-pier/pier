/**
 * Cross-runtime "waiting for a spawned actor" contract.
 *
 * A wait is a fact observed from the native runtime: a subagent, a background
 * task/command, a timer or another thread is still outstanding. It is kept
 * separate from {@link Activity.state} because an asynchronous background wait
 * may coexist with an idle main turn (the reply is done but the session is not
 * fully quiescent), while a blocking wait coexists with `state: 'running'`.
 */
export type ActivityWaitKind = 'subagent' | 'task' | 'timer' | 'thread';

export interface ActivityWaitItem {
  kind: ActivityWaitKind;
  /** Native role/type/title of the waited actor, preserved verbatim. */
  label?: string;
  /** Concurrent waits represented by this item; defaults to 1. */
  count?: number;
  /** ISO-8601 timestamp when the wait began. */
  since?: string;
  /** Native correlation id used to pair completion receipts. */
  id?: string;
}

const waitKinds: readonly ActivityWaitKind[] = ['subagent', 'task', 'timer', 'thread'];

export function isActivityWaitKind(value: unknown): value is ActivityWaitKind {
  return typeof value === 'string' && (waitKinds as readonly string[]).includes(value);
}

/** Drop malformed/zero-count entries so adapters cannot publish phantom waits. */
export function normalizeWaiting(
  waiting?: readonly ActivityWaitItem[] | null,
): ActivityWaitItem[] | undefined {
  if (!waiting || waiting.length === 0) return undefined;
  const items: ActivityWaitItem[] = [];
  for (const item of waiting) {
    if (!item || !isActivityWaitKind(item.kind)) continue;
    const count = item.count === undefined ? 1 : Math.floor(item.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    const normalized: ActivityWaitItem = { kind: item.kind, count };
    if (item.label) normalized.label = item.label;
    if (item.since) normalized.since = item.since;
    if (item.id) normalized.id = item.id;
    items.push(normalized);
  }
  return items.length ? items : undefined;
}

/**
 * Stable change signature for wait facts. State-only event emission cannot
 * describe a count/label change while `state` stays `idle`/`running`.
 */
export function waitingSignature(waiting?: readonly ActivityWaitItem[] | null): string {
  const items = normalizeWaiting(waiting);
  if (!items) return '';
  return items
    .map((item) =>
      [item.kind, item.id ?? '', item.label ?? '', item.count ?? 1, item.since ?? ''].join(
        '\u001f',
      ),
    )
    .sort()
    .join('\u001e');
}

export function hasWaiting(
  activity: { waiting?: readonly ActivityWaitItem[] } | undefined | null,
): boolean {
  return !!normalizeWaiting(activity?.waiting);
}

/** Earliest wait start, useful for a single elapsed clock across the group. */
export function earliestWaitSince(
  waiting?: readonly ActivityWaitItem[] | null,
): string | undefined {
  let earliest: string | undefined;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const item of normalizeWaiting(waiting) ?? []) {
    if (!item.since) continue;
    const ms = Date.parse(item.since);
    if (Number.isFinite(ms) && ms < earliestMs) {
      earliestMs = ms;
      earliest = item.since;
    }
  }
  return earliest;
}
