import type { Activity, Session, SessionList } from '@ai-pier/core';
import { normalizeWireActivity, normalizeWireNativeGroups } from './device-wire.ts';

/** Clamp a single session's waiting facts and native groups to the wire contract and strip any device wrapper. */
export function normalizeSessionForWire(session: Session): Session {
  const nativeGroups = normalizeWireNativeGroups(session.nativeGroups);
  const { nativeGroups: _rawGroups, device: _device, ...rest } = session;
  return {
    ...rest,
    ...(nativeGroups && { nativeGroups }),
    ...(session.activity && { activity: normalizeWireActivity(session.activity) }),
  };
}

/** Clamp every activity waiting fact and native group list to the wire contract before publishing. */
export function normalizeListForWire(list: SessionList): SessionList {
  return {
    ...list,
    sessions: list.sessions.map((session) => normalizeSessionForWire(session)),
  };
}

/** Clamp waiting facts inside event rows without touching the stored cursor. */
export function normalizeRowsForWire<R extends { event: { activity?: Activity } }>(
  rows: readonly R[],
): R[] {
  return rows.map((row) =>
    row.event.activity
      ? { ...row, event: { ...row.event, activity: normalizeWireActivity(row.event.activity) } }
      : row,
  );
}
