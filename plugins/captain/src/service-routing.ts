import { randomUUID } from 'node:crypto';
import { PierError, type Receipt } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import { formatCaptainRouteEnvelope } from './collector-child-relay.ts';
import { recordRouteReceiptLedger } from './digest-ledger.ts';
import type { CaptainEventPublisher } from './events.ts';
import { resolveOwnerId } from './identity.ts';
import type { CaptainMattersClient, MattersRoutingCandidate } from './matters-client.ts';
import type {
  CaptainCandidate,
  CaptainChoiceOption,
  CaptainChoiceRecord,
  CaptainInstance,
  CaptainRouteReceipt,
  CaptainRouteRecord,
} from './model.ts';
import type { CaptainRouteInput } from './schemas.ts';
import { evaluateCaptainScope } from './scope.ts';
import { reconcileCaptainInflightRoutes } from './route-reconciliation.ts';
import type { CaptainStore } from './store/contract.ts';
import { resolveAuthoritativeCaptainTurnId } from './turn-resolver.ts';
import type { CaptainWatchCallbackCoordinator } from './watch-callback-coordinator.ts';

export interface RouteExecutionOutcome {
  route: CaptainRouteRecord;
  receipt?: CaptainRouteReceipt;
  choice?: CaptainChoiceRecord;
  replayed?: boolean;
}

export class CaptainRoutingService {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;
  private readonly matters: CaptainMattersClient;
  private readonly events: CaptainEventPublisher;
  private readonly watchCoordinator?: CaptainWatchCallbackCoordinator;

  constructor(deps: {
    host: PierPluginServerHost;
    store: CaptainStore;
    matters: CaptainMattersClient;
    events: CaptainEventPublisher;
    watchCoordinator?: CaptainWatchCallbackCoordinator;
  }) {
    this.host = deps.host;
    this.store = deps.store;
    this.matters = deps.matters;
    this.events = deps.events;
    this.watchCoordinator = deps.watchCoordinator;
  }

  async getCandidates(params: {
    captain: CaptainInstance;
    subject: PluginSubject;
    query?: string;
    cwd?: string;
  }): Promise<CaptainCandidate[]> {
    if (params.captain.scopeCorrupted) {
      throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，无法查询候选事项。', 409);
    }
    const dep = await this.matters.checkDependency(params.subject);
    if (dep.status !== 'ready') {
      throw new PierError('matters_unavailable', dep.message || '事项底座未就绪。', 503);
    }
    const evidence = await this.matters.queryRoutingEvidence({
      subject: params.subject,
      scope: params.captain.scope,
      query: params.query,
      cwd: params.cwd,
      limit: 8,
    });
    // Strict 5-field whitelist DTO.
    return evidence.candidates.slice(0, 8).map((c) => ({
      matterId: c.matterId,
      title: c.title,
      summary: c.summary,
      activeCoordinatorSessionId: c.activeCoordinatorSessionId,
      status: c.status,
    }));
  }

  async executeMcpRoute(params: {
    captain: CaptainInstance;
    subject: PluginSubject;
    input: CaptainRouteInput;
    defaultWorktreeCwd?: string;
  }): Promise<RouteExecutionOutcome> {
    const { captain, subject, input } = params;
    if (captain.scopeCorrupted) {
      throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，禁止执行路由。', 409);
    }
    const dep = await this.matters.checkDependency(subject);
    if (dep.status !== 'ready') {
      throw new PierError('matters_unavailable', dep.message || '事项底座未就绪。', 503);
    }

    const sourceTurnId = await resolveAuthoritativeCaptainTurnId({
      host: this.host,
      store: this.store,
      captain,
    });

    const existing = await this.store.getRouteByKey(
      captain.id,
      captain.generation,
      sourceTurnId,
      input.itemKey,
    );
    if (existing) return this.buildReplayOutcome(existing);

    const routeId = randomUUID();
    const { route, created } = await this.store.createRoute({
      id: routeId,
      captainId: captain.id,
      generation: captain.generation,
      sourceTurnId,
      itemKey: input.itemKey,
      action: input.action,
      state: input.action === 'ask_user' ? 'waiting_user_confirmation' : 'received',
      intentRef: input.intent,
      ...(input.action === 'dispatch_existing' && { targetMatterId: input.matterId }),
    });
    if (!created) return this.buildReplayOutcome(route);

    if (input.action === 'ask_user') {
      return this.createChoiceForRoute({
        captain,
        subject,
        route,
        matterIds: input.matterIds,
        reason: input.reason,
        fallbackTitle: input.intent.slice(0, 48),
      });
    }

    if (input.action === 'dispatch_existing') {
      return this.dispatchToExistingMatter({
        captain,
        subject,
        route,
        matterId: input.matterId,
        intent: input.intent,
      });
    }

    return this.createNewMatter({
      captain,
      subject,
      route,
      title: input.title,
      intent: input.intent,
      cwd: params.defaultWorktreeCwd ?? captain.cwd,
    });
  }

