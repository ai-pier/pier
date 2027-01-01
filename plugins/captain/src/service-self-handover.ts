import { randomUUID } from 'node:crypto';
import { isPreDeliveryRejectionError, PierError, type Receipt } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginSubject,
  SessionSuccessionTargetOverride,
} from '@ai-pier/core/plugin';
import type { CaptainEventPublisher } from './events.ts';
import { captureRecoverableSubject, resolveOwnerId } from './identity.ts';
import type { CaptainGeneration, CaptainInstance } from './model.ts';
import { formatCaptainFirstTurnText } from './role-pointer.ts';
import type {
  CaptainSelfHandoverInput,
  CaptainSelfHandoverResult,
} from './schemas-self-handover.ts';
import {
  assertCaptainQuietWindow,
  buildCaptainHandoverBrief,
  buildCreateSettings,
  buildReplayedResult,
  cleanOptionalText,
  extractTargetOverride,
  MAX_HANDOVER_BRIEF_CHARS,
  resolveCaptainNextChannel,
  resolveRecordedCreationSessionId,
} from './self-handover-helpers.ts';
import type { CaptainStore } from './store/contract.ts';

export { buildCaptainHandoverBrief, MAX_HANDOVER_BRIEF_CHARS };

export type CaptainSelfHandoverMode = 'user_rest' | 'self_mcp' | 'succession_adapter';

export interface CaptainSelfHandoverDeps {
  host: PierPluginServerHost;
  store: CaptainStore;
  events?: CaptainEventPublisher;
}

export interface ExecuteCaptainSelfHandoverParams {
  captain?: CaptainInstance;
  fromSessionId?: string;
  groupId?: string;
  mode: CaptainSelfHandoverMode;
  selfInitiated?: boolean;
  input?: CaptainSelfHandoverInput;
  targetOverride?: SessionSuccessionTargetOverride;
  subject?: PluginSubject;
  req?: unknown;
}

/**
 * Single Source of Truth for Captain self-handover across REST, MCP, CLI, Web,
 * and the generic Pier SessionSuccessionAdapter.
 */
