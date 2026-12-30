import { randomUUID } from 'node:crypto';
import type { Detail } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CaptainInstance } from './model.ts';
import type { CaptainStore } from './store/contract.ts';

function extractLiveSourceTurn(detail: Detail): {
  sourceTurnId?: string;
  inputRef: string;
} {
  let lastUser: Detail['messages'][number] | undefined;
  for (let i = detail.messages.length - 1; i >= 0; i--) {
    const msg = detail.messages[i];
    if (msg && msg.role === 'user') {
      lastUser = msg;
      break;
    }
  }
  const sourceTurnId =
    lastUser?.turnId?.trim() ||
    detail.turns?.at(-1)?.id?.trim() ||
    lastUser?.sourceMessageId?.trim() ||
    lastUser?.id?.trim() ||
    undefined;
  const inputRef = lastUser?.text?.trim().slice(0, 200) || 'session-turn';
  return { sourceTurnId, inputRef };
}

/**
 * Resolves the authoritative `sourceTurnId` for a Captain MCP routing call across all
 * entrypoints (Web PierSessionEmbed direct `/api/sessions/:id/messages`, `pier send`,
 * and `pier captain send`) without relying on stale `captain_turns` rows.
 */
export async function resolveAuthoritativeCaptainTurnId(params: {
  host: PierPluginServerHost;
  store: CaptainStore;
  captain: CaptainInstance;
}): Promise<string> {
  const { host, store, captain } = params;
  const latestTurn = await store.getLatestTurn(captain.id, captain.generation);

  if (captain.sessionId) {
    const detail = await host.readSession(captain.sessionId, 1);
    const { sourceTurnId: liveTurnId, inputRef } = extractLiveSourceTurn(detail);
    if (liveTurnId) {
      if (latestTurn?.sourceTurnId === liveTurnId) {
        return liveTurnId;
      }
      // Distinguish a brand-new turn sent via generic Web/CLI session endpoints from
      // a briefly lagging adapter disk flush after `captain.sendMessage()` recorded a newer turn.
      const priorRecorded = await store.getTurnBySourceTurnId(
        captain.id,
        captain.generation,
        liveTurnId,
      );
      if (!priorRecorded) {
        await store.createTurn({
          id: randomUUID(),
          captainId: captain.id,
          generation: captain.generation,
          sourceTurnId: liveTurnId,
          inputRequestId: `live:${captain.id}:${captain.generation}:${liveTurnId}`,
          inputRef,
          state: 'open',
        });
        return liveTurnId;
      }
      if (latestTurn) {
        return latestTurn.sourceTurnId;
      }
      return liveTurnId;
    }
  }

  return latestTurn?.sourceTurnId ?? `gen-${captain.generation}`;
}
