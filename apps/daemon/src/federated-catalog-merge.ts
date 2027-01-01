import {
  normalizeSourceIssueSeverity,
  sanitizeDefaultSessionTitle,
  type Agent,
  type Session,
  type SessionList,
} from '@ai-pier/core';
import type { DeviceHub } from './device-hub.ts';
import { remoteSession } from './device-hub.ts';
import { filterDaemonRestartIssues } from './storage/observation/restart-source-issues.ts';
import type { PairedDevice } from './storage/types.ts';

export function decorateRemoteSession(
  hub: DeviceHub,
  device: PairedDevice,
  session: Session,
  unavailableAgents?: ReadonlySet<Agent>,
): Session {
  const online = hub.online(device.id);
  // A P2 warning (e.g. CLI not installed) still leaves historical sessions
  // readable, and an offline device already reports its offline state rather
  // than stale pre-disconnect source errors.
  const sourceUnavailable =
    online &&
    (unavailableAgents
      ? unavailableAgents.has(session.agent)
      : device.issues.some(
          (issue) =>
            issue.agent === session.agent &&
            normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
        ));
  const sanitizedTitle = session.customTitle
    ? session.title
    : sanitizeDefaultSessionTitle(session.title);
  return {
    ...session,
    title: sanitizedTitle,
    id: remoteSession(device.id, session.id),
    activity: online && !sourceUnavailable ? session.activity : { state: 'unknown' },
    device: {
      id: device.id,
      name: device.name,
      online,
      ...(device.maintenance && { maintenance: device.maintenance }),
      ...(sourceUnavailable && { sourceUnavailable: true }),
      ...(device.lastSeen && { lastSeen: device.lastSeen }),
    },
  };
}

/**
 * Single-slot cache for merging local + remote device catalogs, avoiding
 * repeated `decorate` and `O(N log N)` sorts across 3,500+ sessions when
 * neither local sessions nor device snapshots/online status changed.
 */
export class FederatedCatalogMerger {
  private cached?: {
    localSessions: SessionList['sessions'];
    localIssues: SessionList['issues'];
    devicesRevision: number;
    onlineKey: string;
    result: SessionList;
  };

  async merge(hub: DeviceHub, local: SessionList): Promise<SessionList> {
    const cacheRev = hub.store.cacheRevision?.();
    const devices = await hub.store.list();
    if (devices.length === 0) {
      this.cached = undefined;
      return local;
    }
    const onlineKey =
      cacheRev !== undefined
        ? devices.map((d) => `${d.id}:${hub.online(d.id) ? 1 : 0}`).join(',')
        : undefined;
    if (
      cacheRev !== undefined &&
      this.cached &&
      this.cached.localSessions === local.sessions &&
      this.cached.localIssues === local.issues &&
      this.cached.devicesRevision === cacheRev &&
      this.cached.onlineKey === onlineKey
    ) {
      return this.cached.result;
    }
    const remote: Session[] = [];
    const remoteIssues: SessionList['issues'] = [];
    for (const device of devices) {
      const online = hub.online(device.id);
      const visibleIssues = filterDaemonRestartIssues(device.issues);
      const unavailableAgents = online
        ? new Set(
            visibleIssues
              .filter(
                (issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
              )
              .map((issue) => issue.agent),
          )
        : undefined;
      for (const s of device.sessions) {
        remote.push(decorateRemoteSession(hub, device, s, unavailableAgents));
      }
      if (online && visibleIssues.length > 0) {
        for (const issue of visibleIssues) {
          remoteIssues.push({
            ...issue,
            deviceId: device.id,
            message: `${device.name}: ${issue.message}`,
          });
        }
      }
    }
    const sessions =
      remote.length === 0
        ? local.sessions
        : [...local.sessions, ...remote].sort((a, b) =>
            a.updatedAt !== b.updatedAt
              ? a.updatedAt < b.updatedAt
                ? 1
                : -1
              : a.id.localeCompare(b.id),
          );
    const issues = remoteIssues.length === 0 ? local.issues : [...local.issues, ...remoteIssues];
    const result =
      sessions === local.sessions && issues === local.issues
        ? local
        : { ...local, sessions, issues };
    if (cacheRev !== undefined && onlineKey !== undefined) {
      this.cached = {
        localSessions: local.sessions,
        localIssues: local.issues,
        devicesRevision: cacheRev,
        onlineKey,
        result,
      };
    }
    return result;
  }
}