export async function executeCaptainSelfHandover(
  deps: CaptainSelfHandoverDeps,
  params: ExecuteCaptainSelfHandoverParams,
): Promise<CaptainSelfHandoverResult | undefined> {
  const { host, store, events } = deps;
  const input = params.input;
  const requestId = input?.requestId || randomUUID();
  const selfInitiated = Boolean(params.selfInitiated || params.mode === 'self_mcp');
  const forced = Boolean(input?.force);

  const existingGen = await store.getGenerationByRequestId(requestId);

  let captain = params.captain;
  let targetGeneration: number;
  let fromGeneration: number;
  let fromSessionId: string | null = params.fromSessionId ?? captain?.sessionId ?? null;
  let confirmedSessionId: string | undefined;
  let confirmedTurnId: string | undefined;
  let previousGenerationToRetire: number | undefined;
  let existingGenToResume: CaptainGeneration | undefined;

  if (existingGen) {
    const genCaptain = await store.getCaptainById(existingGen.captainId);
    if (!genCaptain) return undefined;
    if (captain && genCaptain.id !== captain.id) {
      throw new PierError('forbidden', '该 requestId 属于其他船长实例。', 403);
    }
    if (params.groupId && genCaptain.id !== params.groupId) return undefined;
    captain = genCaptain;

    if (
      (existingGen.state === 'active' || existingGen.state === 'retired') &&
      existingGen.sessionId
    ) {
      const effectiveTarget =
        existingGen.state === 'active'
          ? existingGen.sessionId
          : (captain.sessionId ?? existingGen.sessionId);
      const prevGenNum = Math.max(1, existingGen.generation - 1);
      let resolvedFromSessionId = params.fromSessionId ?? null;
      if (!resolvedFromSessionId) {
        const gens = await store.listGenerations(captain.id);
        const prevGen = gens.find((g) => g.generation === prevGenNum);
        resolvedFromSessionId = prevGen?.sessionId ?? null;
      }
      return buildReplayedResult({
        captain,
        fromSessionId: resolvedFromSessionId,
        toSessionId: effectiveTarget,
        fromGeneration: prevGenNum,
        toGeneration: existingGen.generation,
        requestId,
        selfInitiated,
        forced,
      });
    }

    fromSessionId = params.fromSessionId ?? captain.sessionId ?? null;

    const recorded = await resolveRecordedCreationSessionId(host, requestId);
    if (recorded.failedError) {
      if (existingGen.state !== 'failed' && recorded.failedError.code !== 'delivery_unknown') {
        await store.updateGeneration(captain.id, existingGen.generation, { state: 'failed' });
      }
      throw recorded.failedError;
    }
    confirmedSessionId = recorded.sessionId ?? existingGen.sessionId;
    confirmedTurnId = recorded.turnId;
    if (existingGen.state === 'failed' && !confirmedSessionId) {
      throw new PierError(
        'captain_succession_failed',
        '该船长交接请求已失败，请使用新的请求标识重试。',
        409,
      );
    }
    existingGenToResume = existingGen;
    targetGeneration = existingGen.generation;
    fromGeneration = captain.generation;
    if (captain.generation < targetGeneration) {
      previousGenerationToRetire = captain.generation;
    }
  } else {
    if (!captain && params.fromSessionId) {
      captain = await store.getCaptainBySessionId(params.fromSessionId);
      if (!captain) {
        const retiredGen = await store.getGenerationBySessionId(params.fromSessionId);
        if (retiredGen && retiredGen.state === 'retired') {
          const ownerCaptain = await store.getCaptainById(retiredGen.captainId);
          if (
            ownerCaptain &&
            (!params.groupId || ownerCaptain.id === params.groupId) &&
            ownerCaptain.sessionId &&
            ownerCaptain.sessionId !== params.fromSessionId
          ) {
            return buildReplayedResult({
              captain: ownerCaptain,
              fromSessionId: params.fromSessionId,
              toSessionId: ownerCaptain.sessionId,
              fromGeneration: retiredGen.generation,
              toGeneration: ownerCaptain.generation,
              requestId,
              selfInitiated,
              forced,
            });
          }
        }
        return undefined;
      }
    }
    if (!captain) return undefined;
    if (params.groupId && captain.id !== params.groupId) return undefined;
    if (!captain.enabled && params.mode !== 'succession_adapter') {
      throw new PierError('captain_disabled', '该船长实例当前已停用，无法执行换代。', 409);
    }

    fromSessionId = params.fromSessionId ?? captain.sessionId ?? null;

    const recorded = await resolveRecordedCreationSessionId(host, requestId);
    if (recorded.failedError) throw recorded.failedError;
    confirmedSessionId = recorded.sessionId;
    confirmedTurnId = recorded.turnId;
    fromGeneration = captain.generation;
    targetGeneration = captain.generation + 1;
    previousGenerationToRetire = captain.generation;
  }

  // Quiet-window guard (fail-closed by default unless forced or external succession adapter cutover).
  if (!confirmedSessionId && params.mode !== 'succession_adapter' && !forced) {
    await assertCaptainQuietWindow({
      host,
      store,
      captain,
      subject: params.subject,
      selfInitiated,
    });
  }

  const targetOverride = extractTargetOverride(input, params.targetOverride);
  const channel = await resolveCaptainNextChannel(
    host,
    captain,
    targetOverride,
    existingGenToResume?.channelOverride,
  );

  // Authorize explicit directory / dispatch route when invoked from an HTTP request.
  if (params.req !== undefined && !confirmedSessionId) {
    const principal = host.getRequestPrincipal(params.req);
    if (principal?.role === 'user') {
      throw new PierError('device_access_denied', '无权在汇总中心本机新建船长会话。', 403);
    }
    const explicitCwd = cleanOptionalText(targetOverride?.cwd);
    if (explicitCwd && typeof host.authorizeDirectory === 'function') {
      host.authorizeDirectory(explicitCwd);
    }
    if (typeof host.assertDispatchRouteAllowed === 'function') {
      await host.assertDispatchRouteAllowed(params.req, {
        agent: channel.agent,
        cwd: channel.cwd,
        ...(channel.provider && { provider: channel.provider }),
        ...(channel.model && { model: channel.model }),
      });
    }
  }

  const brief = await buildCaptainHandoverBrief({
    store,
    captain,
    targetGeneration,
    summary: input?.summary,
    note: input?.note,
    reason: input?.reason,
  });
  const seedText = formatCaptainFirstTurnText(brief.text);

  if (!existingGenToResume) {
    await store.createGeneration({
      captainId: captain.id,
      generation: targetGeneration,
      createRequestId: requestId,
      ...(confirmedSessionId && { sessionId: confirmedSessionId }),
      state: 'starting',
      channelOverride: channel.persistedOverride,
    });
  } else if (confirmedSessionId && !existingGenToResume.sessionId) {
    await store.updateGeneration(captain.id, targetGeneration, {
      sessionId: confirmedSessionId,
      channelOverride: channel.persistedOverride,
    });
  }

  let newSessionId = confirmedSessionId;
  let newTurnId = confirmedTurnId;

  if (!newSessionId) {
    const settings = buildCreateSettings(channel);
    let receipt: Receipt;
    try {
      receipt = await host.createSession({
        agent: channel.agent,
        cwd: channel.cwd,
        text: seedText,
        requestId,
        restrictedMcp: true,
        pierMcp: 'read-write',
        ...(settings && { settings }),
        ...(params.req !== undefined && { request: params.req }),
      });
    } catch (error) {
      if (isPreDeliveryRejectionError(error)) {
        await store.updateGeneration(captain.id, targetGeneration, { state: 'failed' });
      }
      throw error;
    }

    newSessionId = receipt.sessionId ?? host.readCreatedSessionId?.(requestId);
    newTurnId = receipt.turnId;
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
  if (previousGenerationToRetire !== undefined && previousGenerationToRetire !== targetGeneration) {
    await store.updateGeneration(captain.id, previousGenerationToRetire, {
      state: 'retired',
      retiredAt: now,
    });
  } else if (fromSessionId && fromSessionId !== newSessionId) {
    const fromGen = await store.getGenerationBySessionId(fromSessionId);
    if (fromGen && fromGen.captainId === captain.id && fromGen.generation !== targetGeneration) {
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

  const updatedCaptain =
    (await store.updateCaptain(captain.workspaceId, captain.ownerId, captain.id, {
      sessionId: newSessionId,
      generation: targetGeneration,
      agent: channel.agent,
      provider: channel.provider ?? null,
      model: channel.model ?? null,
      effort: channel.effort ?? null,
      permissionMode: channel.permissionMode ?? null,
      cwd: channel.cwd,
    })) ?? captain;

  if (params.subject && params.mode === 'user_rest') {
    await store.saveSubject(updatedCaptain.id, params.subject);
  }

  // Record initial turn so Gen N+1 first-turn tool calls have a durable sourceTurnId.
  const initialTurnId = newTurnId ?? `turn-${requestId}`;
  await store.createTurn({
    id: randomUUID(),
    captainId: updatedCaptain.id,
    generation: targetGeneration,
    sourceTurnId: initialTurnId,
    inputRequestId: requestId,
    inputRef: cleanOptionalText(input?.summary) ?? cleanOptionalText(input?.reason) ?? 'handover',
    state: 'open',
  });

  // Record handover audit entry in captain_digest_archive.
  const auditEntryId = randomUUID();
  const auditSummary = `船长已从 Gen ${fromGeneration}（${fromSessionId ?? '-'}）无损换代至 Gen ${targetGeneration}（${newSessionId}），运行时=${channel.agent}，保留待处理收件箱 ${brief.pendingInboxCount} 条。`;
  await store.createDigestEntry({
    id: auditEntryId,
    captainId: updatedCaptain.id,
    ownerId: updatedCaptain.ownerId,
    sessionId: newSessionId,
    title: `船长换代完成：Gen ${fromGeneration} → Gen ${targetGeneration}`,
    summary: auditSummary,
    kind: 'progress',
    needsLook: false,
  });

  if (events) {
    await events.emit({
      type: 'handover.completed',
      ownerId: updatedCaptain.ownerId,
      resourceId: updatedCaptain.id,
      sessionId: newSessionId,
      payload: {
        captainId: updatedCaptain.id,
        fromSessionId,
        toSessionId: newSessionId,
        fromGeneration,
        toGeneration: targetGeneration,
        selfInitiated,
        forced,
        captain: updatedCaptain,
      },
    });
  }

  // Optional non-blocking farewell notice to retired session (fail-open, never rolls back commit).
  // Must pass `skipTargetRedirect: true` so the 1-hop SessionTargetResolver never redirects
  // the retirement notice onto the newly activated Gen N+1 captain session.
  let farewellDelivered: boolean | undefined;
  if (
    params.mode === 'user_rest' &&
    !selfInitiated &&
    fromSessionId &&
    fromSessionId !== newSessionId &&
    typeof host.sendSystemMessage === 'function'
  ) {
    try {
      const farewellText = `[船长换代通知] 本船长实例已无损换代至 Gen ${targetGeneration}（${newSessionId}），本代次（Gen ${fromGeneration}）已退休，无需再回复或执行新操作。`;
      await host.sendSystemMessage(fromSessionId, farewellText, randomUUID(), {
        skipTargetRedirect: true,
      });
      farewellDelivered = true;
    } catch (error) {
      farewellDelivered = false;
      console.warn(
        '[pier.captain] Non-blocking farewell notice to retired captain session failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  return {
    ok: true,
    captainId: updatedCaptain.id,
    captain: updatedCaptain,
    fromSessionId,
    toSessionId: newSessionId,
    fromGeneration,
    toGeneration: targetGeneration,
    requestId,
    selfInitiated,
    forced,
    replayed: false,
    briefIncluded: Boolean(brief.text),
    briefChars: brief.briefChars,
    pendingInboxCount: brief.pendingInboxCount,
    activeRoutesCount: brief.activeRoutesCount,
    policyCount: brief.policyCount,
    triagePolicyCount: brief.triagePolicyCount,
    auditEntryId,
    ...(channel.mappedFromAgyApp && { mappedFromAgyApp: true }),
    ...(farewellDelivered !== undefined && { farewellDelivered }),
  };
}

export class CaptainSelfHandoverService {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly events: CaptainEventPublisher;

  constructor(deps: Required<CaptainSelfHandoverDeps>) {
    this.host = deps.host;
    this.store = deps.store;
    this.events = deps.events;
  }

  private async resolveCaptainForHttp(req: unknown, captainId?: string): Promise<CaptainInstance> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const normalizedId = captainId?.trim();
    const useDefault = !normalizedId || normalizedId === 'default';

    if (!useDefault) {
      const found = await this.store.getCaptain(workspaceId, ownerId, normalizedId);
      if (!found) {
        throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
      }
      return found;
    }

    const [captains, pref] = await Promise.all([
      this.store.listCaptains({ workspaceId, ownerId }),
      this.store.getPreference(workspaceId, ownerId),
    ]);
    const resolved =
      (pref?.defaultCaptainId ? captains.find((c) => c.id === pref.defaultCaptainId) : undefined) ??
      captains[0];
    if (!resolved) {
      throw new PierError('captain_not_found', '未找到可用的船长实例。', 404);
    }
    return resolved;
  }

  async handoverFromHttp(
    req: unknown,
    captainId: string | undefined,
    input: CaptainSelfHandoverInput,
  ): Promise<CaptainSelfHandoverResult> {
    const captain = await this.resolveCaptainForHttp(req, captainId);
    const subject = captureRecoverableSubject(this.host, req);
    const result = await executeCaptainSelfHandover(
      { host: this.host, store: this.store, events: this.events },
      {
        captain,
        mode: 'user_rest',
        selfInitiated: false,
        input,
        subject,
        req,
      },
    );
    if (!result) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    return result;
  }

  async handoverFromMcp(params: {
    captain: CaptainInstance;
    subject: PluginSubject;
    callerSessionId?: string;
    input: CaptainSelfHandoverInput;
  }): Promise<CaptainSelfHandoverResult> {
    const result = await executeCaptainSelfHandover(
      { host: this.host, store: this.store, events: this.events },
      {
        captain: params.captain,
        fromSessionId: params.callerSessionId ?? params.captain.sessionId,
        mode: 'self_mcp',
        selfInitiated: true,
        input: params.input,
        subject: params.subject,
      },
    );
    if (!result) {
      throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    }
    return result;
  }
}
