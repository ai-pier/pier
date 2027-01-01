import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  InspectSessionSuccessionInput,
  InspectSessionSuccessionResult,
  PierPluginServerHost,
  SessionSuccessionCandidate,
  SessionSuccessionVerificationCheck,
} from '@ai-pier/core/plugin';
import type { CaptainEventPublisher } from './events.ts';
import {
  deriveCaptainGenerationCreateOperationId,
  evaluateCaptainQuietWindow,
  isCaptainGenerationInProcessActive,
} from './self-handover-helpers.ts';
import { executeCaptainSelfHandover } from './service-self-handover.ts';
import type { CaptainStore } from './store/contract.ts';

/**
 * Registers Captain with the generic Pier SessionTargetResolver,
 * SessionSuccessionAdapter, and SessionSuccessionVerifier so a Captain can cut
 * over to generation N+1 with durable channel overrides, 1-hop loop-free
 * redirection from any retired generation, and readOperation-backed idempotency.
 *
 * All cutover execution delegates directly to `executeCaptainSelfHandover`
 * (Single Source of Truth in `service-self-handover.ts`).
 */
export function registerCaptainSuccessionAdapter(
  host: PierPluginServerHost,
  store: CaptainStore,
  events?: CaptainEventPublisher,
): void {
  // 1. Durable 1-hop target redirect resolver backed by captain_generations + captains.
  // Because `captains.session_id` always points to the current active generation,
  // every retired generation resolves in a single hop and never forms a cycle.
  host.registerSessionTargetResolver?.(async (sessionId) => {
    const gen = await store.getGenerationBySessionId(sessionId);
    if (!gen || gen.state !== 'retired') return undefined;
    const captain = await store.getCaptainById(gen.captainId);
    if (!captain?.sessionId || captain.sessionId === sessionId) return undefined;
    return {
      targetSessionId: captain.sessionId,
      reason: 'captain_generation_handover',
    };
  });

  // 2. Generic succession adapter for listing active captains & executing durable cutovers.
  host.registerSessionSuccessionAdapter?.({
    async listCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
      const workspaceId = host.workspace().id;
      const captains = await store.listCaptains({ workspaceId });
      const candidates: SessionSuccessionCandidate[] = [];
      for (const captain of captains) {
        if (!captain.enabled || !captain.sessionId) continue;
        const quietWindow = await evaluateCaptainQuietWindow({
          host,
          store,
          captain,
          selfInitiated: false,
          escapeRecovery: true,
        });
        candidates.push({
          sessionId: captain.sessionId,
          groupId: captain.id,
          groupTitle: captain.name,
          isCutoverBlocked: quietWindow.blocked,
          ...(quietWindow.blocked && {
            blockedReason: quietWindow.blockedReasons.join(', '),
          }),
          openWorkCount: quietWindow.openWorkCount,
          ownerId: captain.ownerId,
        });
      }
      return candidates;
    },
    async execute(
      input: ExecuteSessionSuccessionInput,
    ): Promise<ExecuteSessionSuccessionResult | undefined> {
      const outcome = await executeCaptainSelfHandover(
        { host, store, events },
        {
          fromSessionId: input.fromSessionId,
          groupId: input.groupId,
          mode: 'succession_adapter',
          selfInitiated: false,
          input: {
            ...(input.requestId && { requestId: input.requestId }),
            ...(input.reason && { reason: input.reason }),
          },
          targetOverride: input.targetOverride,
          ...(input.request !== undefined && { req: input.request }),
        },
      );
      if (!outcome) return undefined;

      const distilled =
        !outcome.replayed &&
        (outcome.pendingInboxCount > 0 ||
          outcome.activeRoutesCount > 0 ||
          outcome.policyCount > 0 ||
          outcome.triagePolicyCount > 0);
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: outcome.toSessionId,
        groupId: outcome.captain.id,
        groupTitle: outcome.captain.name,
        distilled,
        distillStatus: distilled ? 'ok' : 'skipped',
        transferredWorkCount: 0,
        ...(outcome.replayed && { alreadyCompleted: true }),
      };
    },
    async inspect(
      input: InspectSessionSuccessionInput,
    ): Promise<InspectSessionSuccessionResult | undefined> {
      const gen = await store.getGenerationByRequestId(input.requestId);
      if (gen) {
        const captain = await store.getCaptainById(gen.captainId);
        if (!captain) return undefined;
        if (input.groupId && captain.id !== input.groupId) return undefined;

        if (
          captain.generation >= gen.generation &&
          (gen.state === 'active' || gen.state === 'retired') &&
          gen.sessionId
        ) {
          const targetSessionId =
            gen.state === 'active' ? gen.sessionId : (captain.sessionId ?? gen.sessionId);
          return { status: 'completed', toSessionId: targetSessionId, groupId: captain.id };
        }

        const createOpId = deriveCaptainGenerationCreateOperationId(
          captain.id,
          gen.generation,
          gen.createRequestId,
        );
        const restrictedCreated = host.readCreatedSessionId?.(createOpId);
        const op =
          typeof host.readOperation === 'function'
            ? await host.readOperation(createOpId)
            : undefined;
        const confirmedSessionId =
          (op?.state === 'completed' ? op.receipt?.sessionId : undefined) ??
          restrictedCreated ??
          gen.sessionId;
        if (
          confirmedSessionId &&
          confirmedSessionId !== input.fromSessionId &&
          confirmedSessionId !== captain.sessionId
        ) {
          return { status: 'needs_resume', toSessionId: confirmedSessionId, groupId: captain.id };
        }
        if (op?.state === 'submitted' || op?.state === 'unknown') {
          return { status: 'in_flight', groupId: captain.id };
        }
        if (op?.state === 'failed') {
          if (op.error?.code === 'delivery_unknown') {
            return { status: 'in_flight', groupId: captain.id };
          }
          return {
            status: 'failed',
            reason: op.error?.code ?? 'captain_succession_failed',
            groupId: captain.id,
          };
        }
        if (gen.state === 'failed') {
          return { status: 'failed', reason: 'captain_generation_failed', groupId: captain.id };
        }
        if (gen.state === 'starting') {
          // Distinguish live in-process execution from a pre-delivery crash restart:
          // when no operation record and no created session exist and this process is
          // not actively running the handover, report `needs_resume` so Standby/recovery
          // resumes the same requestId instead of stranding in `in_flight` forever.
          if (isCaptainGenerationInProcessActive(captain.id, gen.generation)) {
            return { status: 'in_flight', groupId: captain.id };
          }
          return { status: 'needs_resume', groupId: captain.id };
        }
        return { status: 'not_found' };
      }

      const ownsTarget = Boolean(
        (input.groupId && (await store.getCaptainById(input.groupId))) ||
        (input.fromSessionId && (await store.getCaptainBySessionId(input.fromSessionId))),
      );
      return ownsTarget ? { status: 'not_found' } : undefined;
    },
  });

  // 3. Post-succession integrity verifier scoped strictly to Captain sessions.
  host.registerSessionSuccessionVerifier?.(async ({ fromSessionId, toSessionId }) => {
    const oldGen = await store.getGenerationBySessionId(fromSessionId);
    if (!oldGen) return [];
    const captain = await store.getCaptainById(oldGen.captainId);
    const checks: Array<Omit<SessionSuccessionVerificationCheck, 'verifierId'>> = [];

    const oldRetired = oldGen.state === 'retired';
    checks.push({
      name: 'captain_old_generation_retired',
      ok: oldRetired,
      remainingCount: oldRetired ? 0 : 1,
      detail: oldRetired
        ? `generation ${oldGen.generation} retired`
        : `generation ${oldGen.generation} state=${oldGen.state}`,
    });

    const newActive = Boolean(captain && captain.sessionId === toSessionId);
    checks.push({
      name: 'captain_active_session_updated',
      ok: newActive,
      remainingCount: newActive ? 0 : 1,
      detail: newActive
        ? `captain ${captain!.id} active session=${toSessionId}`
        : `captain active session=${captain?.sessionId ?? 'missing'} expected=${toSessionId}`,
    });

    const resolved = await host.resolveSessionTarget?.(fromSessionId);
    const redirectOk = resolved?.targetSessionId === toSessionId && resolved.hops === 1;
    checks.push({
      name: 'captain_redirect_resolves_one_hop',
      ok: redirectOk,
      remainingCount: redirectOk ? 0 : 1,
      detail: redirectOk
        ? `1-hop redirect -> ${toSessionId}`
        : `resolved=${resolved?.targetSessionId ?? 'none'} hops=${resolved?.hops ?? 0}`,
    });

    return checks;
  });
}
