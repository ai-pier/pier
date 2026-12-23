import type { PierMcpAccess } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { Matter, MatterSessionBinding } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';
import {
  appendGlobalMemoryUpdatesEnvelope,
  formatGlobalMemoryUpdatesEnvelope,
  matchesGlobalMemoryAudience,
} from './global-memory-model.ts';

/**
 * Computes an optional, watermark-gated next-turn delta hint for workspace global shared memory.
 * Returns unmodified text with ZERO injected bytes when the session is already up-to-date or has
 * no audience-matching changes since its persisted watermark.
 */
export async function contributeGlobalMemoryDelta(input: {
  store: MattersStoreLike;
  host: PierPluginServerHost;
  binding: MatterSessionBinding;
  matter: Matter;
  sessionId: string;
  text: string;
  requestId: string;
  pierMcp?: PierMcpAccess;
}): Promise<{ text: string; onDelivered?: () => Promise<void> }> {
  const { store, host, binding, matter, sessionId, text, requestId, pierMcp } = input;
  if (text.includes('<pier-global-memory-updates>')) {
    return { text };
  }
  const latestGlobalRev = await store.getGlobalMemoryRevision();
  if (latestGlobalRev <= 0) return { text };

  const sync = await store.getSessionGlobalMemorySync(sessionId);
  const isReplay =
    Boolean(sync?.lastRequestId) &&
    sync?.lastRequestId === requestId &&
    sync.lastPreviousRevision !== undefined;
  const baselineRev = isReplay ? sync!.lastPreviousRevision! : (sync?.seenRevision ?? 0);
  const targetMaxRev = isReplay ? sync!.seenRevision : latestGlobalRev;
  if (targetMaxRev <= baselineRev) return { text };

  const rawDeltas = await store.listGlobalMemoryChangesSince(baselineRev, targetMaxRev);
  const deltas = rawDeltas.filter((entry) => matchesGlobalMemoryAudience(entry.audience, binding));
  if (!deltas.length) {
    return {
      text,
      onDelivered: async () => {
        await store.markSessionGlobalMemorySeen(sessionId, targetMaxRev, requestId, targetMaxRev);
        host.notifyWorkspaceChange();
      },
    };
  }

  const ownEntries = await store.memory.list(matter.id);
  const localOverrideKeys = new Set(ownEntries.map((entry) => entry.key));
  const envelope = formatGlobalMemoryUpdatesEnvelope({
    deltas,
    latestRevision: targetMaxRev,
    hasMcp: !!pierMcp,
    localOverrideKeys,
  });
  return {
    text: appendGlobalMemoryUpdatesEnvelope(text, envelope),
    onDelivered: async () => {
      await store.markSessionGlobalMemorySeen(sessionId, targetMaxRev, requestId, baselineRev);
      host.notifyWorkspaceChange();
    },
  };
}
