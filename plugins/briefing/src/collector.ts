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
  truncateUtf8,
  type BriefingBucket,
  type BriefingCoordinator,
  type BriefingTriageStatus,
  type InboxFilterRule,
} from './model.ts';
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
      this.host.onHumanSend((sessionId) => {
        if (this.closed) return;
        void this.handleHumanSend(sessionId).catch((err) => {
          this.host.log('warn', 'pier.briefing.human_send_resolve_failed', {
            sessionId,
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

  private async resolveSessionMeta(
    sessionId: string,
    topology: ReadonlyMap<string, SessionTopologyInfo>,
  ): Promise<{ session?: Session; title: string; topo?: SessionTopologyInfo }> {
    const topo = topology.get(sessionId);
    try {
      const list = await this.host.listSessions();
      const session = list.sessions.find((s) => s.id === sessionId);
      return {
        session,
        title: session?.title?.trim() || sessionId,
        topo,
      };
    } catch (err) {
      this.host.log('warn', 'pier.briefing.session_meta_failed', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { title: sessionId, topo };
    }
  }

  private async resolveOwnerForEvent(event?: PierEvent): Promise<string> {
    const payload = asRecord(event?.payload);
    const explicitOwner = pickString(payload, 'ownerId');
    if (explicitOwner) return explicitOwner;
    if (event?.sessionId) {
      try {
        const list = await this.host.listSessions();
        const session = list.sessions.find((s) => s.id === event.sessionId);
        const owner = (session as (Session & { ownerId?: string }) | undefined)?.ownerId;
        if (owner) return owner;
      } catch (err) {
        this.host.log('warn', 'pier.briefing.owner_resolve_failed', {
          sessionId: event.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return DEFAULT_OWNER_ID;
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
      this.store.listAllInboxRules(),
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
    const existing = await this.store.listInboxRules(ownerId);
    if (existing.length > 0) return existing;
    const nowIso = new Date(this.now()).toISOString();
    const saved = await this.store.saveInboxRule(createDefaultInboxRule(ownerId, nowIso));
    return [saved];
  }

  private async resolveTargetCoordinator(
    ownerId: string,
    ruleCoordinatorId: string | undefined,
  ): Promise<{ coordinatorId: string; coordinator?: BriefingCoordinator }> {
    const target = ruleCoordinatorId?.trim();
    if (target && target !== DEFAULT_RULE_COORDINATOR_ID) {
      const explicit = await this.store.getCoordinator(ownerId, target);
      if (explicit) return { coordinatorId: explicit.id, coordinator: explicit };
    }
    const prefs = await this.store.getOwnerPrefs(ownerId);
    if (prefs.defaultCoordinatorId) {
      const def = await this.store.getCoordinator(ownerId, prefs.defaultCoordinatorId);
      if (def) return { coordinatorId: def.id, coordinator: def };
    }
    const all = await this.store.listCoordinators(ownerId);
    if (all[0]) return { coordinatorId: all[0].id, coordinator: all[0] };
    return { coordinatorId: GLOBAL_COORDINATOR_ID };
  }

  async handleHumanSend(sessionId: string, ownerId?: string): Promise<number> {
    const owners = ownerId
      ? [ownerId]
      : [...new Set([DEFAULT_OWNER_ID, ...(await this.store.listKnownOwners())])];
    const nowIso = new Date(this.now()).toISOString();
    let totalResolved = 0;
    for (const owner of owners) {
      const resolved = await this.store.resolveItemsBySession(owner, sessionId, 'human_send');
      const skipped = await this.store.skipQueuedTriageBySession(owner, sessionId, nowIso);
      if (resolved > 0 || skipped > 0) {
        totalResolved += resolved;
        this.hooks.onQueueChanged?.(owner);
      }
    }
    return totalResolved;
  }

  async handleNativeEvent(event: PierEvent): Promise<void> {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    if (event.type !== 'turn.completed' && event.type !== 'turn.failed') return;

    const payload = asRecord(event.payload);

    // Strictly exclude ANY target session (coordinator or rule targetSessionId) from entering the inbox.
    const targetRoutes = await this.findTargetRoutesForSession(sessionId);
    if (targetRoutes.length > 0) {
      if (event.type === 'turn.completed') {
        const turnId = pickString(payload, 'turnId', 'id') || `turn:${event.cursor}`;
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

    const ownerId = await this.resolveOwnerForEvent(event);
    const { hasProvider, items: topoMap } = await this.readTopologySafe();
    const { session, title, topo } = await this.resolveSessionMeta(sessionId, topoMap);
    const turnId = pickString(payload, 'turnId', 'id') || `cursor:${event.cursor}`;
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

    const rules = await this.ensureDefaultRules(ownerId);
    const evaluation = evaluateInboxRules(rules, {
      sessionId,
      sessionTitle: title,
      eventType: event.type,
      text: rawText,
      agent: session?.agent,
      deviceId: session?.device?.id ?? 'local',
      cwd: session?.cwd,
      archived: session?.archived,
      isCoordinatorSession: false,
      topology: topo,
      hasTopologyProvider: hasProvider,
    });

    if (!evaluation.matched || evaluation.action === 'drop') return;

    const resolvedDefault = await this.resolveTargetCoordinator(ownerId, evaluation.coordinatorId);
    const routeCoordinatorId = evaluation.targetSessionId
      ? makeDirectTargetRouteId(evaluation.targetSessionId)
      : resolvedDefault.coordinatorId;

    const dedupeKey = `inbox:${sessionId}:${turnId}`;
    const existing = await this.store.getItemByDedupeKey?.(ownerId, routeCoordinatorId, dedupeKey);
    if (existing) return;

    let bucket: BriefingBucket = 'action_needed';
    let triageStatus: BriefingTriageStatus = 'queued';
    let triageReason: string | undefined;

    if (evaluation.action === 'filter_out') {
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

    const item = await this.store.upsertItem({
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
      ...(evaluation.ruleId && { matchedRuleId: evaluation.ruleId }),
      suggestedOptions: [],
      metadata: buildAncestorMetadata(topo, {
        eventType: event.type,
        ruleAction: evaluation.action,
        ...(evaluation.targetSessionId && { targetSessionId: evaluation.targetSessionId }),
      }),
      reopenIfClosed: false,
    });

    if (evaluation.action === 'triage') {
      const nowMs = this.now();
      const debounceSec =
        resolvedDefault.coordinator?.debounceSeconds ?? briefingLimits.defaultDebounceSeconds;
      const nowIso = new Date(nowMs).toISOString();
      const availableAt = new Date(nowMs + debounceSec * 1000).toISOString();
      const enqueued = await this.store.enqueueTriageItem({
        ownerId,
        coordinatorId: routeCoordinatorId,
        itemId: item.id,
        sessionId,
        turnId,
        availableAt,
        enqueuedAt: nowIso,
      });
      if (enqueued.inserted) {
        this.hooks.onInboxMessageQueued?.(ownerId, routeCoordinatorId, item.id);
      }
    }

    this.hooks.onQueueChanged?.(ownerId);
  }
}