  async resolveChoice(
    req: unknown,
    choiceId: string,
    input: { optionId: string; expectedVersion: number },
  ): Promise<{ choice: CaptainChoiceRecord; outcome?: RouteExecutionOutcome }> {
    const workspaceId = this.host.workspace().id;
    const ownerId = resolveOwnerId(this.host, req);
    const existingChoice = await this.store.getChoice(choiceId);
    if (!existingChoice) {
      throw new PierError('choice_not_found', '未找到待确认选项。', 404);
    }
    const captain = await this.store.getCaptain(workspaceId, ownerId, existingChoice.captainId);
    if (!captain) {
      throw new PierError('forbidden', '无权操作该确认选项。', 403);
    }
    const option = existingChoice.options.find((o) => o.optionId === input.optionId);
    if (!option) {
      throw new PierError('invalid_option', '选项 ID 无效。', 400);
    }

    // Re-check isolation BEFORE claiming if option targets a matter.
    if (option.kind === 'dispatch_existing' && option.matterId) {
      const decision = evaluateCaptainScope(
        captain.scope,
        option.matterId,
        [],
        captain.scopeCorrupted,
      );
      if (!decision.visibleDownstream) {
        throw new PierError('matter_isolated', '目标事项已被隔离或超出船长作用域，拒绝派发。', 403);
      }
    }

    // Atomic optimistic CAS claim on DB (`WHERE state = 'pending' AND version = ?`).
    const claimedChoice = await this.store.claimChoice(
      existingChoice.id,
      captain.id,
      option.optionId,
      input.expectedVersion,
    );
    if (!claimedChoice) {
      throw new PierError('version_conflict', '该待确认选项已被处理或版本冲突。', 409);
    }

    const route = await this.store.getRoute(existingChoice.routeId);
    if (!route) {
      throw new PierError('route_not_found', '未找到关联路由记录。', 404);
    }

    if (option.kind === 'cancel') {
      await this.store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'failed',
        errorCode: 'cancelled_by_user',
        errorMessage: '用户取消了本次派发。',
      });
      const settled =
        (await this.store.settleChoice(claimedChoice.id, claimedChoice.version, 'cancelled')) ??
        claimedChoice;
      await this.events.emit({
        type: 'choice.resolved',
        ownerId: captain.ownerId,
        resourceId: settled.id,
        payload: {
          captainId: captain.id,
          choiceId: settled.id,
          routeId: route.id,
          optionId: option.optionId,
          state: settled.state,
        },
      });
      return { choice: settled };
    }

    const persistedSubject = await this.store.getSubject(captain.id);
    const subject: PluginSubject = persistedSubject?.subject ?? {
      id: captain.ownerId,
      role: ownerId === 'admin' ? 'admin' : 'user',
    };

    const outcome =
      option.kind === 'dispatch_existing' && option.matterId
        ? await this.dispatchToExistingMatter({
            captain,
            subject,
            route,
            matterId: option.matterId,
            intent: route.intentRef,
          })
        : await this.createNewMatter({
            captain,
            subject,
            route,
            title: option.title || route.intentRef.slice(0, 60),
            intent: route.intentRef,
            cwd: captain.cwd,
          });

    const settled =
      (await this.store.settleChoice(claimedChoice.id, claimedChoice.version, 'resolved')) ??
      claimedChoice;
    await this.events.emit({
      type: 'choice.resolved',
      ownerId: captain.ownerId,
      resourceId: settled.id,
      payload: {
        captainId: captain.id,
        choiceId: settled.id,
        routeId: route.id,
        optionId: option.optionId,
        state: settled.state,
      },
    });

    return { choice: settled, outcome };
  }

  private async createChoiceForRoute(params: {
    captain: CaptainInstance;
    subject: PluginSubject;
    route: CaptainRouteRecord;
    matterIds: readonly string[];
    reason: 'ambiguous' | 'duplicate_in_progress';
    fallbackTitle: string;
  }): Promise<RouteExecutionOutcome> {
    const { captain, subject, route, matterIds, reason, fallbackTitle } = params;
    const evidence = await this.matters.queryRoutingEvidence({
      subject,
      scope: captain.scope,
      matterIds,
      limit: Math.max(1, Math.min(20, matterIds.length)),
    });
    const byId = new Map(evidence.candidates.map((c) => [c.matterId, c]));
    const options: CaptainChoiceOption[] = [];
    for (const mid of matterIds) {
      const match = byId.get(mid);
      if (!match) continue;
      options.push({
        optionId: `opt-existing-${mid.slice(0, 8)}-${randomUUID().slice(0, 4)}`,
        kind: 'dispatch_existing',
        label:
          reason === 'duplicate_in_progress' ? `继续已有：${match.title}` : `归入：${match.title}`,
        matterId: match.matterId,
      });
    }
    options.push({
      optionId: `opt-create-${randomUUID().slice(0, 6)}`,
      kind: 'create_matter',
      label: '新建独立事项',
      title: fallbackTitle,
    });
    if (reason === 'duplicate_in_progress') {
      options.push({
        optionId: `opt-cancel-${randomUUID().slice(0, 6)}`,
        kind: 'cancel',
        label: '取消本次',
      });
    }

    const choice = await this.store.createChoice({
      id: randomUUID(),
      routeId: route.id,
      captainId: captain.id,
      sourceTurnId: route.sourceTurnId,
      options,
      reason,
    });

    await this.events.emit({
      type: 'choice.pending',
      ownerId: captain.ownerId,
      resourceId: choice.id,
      payload: {
        captainId: captain.id,
        choiceId: choice.id,
        routeId: route.id,
        reason,
        optionCount: options.length,
      },
    });

    return { route, choice };
  }

  private async dispatchToExistingMatter(params: {
    captain: CaptainInstance;
    subject: PluginSubject;
    route: CaptainRouteRecord;
    matterId: string;
    intent: string;
  }): Promise<RouteExecutionOutcome> {
    const { captain, subject, route, matterId, intent } = params;

    // Server-side re-verification of scope, isolation, and unique active coordinator
    // using exact matterId targeting so >20 active matters never truncate a valid target.
    const evidence = await this.matters.queryRoutingEvidence({
      subject,
      scope: captain.scope,
      matterIds: [matterId],
      limit: 1,
    });
    const candidate: MattersRoutingCandidate | undefined = evidence.candidates.find(
      (c) => c.matterId === matterId,
    );
    if (!candidate) {
      await this.store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'failed',
        errorCode: 'matter_not_eligible',
        errorMessage: '目标事项不存在、已隔离或超出当前船长作用域。',
      });
      throw new PierError('matter_not_eligible', '目标事项不存在、已隔离或超出作用域。', 403);
    }

    if (candidate.status === 'ambiguous') {
      await this.store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'failed',
        errorCode: 'ambiguous_coordinator',
        errorMessage: '目标事项存在多个有效主控，请先明确唯一主控。',
      });
      throw new PierError('ambiguous_coordinator', '目标事项存在多个有效主控，拒绝盲投。', 409);
    }

    if (!candidate.activeCoordinatorSessionId || candidate.status === 'unavailable') {
      await this.store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'failed',
        errorCode: 'coordinator_unavailable',
        errorMessage: '目标事项当前无在线可用主控。',
      });
      throw new PierError('coordinator_unavailable', '目标事项当前无在线可用主控。', 409);
    }

    const initialTargetSessionId = candidate.activeCoordinatorSessionId;
    const logicalTarget = `matter:${candidate.matterId}`;
    const requestId = route.requestId ?? randomUUID();

    const claimed = await this.store.claimRoute(route.id, route.version, {
      state: 'dispatching',
      requestId,
      action: 'dispatch_existing',
      targetMatterId: candidate.matterId,
      targetSessionId: initialTargetSessionId,
    });
    if (!claimed) {
      throw new PierError('version_conflict', '路由状态已变更，请勿重复提交。', 409);
    }

    const baseline = await this.watchCoordinator?.captureTargetBaseline(
      subject,
      initialTargetSessionId,
    );
    let sendReceipt: Receipt | undefined;
    try {
      sendReceipt = await this.host.requestAs<Receipt>(subject, {
        origin: 'automation',
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(logicalTarget)}/messages`,
        payload: {
          text: formatCaptainRouteEnvelope({
            routeId: claimed.id,
            requestId,
            matterId: candidate.matterId,
            matterTitle: candidate.title,
            intent,
          }),
          requestId,
        },
      });
    } catch (error) {
      const code = error instanceof PierError ? error.code : 'dispatch_failed';
      const msg = error instanceof Error ? error.message : String(error);
      await this.store.updateRoute(claimed.id, {
        expectedVersion: claimed.version,
        state: 'failed',
        errorCode: code,
        errorMessage: msg,
      });
      throw error;
    }

    const receiptSessionId =
      sendReceipt?.sessionId && !sendReceipt.sessionId.includes(':')
        ? sendReceipt.sessionId
        : undefined;
    const landedSessionId =
      sendReceipt?.resolvedSessionId ?? receiptSessionId ?? initialTargetSessionId;

    const receipt: CaptainRouteReceipt = {
      id: claimed.id,
      captainId: captain.id,
      sourceTurnId: claimed.sourceTurnId,
      action: 'existing',
      targetMatterId: candidate.matterId,
      targetSessionId: landedSessionId,
      label: candidate.title,
      status: candidate.status === 'running' ? 'running' : 'queued',
      worktreeManaged: false,
      ts: new Date().toISOString(),
    };

    const delivered =
      (await this.store.updateRoute(claimed.id, {
        expectedVersion: claimed.version,
        state: 'delivered',
        targetSessionId: landedSessionId,
        receipt,
      })) ?? claimed;
    const watched =
      (await this.watchCoordinator?.armDeliveredRoute(delivered, baseline)) ?? delivered;
    await recordRouteReceiptLedger(this.store, captain, receipt, intent);
    await this.events.emit({
      type: 'route.dispatched',
      ownerId: captain.ownerId,
      resourceId: watched.id,
      sessionId: landedSessionId,
      payload: {
        captainId: captain.id,
        action: 'existing',
        targetMatterId: candidate.matterId,
        targetSessionId: landedSessionId,
        label: receipt.label,
        worktreeManaged: false,
      },
    });

    return { route: watched, receipt };
  }

  private async createNewMatter(params: {
    captain: CaptainInstance;
    subject: PluginSubject;
    route: CaptainRouteRecord;
    title: string;
    intent: string;
    cwd: string;
  }): Promise<RouteExecutionOutcome> {
    const { captain, subject, route, title, intent, cwd } = params;
    const requestId = route.requestId ?? randomUUID();

    const claimed = await this.store.claimRoute(route.id, route.version, {
      state: 'dispatching',
      requestId,
      action: 'create_matter',
    });
    if (!claimed) {
      throw new PierError('version_conflict', '路由状态已变更，请勿重复提交。', 409);
    }

    let bootstrapped;
    try {
      bootstrapped = await this.matters.bootstrapMatter({
        subject,
        title,
        prompt: intent,
        agent: captain.agent,
        cwd,
        requestId,
        provider: captain.provider,
        model: captain.model,
        worktree: 'auto',
      });
    } catch (error) {
      const code = error instanceof PierError ? error.code : 'bootstrap_failed';
      const msg = error instanceof Error ? error.message : String(error);
      await this.store.updateRoute(claimed.id, {
        expectedVersion: claimed.version,
        state: 'failed',
        errorCode: code,
        errorMessage: msg,
      });
      throw error;
    }

    const targetMatterId = bootstrapped.matter.id;
    const targetSessionId =
      bootstrapped.coordinatorSessionId ?? bootstrapped.receipt?.sessionId ?? '';
    const worktreeManaged =
      bootstrapped.worktreeManaged === true || bootstrapped.worktree?.managed === true;

    const receipt: CaptainRouteReceipt = {
      id: claimed.id,
      captainId: captain.id,
      sourceTurnId: claimed.sourceTurnId,
      action: 'created',
      targetMatterId,
      targetSessionId,
      label: bootstrapped.matter.title,
      status: 'running',
      worktreeManaged,
      ts: new Date().toISOString(),
    };

    const delivered =
      (await this.store.updateRoute(claimed.id, {
        expectedVersion: claimed.version,
        state: 'delivered',
        targetMatterId,
        targetSessionId,
        receipt,
      })) ?? claimed;
    const watched = (await this.watchCoordinator?.armDeliveredRoute(delivered)) ?? delivered;
    await recordRouteReceiptLedger(this.store, captain, receipt, intent);
    await this.events.emit({
      type: 'route.dispatched',
      ownerId: captain.ownerId,
      resourceId: watched.id,
      sessionId: targetSessionId || undefined,
      payload: {
        captainId: captain.id,
        action: 'created',
        targetMatterId,
        targetSessionId,
        label: receipt.label,
        worktreeManaged,
      },
    });

    return { route: watched, receipt };
  }

  private async buildReplayOutcome(route: CaptainRouteRecord): Promise<RouteExecutionOutcome> {
    const pendingChoice =
      route.state === 'waiting_user_confirmation'
        ? await this.store.getPendingChoiceByRouteId(route.id)
        : undefined;
    return {
      route,
      ...(route.receipt && { receipt: route.receipt }),
      ...(pendingChoice && { choice: pendingChoice }),
      replayed: true,
    };
  }

  async reconcileInflightRoutes(): Promise<{ reconciled: number; uncertain: number }> {
    return reconcileCaptainInflightRoutes(this.host, this.store);
  }
}
