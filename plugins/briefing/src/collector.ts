import type { Message, PierEvent, Session } from '@ai-pier/core';
import { selectExchanges } from '@ai-pier/core/timeline';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  bucketToPriority,
  createDefaultInboxRule,
  DEFAULT_RULE_COORDINATOR_ID,
  evaluateInboxRules,
  GLOBAL_COORDINATOR_ID,
  makeDirectTargetRouteId,
  matchesCoordinatorScope,
  mayAnyInboxRuleMatchMetadata,
  truncateUtf8,
  type BriefingBucket,
  type BriefingCoordinator,
  type BriefingTriageStatus,
  type InboxFilterRule,
} from './model.ts';
import {
  isSessionArchivedInEvent,
  progressSessionTurnAcrossOwners,
  resolveSessionItemsAcrossOwners,
} from './state-sync.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export const DEFAULT_OWNER_ID = 'admin';

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return undefined;
}

export function extractLastAssistantConclusion(
  messages: readonly Message[],
  turnId?: string,
  maxBytes: number = briefingLimits.rawTextMaxBytes,
): string {
  const candidates = turnId
    ? messages.filter((m) => m.turnId === turnId && !m.provisional)
    : messages.filter((m) => !m.provisional);
  const lastExchange = selectExchanges(candidates).at(-1);
  if (lastExchange) {
    const joined = lastExchange.answer
      .filter(
        (m) =>
          m.role === 'assistant' && !m.presentation && m.phase !== 'commentary' && m.text.trim(),
      )
      .map((m) => m.text.trim())
      .join('\n\n');
    if (joined) return truncateUtf8(joined, maxBytes);
  }
  const fallback = [...candidates].reverse().find((m) => m.role === 'assistant' && m.text.trim());
  return fallback ? truncateUtf8(fallback.text, maxBytes) : '';
}

function buildPreviewSummary(rawText: string, fallbackTitle: string): string {
  const singleLine = rawText.replace(/\s+/g, ' ').trim();
  if (!singleLine) return `${fallbackTitle} 发出新回复。`;
  return singleLine.slice(0, 240);
}

function buildAncestorMetadata(
  topo?: SessionTopologyInfo,
  extra?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const hasAncestors = Boolean(topo?.ancestorGroupIds?.length);
  if (!hasAncestors && !extra) return undefined;
  return {
    ...(extra ?? {}),
    ...(hasAncestors ? { ancestorGroupIds: [...topo!.ancestorGroupIds!] } : {}),
  };
}

export interface CollectorHooks {
  onInboxMessageQueued?(ownerId: string, coordinatorId: string, itemId: string): void;
  onCoordinatorTurnCompleted?(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
    turnId: string,
  ): void;
  onCoordinatorTurnFailed?(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
    errorMessage?: string,
  ): void;
  onQueueChanged?(ownerId: string): void;
}

export class BriefingCollector {
  private readonly host: PierPluginServerHost;
  private readonly store: BriefingStoreLike;
  private readonly hooks: CollectorHooks;
  private readonly now: () => number;
  private readonly unsubscribes: Array<() => void> = [];
  private closed = false;
  private allRulesCache: InboxFilterRule[] | null = null;
  private readonly ownerRulesCache = new Map<string, InboxFilterRule[]>();

  constructor(
    host: PierPluginServerHost,
    store: BriefingStoreLike,
    hooks: CollectorHooks = {},
    now: () => number = Date.now,
  ) {
    this.host = host;
    this.store = store;
    this.hooks = hooks;
    this.now = now;
  }

