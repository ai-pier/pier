import type {
  PierPluginServerHost,
  SessionHealthLevel,
  SessionHealthSnapshot,
} from '@ai-pier/core/plugin';
import type { UsageCollector } from './collector.ts';
import { withDiskSnapshot, type SessionHealthSummary } from './session-health.ts';
import { probeSessionDiskAsync } from './session-health-disk.ts';
import type { UsageStoreLike } from './store-types.ts';

function toCoreHealthLevel(level: SessionHealthSummary['level']): SessionHealthLevel {
  if (level === 'retire') return 'retire_recommended';
  if (level === 'warn') return 'notice';
  return 'healthy';
}

function toCoreHealthSnapshot(
  sessionId: string,
  health: SessionHealthSummary,
  agent?: string,
): SessionHealthSnapshot {
  const { activeContext, compaction, disk, lifecycle } = health.dimensions;
  return {
    sessionId,
    level: toCoreHealthLevel(health.level),
    activeContextTokens: activeContext.tokens,
    contextWindowTokens: activeContext.contextWindow,
    compactionCount: compaction.count,
    ...(compaction.postCompactFloorTokens !== undefined && {
      postCompactFloorTokens: compaction.postCompactFloorTokens,
    }),
    diskBytes: disk.bytes,
    ...(lifecycle.callCount !== undefined && { callCount: lifecycle.callCount }),
    ...(lifecycle.humanTurns !== undefined && { humanTurns: lifecycle.humanTurns }),
    ...(agent && { agent }),
    observedAt: new Date().toISOString(),
    reasons: health.reasons.map((r) => r.labelZh || r.code),
  };
}

function extractRemoteDeviceId(sessionId: string): string | undefined {
  const m = /^device\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\./i.exec(sessionId);
  return m ? m[1] : undefined;
}

/**
 * Registers `plugin-usage` as the live 4D session health snapshot provider on the
 * Core plugin host so downstream plugins (such as `@ai-pier/plugin-succession`)
 * consume real active-context, compaction, local disk, and lifecycle signals.
 */
export function registerUsageSessionHealthProvider(
  host: PierPluginServerHost,
  store: UsageStoreLike,
  collector: UsageCollector,
): void {
  host.registerSessionHealthProvider?.(async (sessionId) => {
    const resp = await store.querySession(sessionId, {
      includeSubagents: false,
      limit: 1,
      providersById: collector.getProvidersMap(),
    });
    let health = resp.health;
    if (!health) return undefined;

    const remoteDeviceId = extractRemoteDeviceId(sessionId);
    const localDevice = await collector.resolveLocalDevice();
    const isLocal = !remoteDeviceId && (!resp.deviceId || resp.deviceId === localDevice.id);
    if (isLocal && store.getSessionSourceInfo) {
      try {
        const sourceInfo = await store.getSessionSourceInfo(sessionId);
        if (sourceInfo?.sourceFile) {
          const liveDisk = await probeSessionDiskAsync(sourceInfo);
          if (liveDisk.bytes > 0 || liveDisk.storageKind !== 'unknown') {
            health = withDiskSnapshot(health, liveDisk);
          }
        }
      } catch {
        /* fail-safe: keep watermark-derived health without blocking consumers */
      }
    }

    return toCoreHealthSnapshot(sessionId, health, resp.calls[0]?.runtime);
  });
}
