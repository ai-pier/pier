import { randomUUID } from 'node:crypto';
import type { Agent } from '@ai-pier/core';
import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  PierPluginServerHost,
  SessionSuccessionCandidate,
} from '@ai-pier/core/plugin';
import { formatCaptainFirstTurnText } from './role-pointer.ts';
import type { CaptainStore } from './store/contract.ts';

/**
 * Registers Captain with the generic Pier SessionSuccessionAdapter so a Captain
 * can cut over to generation N+1 carrying only lightweight policy memory and a
 * fresh static `<pier-captain>` first-turn pointer, while keeping retired
 * generations in anti-loop protection.
 */
export function registerCaptainSuccessionAdapter(
  host: PierPluginServerHost,
  store: CaptainStore,
): void {
  host.registerSessionSuccessionAdapter?.({
    async listCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
      const workspaceId = host.workspace().id;
      const captains = await store.listCaptains({ workspaceId });
      const candidates: SessionSuccessionCandidate[] = [];
      for (const captain of captains) {
        if (!captain.enabled || !captain.sessionId) continue;
        candidates.push({
          sessionId: captain.sessionId,
          groupId: captain.id,
          groupTitle: captain.name,
          isCutoverBlocked: false,
          openWorkCount: 0,
          ownerId: captain.ownerId,
        });
      }
      return candidates;
    },
    async execute(
      input: ExecuteSessionSuccessionInput,
    ): Promise<ExecuteSessionSuccessionResult | undefined> {
      const captain = await store.getCaptainBySessionId(input.fromSessionId);
      if (!captain) return undefined;

      const nextGeneration = captain.generation + 1;
      const requestId = input.requestId || randomUUID();
      const policies = await store.listPolicies(captain.id);
      const policySummary = policies.length
        ? `偏好记忆摘要：${policies.map((p) => `${p.key}=${p.value.slice(0, 80)}`).join('；')}`
        : undefined;
      const seedText = formatCaptainFirstTurnText(policySummary);

      await store.createGeneration({
        captainId: captain.id,
        generation: nextGeneration,
        createRequestId: requestId,
        state: 'starting',
      });

      const override = input.targetOverride;
      const provider = override?.provider ?? captain.provider;
      const model = override?.model ?? captain.model;

      const receipt = await host.createSession({
        agent: (override?.agent as Agent | undefined) ?? captain.agent,
        cwd: override?.cwd ?? captain.cwd,
        text: seedText,
        requestId,
        restrictedMcp: true,
        pierMcp: 'read-write',
        ...((provider || model) && {
          settings: {
            ...(provider && { provider }),
            ...(model && { model }),
          },
        }),
      });

      const newSessionId = receipt.sessionId ?? host.readCreatedSessionId?.(requestId);
      if (!newSessionId) {
        await store.updateGeneration(captain.id, nextGeneration, { state: 'failed' });
        throw new Error('Captain succession failed to create new session');
      }

      const now = new Date().toISOString();
      await store.updateGeneration(captain.id, captain.generation, {
        state: 'retired',
        retiredAt: now,
      });
      await store.updateGeneration(captain.id, nextGeneration, {
        sessionId: newSessionId,
        state: 'active',
        seededAt: now,
      });
      await store.updateCaptain(captain.workspaceId, captain.ownerId, captain.id, {
        sessionId: newSessionId,
        generation: nextGeneration,
      });

      return {
        fromSessionId: input.fromSessionId,
        toSessionId: newSessionId,
        groupId: captain.id,
        groupTitle: captain.name,
        distilled: policies.length > 0,
        distillStatus: policies.length > 0 ? 'ok' : 'skipped',
        transferredWorkCount: 0,
      };
    },
  });
}