  start(): void {
    this.unsubscribes.push(
      this.host.onEvent((event) => {
        if (this.closed) return;
        void this.handleNativeEvent(event).catch((err) => {
          this.host.log('warn', 'pier.briefing.native_event_failed', {
            type: event.type,
            sessionId: event.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }),
    );

    this.unsubscribes.push(
      this.host.onHumanSendLifecycle((ev) => {
        if (this.closed || ev.phase !== 'delivered') return;
        void this.handleHumanSend(ev.sessionId).catch((err) => {
          this.host.log('warn', 'pier.briefing.human_send_lifecycle_failed', {
            sessionId: ev.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }),
    );
  }

  stop(): void {
    this.closed = true;
    for (const unsub of this.unsubscribes.splice(0)) unsub();
  }

  private async readTopologySafe(): Promise<{
    hasProvider: boolean;
    items: ReadonlyMap<string, SessionTopologyInfo>;
  }> {
    if (this.host.readSessionTopologyOverview) {
      try {
        const overview = await this.host.readSessionTopologyOverview();
        return {
          hasProvider: overview.hasProvider,
          items: overview.items,
        };
      } catch (err) {
        this.host.log('warn', 'pier.briefing.topology_overview_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        return { hasProvider: false, items: new Map() };
      }
    }
    if (!this.host.readSessionTopology) {
      return { hasProvider: false, items: new Map() };
    }
    try {
      const items = await this.host.readSessionTopology();
      return { hasProvider: items.size > 0, items };
    } catch (err) {
      this.host.log('warn', 'pier.briefing.topology_read_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { hasProvider: false, items: new Map() };
    }
  }

  invalidateRulesCache(ownerId?: string): void {
    this.allRulesCache = null;
    if (ownerId) this.ownerRulesCache.delete(ownerId);
    else this.ownerRulesCache.clear();
  }

  private async listAllInboxRulesCached(): Promise<InboxFilterRule[]> {
    if (this.allRulesCache) return this.allRulesCache;
    const rules = await this.store.listAllInboxRules();
    this.allRulesCache = rules;
    return rules;
  }

  private async resolveEventSessionContext(
    event: PierEvent,
    sessionId: string,
    topology: ReadonlyMap<string, SessionTopologyInfo>,
  ): Promise<{
    ownerId: string;
    session?: Session;
    title: string;
    topo?: SessionTopologyInfo;
  }> {
    const payload = asRecord(event.payload);
    const explicitOwner = pickString(payload, 'ownerId');
    const topo = topology.get(sessionId);
    let session: Session | undefined;
    try {
      const list = await this.host.listSessions();
      session = list.sessions.find((s) => s.id === sessionId);
    } catch (err) {
      this.host.log('warn', 'pier.briefing.session_meta_failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const sessionOwner = (session as (Session & { ownerId?: string }) | undefined)?.ownerId;
    return {
      ownerId: explicitOwner || sessionOwner || DEFAULT_OWNER_ID,
      session,
      title: session?.title?.trim() || sessionId,
      topo,
    };
  }

  /**
   * Returns every coordinator or rule-level target route bound to `sessionId` across ALL owners.
   * Any session acting as a routing target is globally excluded from entering the inbox to
   * prevent self-triggering and cross-session A <-> B ping-pong loops.
   */
  private async findTargetRoutesForSession(
    sessionId: string,
  ): Promise<Array<{ ownerId: string; routeId: string }>> {
    const [boundCoordinators, allRules] = await Promise.all([
      this.store.findCoordinatorsBySessionId(sessionId),
      this.listAllInboxRulesCached(),
    ]);
    const routes: Array<{ ownerId: string; routeId: string }> = [];
    const seen = new Set<string>();
    for (const coord of boundCoordinators) {
      const k = `${coord.ownerId}::${coord.id}`;
      if (!seen.has(k)) {
        seen.add(k);
        routes.push({ ownerId: coord.ownerId, routeId: coord.id });
      }
    }
    const directRouteId = makeDirectTargetRouteId(sessionId);
    for (const rule of allRules) {
      if (!rule.enabled || rule.targetSessionId !== sessionId) continue;
      const k = `${rule.ownerId}::${directRouteId}`;
      if (!seen.has(k)) {
        seen.add(k);
        routes.push({ ownerId: rule.ownerId, routeId: directRouteId });
      }
    }
    return routes;
  }

  async ensureDefaultRules(ownerId: string): Promise<InboxFilterRule[]> {
    const cached = this.ownerRulesCache.get(ownerId);
    if (cached && cached.length > 0) return [...cached];
    const existing = await this.store.listInboxRules(ownerId);
    if (existing.length > 0) {
      this.ownerRulesCache.set(ownerId, existing);
      return [...existing];
    }
    const nowIso = new Date(this.now()).toISOString();
    const saved = await this.store.saveInboxRule(createDefaultInboxRule(ownerId, nowIso));
    const created = [saved];
    this.ownerRulesCache.set(ownerId, created);
    if (this.allRulesCache) this.allRulesCache = [...this.allRulesCache, saved];
    return [...created];
  }

  private async resolveTargetCoordinator(
    ownerId: string,
    ruleCoordinatorId: string | undefined,
    topo: SessionTopologyInfo | undefined,
  ): Promise<{
    coordinatorId: string;
    coordinator?: BriefingCoordinator;
    missingExplicit?: boolean;
    scopeCorrupted?: boolean;
    outOfScope?: boolean;
  }> {
    const scopeTarget = {
      ...(topo?.groupId && { groupId: topo.groupId }),
      ...(topo?.ancestorGroupIds && { ancestorGroupIds: topo.ancestorGroupIds }),
    };
    const target = ruleCoordinatorId?.trim();
    if (target && target !== DEFAULT_RULE_COORDINATOR_ID) {
      const explicit = await this.store.getCoordinator(ownerId, target);
      if (!explicit) {
        return { coordinatorId: target, missingExplicit: true };
      }
      if (explicit.scopeCorrupted) {
        return { coordinatorId: explicit.id, coordinator: explicit, scopeCorrupted: true };
      }
      if (!matchesCoordinatorScope(explicit.scope, scopeTarget)) {
        return { coordinatorId: explicit.id, coordinator: explicit, outOfScope: true };
      }
      return { coordinatorId: explicit.id, coordinator: explicit };
    }

    const prefs = await this.store.getOwnerPrefs(ownerId);
    const all = await this.store.listCoordinators(ownerId);
    const ordered: BriefingCoordinator[] = [];
    if (prefs.defaultCoordinatorId) {
      const def = all.find((c) => c.id === prefs.defaultCoordinatorId);
      if (def) ordered.push(def);
    }
    for (const c of all) {
      if (!ordered.some((o) => o.id === c.id)) ordered.push(c);
    }

    if (ordered.length === 0) {
      return { coordinatorId: GLOBAL_COORDINATOR_ID };
    }

    const matched = ordered.find(
      (c) => c.enabled && !c.scopeCorrupted && matchesCoordinatorScope(c.scope, scopeTarget),
    );
    if (matched) {
      return { coordinatorId: matched.id, coordinator: matched };
    }
    return { coordinatorId: GLOBAL_COORDINATOR_ID, outOfScope: true };
  }

  async handleHumanSend(sessionId: string, ownerId?: string): Promise<number> {
    const nowIso = new Date(this.now()).toISOString();
    if (ownerId) {
      const resolved = await this.store.resolveItemsBySession(ownerId, sessionId, 'human_send', {
        resolvedAt: nowIso,
      });
      const skipped = await this.store.skipQueuedTriageBySession(ownerId, sessionId, nowIso);
      if (resolved > 0 || skipped > 0) this.hooks.onQueueChanged?.(ownerId);
      return resolved;
    }
    return resolveSessionItemsAcrossOwners({
      store: this.store,
      sessionId,
      resolvedBy: 'human_send',
      nowIso,
      defaultOwnerId: DEFAULT_OWNER_ID,
      onOwnerChanged: (owner) => this.hooks.onQueueChanged?.(owner),
    });
  }

  async handleNativeEvent(event: PierEvent): Promise<void> {
    const sessionId = event.sessionId;
    if (!sessionId) return;

    const payload = asRecord(event.payload);
    const explicitTurnId =
      (typeof event.turnId === 'string' && event.turnId.trim()) ||
      pickString(payload, 'turnId', 'id');

    if (event.type === 'session.updated') {
      if (await isSessionArchivedInEvent(this.host, sessionId, payload)) {
        await resolveSessionItemsAcrossOwners({
          store: this.store,
          sessionId,
          resolvedBy: 'session_archived',
          nowIso: new Date(this.now()).toISOString(),
          defaultOwnerId: DEFAULT_OWNER_ID,
          explicitOwner: pickString(payload, 'ownerId'),
          onOwnerChanged: (owner) => this.hooks.onQueueChanged?.(owner),
        });
      }
      return;
    }

    if (event.type === 'turn.started') {
      const targetRoutes = await this.findTargetRoutesForSession(sessionId);
      if (targetRoutes.length > 0) return;
      if (!explicitTurnId) return;
      await progressSessionTurnAcrossOwners({
        store: this.store,
        sessionId,
        newTurnId: explicitTurnId,
        resolvedBy: 'session_progressed',
        nowIso: new Date(this.now()).toISOString(),
        ...(typeof event.cursor === 'number' &&
          Number.isFinite(event.cursor) &&
          event.cursor > 0 && { eventCursor: event.cursor }),
        ...(event.observedAt && { eventAt: event.observedAt }),
        defaultOwnerId: DEFAULT_OWNER_ID,
        explicitOwner: pickString(payload, 'ownerId'),
        onOwnerChanged: (owner) => this.hooks.onQueueChanged?.(owner),
      });
      return;
    }

    if (event.type !== 'turn.completed' && event.type !== 'turn.failed') return;

    // Strictly exclude ANY target session (coordinator or rule targetSessionId) from entering the inbox.
    const targetRoutes = await this.findTargetRoutesForSession(sessionId);
    if (targetRoutes.length > 0) {
      if (event.type === 'turn.completed') {
        const turnId = explicitTurnId || `turn:${event.cursor}`;
        for (const route of targetRoutes) {
          this.hooks.onCoordinatorTurnCompleted?.(route.ownerId, route.routeId, sessionId, turnId);
        }
      } else {
        const message = pickString(payload, 'message', 'error', 'reason');
        for (const route of targetRoutes) {
          this.hooks.onCoordinatorTurnFailed?.(route.ownerId, route.routeId, sessionId, message);
        }
      }
      return;
    }

    const { hasProvider, items: topoMap } = await this.readTopologySafe();
    const { ownerId, session, title, topo } = await this.resolveEventSessionContext(
      event,
      sessionId,
      topoMap,
    );
    const rules = await this.ensureDefaultRules(ownerId);
    const corruptedRules = rules.filter((r) => r.corrupted);
    if (corruptedRules.length > 0) {
      this.host.log('warn', 'pier.briefing.corrupted_rules_skipped', {
        ownerId,
        ruleIds: corruptedRules.map((r) => r.id),
      });
    }

    const baseCandidate = {
      sessionId,
      eventType: event.type,
      agent: session?.agent,
      deviceId: session?.device?.id ?? 'local',
      cwd: session?.cwd,
      archived: session?.archived,
      isCoordinatorSession: false,
      topology: topo,
      hasTopologyProvider: hasProvider,
    } as const;
    if (!mayAnyInboxRuleMatchMetadata(rules, baseCandidate)) return;

    const turnId = explicitTurnId || `cursor:${event.cursor}`;
    const isFailed = event.type === 'turn.failed';

    let rawText = '';
    if (isFailed) {
      const errMsg =
        pickString(payload, 'message', 'error', 'reason', 'code') || '本轮执行失败或通道异常。';
      rawText = truncateUtf8(`执行异常：${errMsg}`, briefingLimits.rawTextMaxBytes);
    } else {
      try {
        const detail = await this.host.readSession(sessionId, 1);
        rawText = extractLastAssistantConclusion(
          detail.messages,
          pickString(payload, 'turnId'),
          briefingLimits.rawTextMaxBytes,
        );
      } catch (err) {
        this.host.log('warn', 'pier.briefing.read_session_failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        rawText = truncateUtf8(
          pickString(payload, 'summary', 'text') ?? '',
          briefingLimits.rawTextMaxBytes,
        );
      }
    }

    const evaluation = evaluateInboxRules(rules, {
      ...baseCandidate,
      sessionTitle: title,
      text: rawText,
    });

    if (!evaluation.matched || evaluation.action === 'drop') return;

    let routeCoordinatorId: string;
    let routeFailureError: string | undefined;
    let shouldEnqueue = evaluation.action === 'triage';

    if (evaluation.targetSessionId) {
      routeCoordinatorId = makeDirectTargetRouteId(evaluation.targetSessionId);
    } else {
      const resolved = await this.resolveTargetCoordinator(ownerId, evaluation.coordinatorId, topo);
      if (resolved.missingExplicit) {
        routeCoordinatorId = resolved.coordinatorId;
        shouldEnqueue = false;
        routeFailureError = `规则指向的目标总控（${resolved.coordinatorId}）不存在，已停止投递，请检查并更新规则配置。`;
      } else if (resolved.scopeCorrupted) {
        routeCoordinatorId = resolved.coordinatorId;
        shouldEnqueue = false;
        routeFailureError = `coordinator_scope_corrupted: 目标总控（${resolved.coordinatorId}）的作用域配置损坏，已 fail-closed 阻断自动派发。`;
      } else if (resolved.outOfScope) {
        // Enforce coordinator scope: never route out-of-scope sessions to a restricted coordinator.
        if (evaluation.coordinatorId && evaluation.coordinatorId !== DEFAULT_RULE_COORDINATOR_ID) {
          return;
        }
        return;
      } else {
        routeCoordinatorId = resolved.coordinatorId;
      }
    }

    const dedupeKey = `inbox:${sessionId}:${turnId}`;

    let bucket: BriefingBucket = 'action_needed';
    let triageStatus: BriefingTriageStatus = 'queued';
    let triageReason: string | undefined;

    if (routeFailureError) {
      bucket = 'action_needed';
      triageStatus = 'failed';
      triageReason = routeFailureError;
    } else if (evaluation.action === 'filter_out') {
      bucket = 'filtered';
      triageStatus = 'triaged';
      triageReason = evaluation.ignoredKeyword
        ? `命中忽略关键词「${evaluation.ignoredKeyword}」`
        : `命中过滤规则「${evaluation.ruleName ?? evaluation.ruleId ?? ''}」`;
    } else if (evaluation.action === 'inbox_direct') {
      bucket = 'action_needed';
      triageStatus = 'triaged';
      triageReason = `命中直通规则「${evaluation.ruleName ?? evaluation.ruleId ?? ''}」`;
    } else {
      bucket = 'action_needed';
      triageStatus = 'queued';
    }

    const displayTitle = isFailed
      ? `${title} · 执行异常`.slice(0, briefingLimits.titleMaxChars)
      : title.slice(0, briefingLimits.titleMaxChars);
    const summary = buildPreviewSummary(rawText, title);
    const nowIso = new Date(this.now()).toISOString();
    const eventCursor =
      typeof event.cursor === 'number' && Number.isFinite(event.cursor) && event.cursor > 0
        ? event.cursor
        : undefined;

    const ingested = await this.store.ingestInboxMessage(
      {
        ownerId,
        coordinatorId: routeCoordinatorId,
        dedupeKey,
        sessionId,
        sessionTitle: title,
        ...(topo?.groupId && { groupId: topo.groupId }),
        ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
        turnId,
        source: 'lead_inbox',
        bucket,
        priority: bucketToPriority(bucket, isFailed),
        reason: isFailed ? 'turn.failed' : 'session_reply',
        title: displayTitle,
        summary,
        rawText: rawText || summary,
        triageStatus,
        ...(triageReason && { triageReason }),
        ...(routeFailureError && { triageError: routeFailureError }),
        ...(evaluation.ruleId && { matchedRuleId: evaluation.ruleId }),
        suggestedOptions: [],
        ...(eventCursor !== undefined && { eventCursor }),
        ...(event.observedAt && { eventAt: event.observedAt }),
        supersedeEarlierTurns: true,
        metadata: buildAncestorMetadata(topo, {
          eventType: event.type,
          ruleAction: evaluation.action,
          ...(evaluation.targetSessionId && { targetSessionId: evaluation.targetSessionId }),
        }),
        reopenIfClosed: false,
      },
      shouldEnqueue
        ? {
            ownerId,
            coordinatorId: routeCoordinatorId,
            sessionId,
            turnId,
            availableAt: nowIso,
            enqueuedAt: nowIso,
          }
        : undefined,
    );

    if (!ingested.inserted) return;

    if (shouldEnqueue && ingested.queueEntry) {
      this.hooks.onInboxMessageQueued?.(ownerId, routeCoordinatorId, ingested.item.id);
    }

    this.hooks.onQueueChanged?.(ownerId);
  }
}
