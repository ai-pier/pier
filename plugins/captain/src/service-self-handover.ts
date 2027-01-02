import { randomUUID } from 'node:crypto';
import { isPreDeliveryRejectionError, PierError, type Receipt } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginSubject,
  SessionSuccessionTargetOverride,
} from '@ai-pier/core/plugin';
import { recordOpsLedger } from './digest-ledger.ts';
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
  assertRecoveredSessionOwnership,
  authorizeHttpHandoverRoute,
  buildCaptainHandoverBrief,
  buildCommittedReplayFromGeneration,
  buildCreateSettings,
  buildReplayedResult,
  cleanOptionalText,
  deriveCaptainGenerationCreateOperationId,
  extractTargetOverride,
  isCaptainGenerationInProcessActive,
  isStalePreDeliveryGeneration,
  markCaptainGenerationInProcess,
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
  const escapeRecovery = params.mode === 'succession_adapter' && input?.reason === 'escape';
  const targetOverride = extractTargetOverride(input, params.targetOverride);

  let existingGen = await store.getGenerationByRequestId(requestId);
  let captain = params.captain;
  let targetGeneration: number;
  let fromGeneration: number;
  let fromSessionId: string | null = params.fromSessionId ?? captain?.sessionId ?? null;
  let confirmedSessionId: string | undefined;
  let confirmedTurnId: string | undefined;
  let activeGenerationRow: CaptainGeneration;
  let channel: Awaited<ReturnType<typeof resolveCaptainNextChannel>>;

  if (!existingGen) {
    // P0-1: NEVER query global host.readOperation(requestId) before a captain-owned
    // generation row exists in captain_generations.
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

    // P1-4: Quiet-window guard applies uniformly across user_rest, self_mcp, and succession_adapter.
    if (!forced) {
      await assertCaptainQuietWindow({
        host,
        store,
        captain,
        subject: params.subject,
        selfInitiated,
        escapeRecovery,
      });
    }

    channel = await resolveCaptainNextChannel(host, captain, targetOverride);
    if (params.req !== undefined) {
      await authorizeHttpHandoverRoute({ host, req: params.req, targetOverride, channel });
    }

    // P1-1: Atomically allocate MAX(captains.generation, MAX(captain_generations.generation)) + 1
    // and guard against overlapping in-flight `starting` generations.
    let alloc = await store.allocateNextGeneration({
      captainId: captain.id,
      createRequestId: requestId,
      channelOverride: channel.persistedOverride,
    });
    if (alloc.status === 'in_flight') {
      const inFlight = alloc.generation;
      const inFlightOpId = deriveCaptainGenerationCreateOperationId(
        captain.id,
        inFlight.generation,
        inFlight.createRequestId,
      );
      const inFlightRecorded = await resolveRecordedCreationSessionId(host, inFlightOpId);
      const definiteFailure =
        inFlightRecorded.failedError && inFlightRecorded.failedError.code !== 'delivery_unknown';
      const abandonedPreDelivery =
        !isCaptainGenerationInProcessActive(captain.id, inFlight.generation) &&
        !inFlight.sessionId &&
        !inFlightRecorded.sessionId &&
        !inFlightRecorded.failedError &&
        isStalePreDeliveryGeneration(inFlight);
      if (definiteFailure || abandonedPreDelivery) {
        await store.updateGeneration(captain.id, inFlight.generation, { state: 'failed' });
        alloc = await store.allocateNextGeneration({
          captainId: captain.id,
          createRequestId: requestId,
          channelOverride: channel.persistedOverride,
        });
      } else {
        throw (
          inFlightRecorded.failedError ??
          new PierError(
            'delivery_unknown',
            `当前船长存在未决的在途换代（Gen ${inFlight.generation}，requestId=${inFlight.createRequestId}），已拒绝重叠创建新代次。`,
            502,
          )
        );
      }
    }

    if (alloc.status === 'captain_not_found') return undefined;
    if (alloc.status === 'in_flight') {
      throw new PierError(
        'delivery_unknown',
        `当前船长存在并发在途换代（Gen ${alloc.generation.generation}），已拒绝重叠创建。`,
        502,
      );
    }
    if (alloc.status === 'existing_request') {
      existingGen = alloc.generation;
    } else {
      activeGenerationRow = alloc.generation;
      targetGeneration = alloc.generation.generation;
      fromGeneration = alloc.fromGeneration;
    }
  }

  if (existingGen) {
    const genCaptain = await store.getCaptainById(existingGen.captainId);
    if (!genCaptain) return undefined;
    if (captain && genCaptain.id !== captain.id) {
      throw new PierError('forbidden', '该 requestId 属于其他船长实例。', 403);
    }
    if (params.groupId && genCaptain.id !== params.groupId) return undefined;
    captain = genCaptain;

    // P1-2: Only treat as committed replay when captains.generation has actually advanced.
    if (
      captain.generation >= existingGen.generation &&
      (existingGen.state === 'active' || existingGen.state === 'retired') &&
      existingGen.sessionId
    ) {
      return buildCommittedReplayFromGeneration({
        store,
        captain,
        generation: existingGen,
        fromSessionId: params.fromSessionId,
        requestId,
        selfInitiated,
        forced,
      });
    }

    fromSessionId = params.fromSessionId ?? captain.sessionId ?? null;
    const createOperationId = deriveCaptainGenerationCreateOperationId(
      captain.id,
      existingGen.generation,
      existingGen.createRequestId,
    );
    const recorded = await resolveRecordedCreationSessionId(host, createOperationId);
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

    if (confirmedSessionId) {
      await assertRecoveredSessionOwnership({
        store,
        captain,
        targetGeneration: existingGen.generation,
        sessionId: confirmedSessionId,
      });
    }

    channel = await resolveCaptainNextChannel(
      host,
      captain,
      targetOverride,
      existingGen.channelOverride,
    );
    if (!confirmedSessionId) {
      if (!forced) {
        await assertCaptainQuietWindow({
          host,
          store,
          captain,
          subject: params.subject,
          selfInitiated,
          escapeRecovery,
        });
      }
      if (params.req !== undefined) {
        await authorizeHttpHandoverRoute({ host, req: params.req, targetOverride, channel });
      }
    }

    activeGenerationRow = existingGen;
    targetGeneration = existingGen.generation;
    fromGeneration = captain.generation;
  }

  const releaseInProcess = markCaptainGenerationInProcess(captain!.id, targetGeneration!);
  let newSessionId = confirmedSessionId;
  let newTurnId = confirmedTurnId;
  let brief: Awaited<ReturnType<typeof buildCaptainHandoverBrief>>;
  let commitResult: Awaited<ReturnType<CaptainStore['commitHandoverGeneration']>>;
  try {
    const createOperationId = deriveCaptainGenerationCreateOperationId(
      captain!.id,
      targetGeneration!,
      activeGenerationRow!.createRequestId,
    );

    brief = await buildCaptainHandoverBrief({
      store,
      captain: captain!,
      targetGeneration: targetGeneration!,
      summary: input?.summary,
      note: input?.note,
      reason: input?.reason,
    });

    if (confirmedSessionId && !activeGenerationRow!.sessionId) {
      await store.updateGeneration(captain!.id, targetGeneration!, {
        sessionId: confirmedSessionId,
        channelOverride: channel!.persistedOverride,
      });
    }

    if (!newSessionId) {
      const seedText = formatCaptainFirstTurnText(brief.text);
      const settings = buildCreateSettings(channel!);
      let receipt: Receipt;
      try {
        receipt = await host.createSession({
          agent: channel!.agent,
          cwd: channel!.cwd,
          text: seedText,
          requestId: createOperationId,
          restrictedMcp: true,
          pierMcp: 'read-write',
          ...(settings && { settings }),
          ...(params.req !== undefined && { request: params.req }),
        });
      } catch (error) {
        if (isPreDeliveryRejectionError(error)) {
          await store.updateGeneration(captain!.id, targetGeneration!, { state: 'failed' });
        }
        throw error;
      }

      newSessionId = receipt.sessionId ?? host.readCreatedSessionId?.(createOperationId);
      newTurnId = receipt.turnId;
      if (!newSessionId) {
        await store.updateGeneration(captain!.id, targetGeneration!, { state: 'failed' });
        throw new PierError(
          'captain_succession_failed',
          '船长接班会话创建未返回有效 sessionId。',
          502,
        );
      }
    }

    // P1-2: Commit generation retirement, activation, captain pointer update, subject,
    // and initial turn in a single CAS-guarded atomic transaction.
    const now = new Date().toISOString();
    const initialTurnId = newTurnId ?? `turn-${requestId}`;
    commitResult = await store.commitHandoverGeneration({
      captainId: captain!.id,
      expectedFromGeneration: fromGeneration!,
      targetGeneration: targetGeneration!,
      newSessionId,
      channel: {
        agent: channel!.agent,
        provider: channel!.provider ?? null,
        model: channel!.model ?? null,
        effort: channel!.effort ?? null,
        permissionMode: channel!.permissionMode ?? null,
        cwd: channel!.cwd,
        channelOverride: channel!.persistedOverride,
      },
      initialTurn: {
        id: randomUUID(),
        sourceTurnId: initialTurnId,
        inputRequestId: requestId,
        inputRef:
          cleanOptionalText(input?.summary) ?? cleanOptionalText(input?.reason) ?? 'handover',
      },
      ...(params.subject && params.mode === 'user_rest' && { subject: params.subject }),
      now,
    });
  } finally {
    releaseInProcess();
  }

  if (commitResult.status === 'not_found') {
    throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
  }
  if (commitResult.status === 'already_committed') {
    return buildCommittedReplayFromGeneration({
      store,
      captain: commitResult.captain,
      generation: commitResult.generation,
      fromSessionId: params.fromSessionId,
      requestId,
      selfInitiated,
      forced,
    });
  }
  if (commitResult.status === 'conflict') {
    const latestGen = await store.getGenerationByRequestId(requestId);
    if (
      latestGen &&
      commitResult.captain.generation >= latestGen.generation &&
      (latestGen.state === 'active' || latestGen.state === 'retired') &&
      latestGen.sessionId
    ) {
      return buildCommittedReplayFromGeneration({
        store,
        captain: commitResult.captain,
        generation: latestGen,
        fromSessionId: params.fromSessionId,
        requestId,
        selfInitiated,
        forced,
      });
    }
    throw new PierError(
      'captain_handover_conflict',
      `船长代际已变更或存在会话冲突（原因：${commitResult.reason}，当前 Gen ${commitResult.currentGeneration}，预期 Gen ${commitResult.expectedFromGeneration}），本次换代提交已中止。`,
      409,
    );
  }

  const updatedCaptain = commitResult.captain;

  // Record handover audit entry in captain_digest_archive.
  const auditSummary = `船长已从 Gen ${fromGeneration!}（${fromSessionId ?? '-'}）无损换代至 Gen ${targetGeneration!}（${newSessionId}），运行时=${channel!.agent}，保留待处理收件箱 ${brief.pendingInboxCount} 条。`;
  const auditEntryId = await recordOpsLedger({
    store,
    captain: updatedCaptain,
    sessionId: newSessionId,
    title: `船长换代完成：Gen ${fromGeneration!} → Gen ${targetGeneration!}`,
    basis:
      params.input?.summary?.trim() ||
      (selfInitiated ? '船长主动发起代际换代瘦身' : '用户触发船长代际换代瘦身'),
    outcome: auditSummary,
    kind: 'progress',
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
        fromGeneration: fromGeneration!,
        toGeneration: targetGeneration!,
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
      const farewellText = `[船长换代通知] 本船长实例已无损换代至 Gen ${targetGeneration!}（${newSessionId}），本代次（Gen ${fromGeneration!}）已退休，无需再回复或执行新操作。`;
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
    fromGeneration: fromGeneration!,
    toGeneration: targetGeneration!,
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
    ...(channel!.mappedFromAgyApp && { mappedFromAgyApp: true }),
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
