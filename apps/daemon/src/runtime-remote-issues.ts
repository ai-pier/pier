import { normalizeSourceIssueSeverity } from '@ai-pier/core';
import type { DeviceHub } from './device-hub.ts';
import type { RuntimeRemoteIssue } from './runtime-catalog.ts';

/**
 * Single authoritative reader for remote paired-device runtime issues.
 * Reads directly from persisted `hub.store.list()` snapshots (written by `DeviceHub.saveCatalog`)
 * so cold starts and `SessionDirectory.invalidateSummary()` never lose remote runtime notices.
 */
export async function collectHubRemoteRuntimeIssues(hub: DeviceHub): Promise<RuntimeRemoteIssue[]> {
  const devices = await hub.store.list();
  const out: RuntimeRemoteIssue[] = [];
  const sorted = [...devices].sort((a, b) => {
    const aOnline = hub.online(a.id) ? 0 : 1;
    const bOnline = hub.online(b.id) ? 0 : 1;
    return aOnline - bOnline || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
  for (const device of sorted) {
    if (!device.issues.length) continue;
    for (const issue of device.issues) {
      out.push({
        deviceId: device.id,
        deviceName: device.name,
        agent: issue.agent,
        ...(issue.code && { code: issue.code }),
        error: issue.message,
        severity: normalizeSourceIssueSeverity(issue.code, issue.severity),
      });
    }
  }
  return out;
}
