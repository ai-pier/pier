import { randomUUID } from 'node:crypto';
import { PierError, type Agent, type ReplySettings } from '@ai-pier/core';
import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  PierPluginServerHost,
  SessionSuccessionCandidate,
  SessionSuccessionTargetOverride,
  SessionSuccessionVerificationCheck,
} from '@ai-pier/core/plugin';
import type { CaptainChannelOverride, CaptainInstance } from './model.ts';
import { formatCaptainFirstTurnText } from './role-pointer.ts';
import type { CaptainStore } from './store/contract.ts';

interface ResolvedCaptainChannel {
  agent: Agent;
  provider?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  cwd: string;
  persistedOverride: CaptainChannelOverride;
}

function cleanOptionalText(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function resolveCaptainNextChannel(
  captain: CaptainInstance,
  override?: SessionSuccessionTargetOverride,
  persisted?: CaptainChannelOverride,
): ResolvedCaptainChannel {
  const overrideAgent = cleanOptionalText(override?.agent) ?? cleanOptionalText(persisted?.agent);
  const agent = (overrideAgent as Agent | undefined) ?? captain.agent;
  const switchingAgent = agent !== captain.agent;

  const hasExplicitProvider = override?.provider !== undefined || persisted?.provider !== undefined;
  const provider = hasExplicitProvider
    ? (cleanOptionalText(override?.provider) ?? cleanOptionalText(persisted?.provider))
    : switchingAgent
      ? undefined
      : captain.provider;
  const switchingProvider = provider !== captain.provider;

  const hasExplicitModel = override?.model !== undefined || persisted?.model !== undefined;
  const model = hasExplicitModel
    ? (cleanOptionalText(override?.model) ?? cleanOptionalText(persisted?.model))
    : switchingAgent || switchingProvider
      ? undefined
      : captain.model;
  const switchingModel = model !== captain.model;

  const hasExplicitEffort = override?.effort !== undefined || persisted?.effort !== undefined;
  const effort = hasExplicitEffort
    ? (cleanOptionalText(override?.effort) ?? cleanOptionalText(persisted?.effort))
    : switchingAgent || switchingProvider || switchingModel
      ? undefined
      : captain.effort;

  const hasExplicitPermissionMode =
    override?.permissionMode !== undefined || persisted?.permissionMode !== undefined;
  const permissionMode = hasExplicitPermissionMode
    ? (cleanOptionalText(override?.permissionMode) ?? cleanOptionalText(persisted?.permissionMode))
    : captain.permissionMode;

  const cwd = cleanOptionalText(override?.cwd) ?? cleanOptionalText(persisted?.cwd) ?? captain.cwd;

  const persistedOverride: CaptainChannelOverride = {
    agent,
    provider: provider ?? null,
    model: model ?? null,
    effort: effort ?? null,
    permissionMode: permissionMode ?? null,
    cwd,
  };

  return {
    agent,
    ...(provider && { provider }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(permissionMode && { permissionMode }),
    cwd,
    persistedOverride,
  };
}

function buildCreateSettings(channel: ResolvedCaptainChannel): ReplySettings | undefined {
  const settings: ReplySettings = {
    ...(channel.provider && { provider: channel.provider }),
    ...(channel.model && { model: channel.model }),
    ...(channel.effort && { effort: channel.effort }),
    ...(channel.permissionMode && { permissionMode: channel.permissionMode }),
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

async function resolveRecordedCreationSessionId(
  host: PierPluginServerHost,
  requestId: string,
): Promise<{
  sessionId?: string;
  failedError?: PierError;
}> {
  if (typeof host.readOperation === 'function') {
    const op = await host.readOperation(requestId);
    if (op?.state === 'completed' && op.receipt?.sessionId) {
      return { sessionId: op.receipt.sessionId };
    }
    if (op?.state === 'unknown' || op?.state === 'submitted') {
      return {
        failedError: new PierError(
          'delivery_unknown',
          op.error?.message || '船长接班会话创建结果尚未确认。',
          502,
        ),
      };
    }
    if (op?.state === 'failed' && op.error && op.error.code !== 'delivery_unknown') {
      return {
        failedError: new PierError(
          op.error.code || 'captain_succession_failed',
          op.error.message || '创建新一代船长会话失败。',
          op.error.status ?? 500,
        ),
      };
    }
  }
  const createdSessionId = host.readCreatedSessionId?.(requestId);
  if (createdSessionId) return { sessionId: createdSessionId };
  return {};
}

/**
 * Registers Captain with the generic Pier SessionTargetResolver,
 * SessionSuccessionAdapter, and SessionSuccessionVerifier so a Captain can cut
 * over to generation N+1 with durable channel overrides, 1-hop loop-free
 * redirection from any retired generation, and readOperation-backed idempotency.
 */
export function registerCaptainSuccessionAdapter(
  host: PierPluginServerHost,
  store: CaptainStore,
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
      const requestId = input.requestId || randomUUID();
      const existingGen = await store.getGenerationByRequestId(requestId);

      // Step 0: Idempotent replay / crash recovery for a previously recorded requestId.
      let captain: CaptainInstance | undefined;
      let targetGeneration: number;
      let confirmedSessionId: string | undefined;
      let previousGenerationToRetire: number | undefined;

      if (existingGen) {
        captain = await store.getCaptainById(existingGen.captainId);
        if (!captain) return undefined;
        if (input.groupId && captain.id !== input.groupId) return undefined;

        if (
          (existingGen.state === 'active' || existingGen.state === 'retired') &&
          existingGen.sessionId
        ) {
          const effectiveTarget =
            existingGen.state === 'active'
              ? existingGen.sessionId
              : (captain.sessionId ?? existingGen.sessionId);
          return {
            fromSessionId: input.fromSessionId,
            toSessionId: effectiveTarget,
            groupId: captain.id,
            groupTitle: captain.name,
            distilled: false,
            distillStatus: 'skipped',
            transferredWorkCount: 0,
            alreadyCompleted: true,
          };
        }

        const recorded = await resolveRecordedCreationSessionId(host, requestId);
        if (recorded.failedError) {
          if (existingGen.state !== 'failed' && recorded.failedError.code !== 'delivery_unknown') {
            await store.updateGeneration(captain.id, existingGen.generation, { state: 'failed' });
          }
          throw recorded.failedError;
        }
        confirmedSessionId = recorded.sessionId ?? existingGen.sessionId;
        if (existingGen.state === 'failed' && !confirmedSessionId) {
          throw new PierError(
            'captain_succession_failed',
            '该船长交接请求已失败，请使用新的请求标识重试。',
            409,
          );
        }
        targetGeneration = existingGen.generation;
        if (captain.generation < targetGeneration) {
          previousGenerationToRetire = captain.generation;
        }
      } else {
        captain = await store.getCaptainBySessionId(input.fromSessionId);
        if (!captain) {
          const retiredGen = await store.getGenerationBySessionId(input.fromSessionId);
          if (retiredGen && retiredGen.state === 'retired') {
            const ownerCaptain = await store.getCaptainById(retiredGen.captainId);
            if (
              ownerCaptain &&
              (!input.groupId || ownerCaptain.id === input.groupId) &&
              ownerCaptain.sessionId &&
              ownerCaptain.sessionId !== input.fromSessionId
            ) {
              return {
                fromSessionId: input.fromSessionId,
                toSessionId: ownerCaptain.sessionId,
                groupId: ownerCaptain.id,
                groupTitle: ownerCaptain.name,
                distilled: false,
                distillStatus: 'skipped',
                transferredWorkCount: 0,
                alreadyCompleted: true,
              };
            }
          }
          return undefined;
        }
        if (input.groupId && captain.id !== input.groupId) return undefined;

        const recorded = await resolveRecordedCreationSessionId(host, requestId);
        if (recorded.failedError) throw recorded.failedError;
        confirmedSessionId = recorded.sessionId;
        targetGeneration = captain.generation + 1;
        previousGenerationToRetire = captain.generation;
      }

      const policies = await store.listPolicies(captain.id);
      const policySummary = policies.length
        ? `偏好记忆摘要：${policies.map((p) => `${p.key}=${p.value.slice(0, 80)}`).join('；')}`
        : undefined;
      const seedText = formatCaptainFirstTurnText(policySummary);
      const channel = resolveCaptainNextChannel(
        captain,
        input.targetOverride,
        existingGen?.channelOverride,
      );

      if (!existingGen) {
        await store.createGeneration({
          captainId: captain.id,
          generation: targetGeneration,
          createRequestId: requestId,
          ...(confirmedSessionId && { sessionId: confirmedSessionId }),
          state: 'starting',
          channelOverride: channel.persistedOverride,
        });
      } else if (confirmedSessionId && !existingGen.sessionId) {
        await store.updateGeneration(captain.id, targetGeneration, {
          sessionId: confirmedSessionId,
          channelOverride: channel.persistedOverride,
        });
      }

      let newSessionId = confirmedSessionId;
      if (!newSessionId) {
        const settings = buildCreateSettings(channel);
        const receipt = await host.createSession({
          agent: channel.agent,
          cwd: channel.cwd,
          text: seedText,
          requestId,
          restrictedMcp: true,
          pierMcp: 'read-write',
          ...(settings && { settings }),
          ...(input.request !== undefined && { request: input.request }),
        });

        newSessionId = receipt.sessionId ?? host.readCreatedSessionId?.(requestId);
        if (!newSessionId) {
          await store.updateGeneration(captain.id, targetGeneration, { state: 'failed' });
          throw new PierError(
            'captain_succession_failed',
            '船长接班会话创建未返回有效 sessionId。',
            502,
          );
        }
      }

      const now = new Date().toISOString();
      if (
        previousGenerationToRetire !== undefined &&
        previousGenerationToRetire !== targetGeneration
      ) {
        await store.updateGeneration(captain.id, previousGenerationToRetire, {
          state: 'retired',
          retiredAt: now,
        });
      } else if (input.fromSessionId !== newSessionId) {
        const fromGen = await store.getGenerationBySessionId(input.fromSessionId);
        if (
          fromGen &&
          fromGen.captainId === captain.id &&
          fromGen.generation !== targetGeneration
        ) {
          await store.updateGeneration(captain.id, fromGen.generation, {
            state: 'retired',
            retiredAt: now,
          });
        }
      }

      await store.updateGeneration(captain.id, targetGeneration, {
        sessionId: newSessionId,
        state: 'active',
        channelOverride: channel.persistedOverride,
        seededAt: now,
      });
      await store.updateCaptain(captain.workspaceId, captain.ownerId, captain.id, {
        sessionId: newSessionId,
        generation: targetGeneration,
        agent: channel.agent,
        provider: channel.provider ?? null,
        model: channel.model ?? null,
        effort: channel.effort ?? null,
        permissionMode: channel.permissionMode ?? null,
        cwd: channel.cwd,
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
