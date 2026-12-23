import type { AttentionItem, Message, PierEvent, Session } from '@ai-pier/core';
import { selectExchanges } from '@ai-pier/core/timeline';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  briefingLimits,
  GLOBAL_COORDINATOR_ID,
  matchesCoordinatorScope,
  truncateUtf8,
  type BriefingCoordinator,
  type BriefingPriority,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

export const DEFAULT_OWNER_ID = 'admin';

export function extractLastAssistantConclusion(
  messages: readonly Message[],
  turnId?: string,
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
    if (joined) return truncateUtf8(joined, briefingLimits.excerptMaxBytes);
  }
  const fallback = [...candidates].reverse().find((m) => m.role === 'assistant' && m.text.trim());
  return fallback ? truncateUtf8(fallback.text, briefingLimits.excerptMaxBytes) : '';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(
  obj: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function pickStringArray(obj: Record<string, unknown> | undefined, key: string): string[] {
  const val = obj?.[key];
  if (!Array.isArray(val)) return [];
  return val
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .slice(0, briefingLimits.maxOptions);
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
  onBufferAppended?(ownerId: string, coordinatorId: string): void;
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
  private readonly unsubscribes: Array<() => void> = [];
  private closed = false;

  constructor(host: PierPluginServerHost, store: BriefingStoreLike, hooks: CollectorHooks = {}) {
    this.host = host;
    this.store = store;
    this.hooks = hooks;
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

    if (this.host.onPluginEvent) {
      this.unsubscribes.push(
        this.host.onPluginEvent((event) => {
          if (this.closed) return;
          void this.handlePluginEvent(event).catch((err) => {
            this.host.log('warn', 'pier.briefing.plugin_event_failed', {
              type: event.type,
              sessionId: event.sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }),
      );
    }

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
        void this.handleHumanSend(ev.sessionId).catch(() => undefined);
      }),
    );
  }

  stop(): void {
    this.closed = true;
    for (const unsub of this.unsubscribes.splice(0)) unsub();
  }

  private async readTopologySafe(): Promise<ReadonlyMap<string, SessionTopologyInfo>> {
    if (!this.host.readSessionTopology) return new Map();
    try {
      return await this.host.readSessionTopology();
    } catch (err) {
      this.host.log('warn', 'pier.briefing.topology_read_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return new Map();
    }
  }

  private async resolveSessionMeta(
    sessionId: string,
    topology?: ReadonlyMap<string, SessionTopologyInfo>,
  ): Promise<{ session?: Session; title: string; topo?: SessionTopologyInfo }> {
    const topoMap = topology ?? (await this.readTopologySafe());
    const topo = topoMap.get(sessionId);
    try {
      const list = await this.host.listSessions();
      const session = list.sessions.find((s) => s.id === sessionId);
      return {
        session,
        title: session?.title?.trim() || sessionId,
        topo,
      };
    } catch {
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
      } catch {
        /* fallback to default owner */
      }
    }
    return DEFAULT_OWNER_ID;
  }

  /**
   * Returns every coordinator bound to `sessionId` across ALL owners and instances.
   * Any session bound to any coordinator instance is excluded from all deterministic
   * queues and all coordinators' soft buffers to prevent cross-coordinator recursion.
   */
  private async findBoundCoordinators(sessionId: string): Promise<BriefingCoordinator[]> {
    return this.store.findCoordinatorsBySessionId(sessionId);
  }

  private async getAllCoordinatorSessionIds(): Promise<Set<string>> {
    const all = await this.store.listAllCoordinators();
    const ids = new Set<string>();
    for (const coord of all) {
      if (coord.coordinatorSessionId) ids.add(coord.coordinatorSessionId);
    }
    return ids;
  }

  async handleHumanSend(sessionId: string, ownerId?: string): Promise<number> {
    const owners = ownerId
      ? [ownerId]
      : [...new Set([DEFAULT_OWNER_ID, ...(await this.store.listKnownOwners())])];
    let totalResolved = 0;
    for (const owner of owners) {
      const resolved = await this.store.resolveItemsBySession(owner, sessionId, 'human_send');
      if (resolved > 0) {
        totalResolved += resolved;
        this.hooks.onQueueChanged?.(owner);
      }
    }
    return totalResolved;
  }

  async handleNativeEvent(event: PierEvent): Promise<void> {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    const payload = asRecord(event.payload);

    // Strictly exclude ANY coordinator instance's session from feeding back into itself
    // or into any sibling coordinator instance (prevents coordinator A <-> B recursion).
    const boundCoordinators = await this.findBoundCoordinators(sessionId);
    if (boundCoordinators.length > 0) {
      if (event.type === 'turn.completed') {
        const turnId = pickString(payload, 'turnId', 'id') || `turn:${event.cursor}`;
        for (const coord of boundCoordinators) {
          this.hooks.onCoordinatorTurnCompleted?.(coord.ownerId, coord.id, sessionId, turnId);
        }
      } else if (event.type === 'turn.failed') {
        const message = pickString(payload, 'message', 'error', 'reason');
        for (const coord of boundCoordinators) {
          this.hooks.onCoordinatorTurnFailed?.(coord.ownerId, coord.id, sessionId, message);
        }
      }
      return;
    }

    const ownerId = await this.resolveOwnerForEvent(event);

    if (event.type === 'approval.requested') {
      const { session, title, topo } = await this.resolveSessionMeta(sessionId);
      if (session?.archived) return;
      const approvalTitle = pickString(payload, 'title', 'tool', 'command') || '需要审批确认';
      const approvalDesc =
        pickString(payload, 'description', 'summary', 'reason') ||
        `${title} 正在等待工具执行审批。`;
      await this.store.upsertItem({
        ownerId,
        coordinatorId: GLOBAL_COORDINATOR_ID,
        dedupeKey: `det:approval:${sessionId}`,
        sessionId,
        sessionTitle: title,
        ...(topo?.groupId && { groupId: topo.groupId }),
        ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
        source: 'deterministic',
        priority: 'urgent',
        reason: 'approval.requested',
        title: approvalTitle.slice(0, briefingLimits.titleMaxChars),
        summary: approvalDesc.slice(0, briefingLimits.summaryMaxChars),
        suggestedOptions: pickStringArray(payload, 'choices'),
        recommendedAction: '请审批或直接回复指令继续执行',
        metadata: buildAncestorMetadata(topo),
        reopenIfClosed: true,
      });
      this.hooks.onQueueChanged?.(ownerId);
      return;
    }

    if (event.type === 'approval.resolved') {
      const resolved = await this.store.resolveItemsBySession(
        ownerId,
        sessionId,
        'approval_resolved',
        {
          reasons: ['approval.requested', 'waiting-approval'],
        },
      );
      if (resolved > 0) this.hooks.onQueueChanged?.(ownerId);
      return;
    }

    if (event.type === 'session.activity') {
      const state = pickString(payload, 'state', 'activityState');
      if (state === 'waiting-input' || state === 'waiting-approval') {
        const { session, title, topo } = await this.resolveSessionMeta(sessionId);
        if (session?.archived) return;
        const isApproval = state === 'waiting-approval';
        await this.store.upsertItem({
          ownerId,
          coordinatorId: GLOBAL_COORDINATOR_ID,
          dedupeKey: isApproval ? `det:approval:${sessionId}` : `det:waiting-input:${sessionId}`,
          sessionId,
          sessionTitle: title,
          ...(topo?.groupId && { groupId: topo.groupId }),
          ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
          source: 'deterministic',
          priority: 'urgent',
          reason: state,
          title: isApproval ? `${title} · 等待审批` : `${title} · 等待你的输入`,
          summary:
            pickString(payload, 'focusText', 'summary', 'question') ||
            (isApproval ? '会话正阻塞在审批确认阶段。' : '会话提出问题并等待你回复后继续。'),
          suggestedOptions: pickStringArray(payload, 'options'),
          recommendedAction: isApproval ? '请审批通过或拒绝' : '请直接在此回复你的选择或补充信息',
          metadata: buildAncestorMetadata(topo),
          reopenIfClosed: true,
        });
        this.hooks.onQueueChanged?.(ownerId);
      } else if (state === 'running') {
        const resolved = await this.store.resolveItemsBySession(
          ownerId,
          sessionId,
          'activity_resumed',
          {
            reasons: ['approval.requested', 'waiting-approval', 'waiting-input'],
          },
        );
        if (resolved > 0) this.hooks.onQueueChanged?.(ownerId);
      }
      return;
    }

    if (event.type === 'turn.failed') {
      const { session, title, topo } = await this.resolveSessionMeta(sessionId);
      if (session?.archived) return;
      const errMsg =
        pickString(payload, 'message', 'error', 'reason', 'code') || '本轮执行失败或通道异常。';
      await this.store.upsertItem({
        ownerId,
        coordinatorId: GLOBAL_COORDINATOR_ID,
        dedupeKey: `det:failed:${sessionId}`,
        sessionId,
        sessionTitle: title,
        ...(topo?.groupId && { groupId: topo.groupId }),
        ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
        source: 'deterministic',
        priority: 'failed',
        reason: 'turn.failed',
        title: `${title} · 执行失败`,
        summary: errMsg.slice(0, briefingLimits.summaryMaxChars),
        recommendedAction: '检查失败原因、切换模型通道或回复重试',
        metadata: buildAncestorMetadata(topo),
        reopenIfClosed: true,
      });
      this.hooks.onQueueChanged?.(ownerId);
      return;
    }

    if (event.type === 'turn.completed') {
      await this.collectCompletedTurn(ownerId, sessionId, event);
    }
  }

  private async collectCompletedTurn(
    ownerId: string,
    sessionId: string,
    event: PierEvent,
  ): Promise<void> {
    // Zero-overhead short-circuit when no AI coordinator instance is enabled for this owner.
    const coordinators = await this.store.listCoordinators(ownerId);
    const eligible = coordinators.filter((c) => c.enabled && !c.deterministicOnly);
    if (eligible.length === 0) return;

    const topoMap = await this.readTopologySafe();
    const topo = topoMap.get(sessionId);
    // Skip managed child sessions so coordinators only track group leads & standalone sessions.
    if (topo?.isManagedChild) return;

    const matched = eligible.filter((c) =>
      matchesCoordinatorScope(c.scope, {
        groupId: topo?.groupId,
        ancestorGroupIds: topo?.ancestorGroupIds,
      }),
    );
    if (matched.length === 0) return;

    const { session, title } = await this.resolveSessionMeta(sessionId, topoMap);
    if (session?.archived) return;

    const payload = asRecord(event.payload);
    const turnId = pickString(payload, 'turnId', 'id') || `cursor:${event.cursor}`;

    const needBuffer: BriefingCoordinator[] = [];
    for (const coord of matched) {
      const existingWatermark = await this.store.getWatermark(ownerId, coord.id, sessionId);
      if (existingWatermark?.lastProcessedTurnId !== turnId) {
        needBuffer.push(coord);
      }
    }
    if (needBuffer.length === 0) return;

    let excerpt = '';
    try {
      const detail = await this.host.readSession(sessionId, 1);
      excerpt = extractLastAssistantConclusion(detail.messages, pickString(payload, 'turnId'));
    } catch {
      excerpt = pickString(payload, 'summary', 'text') ?? '';
    }
    excerpt = truncateUtf8(excerpt || `${title} 已完成一轮执行。`, briefingLimits.excerptMaxBytes);

    const eventAt = new Date().toISOString();
    for (const coord of needBuffer) {
      const { inserted } = await this.store.appendBuffer({
        ownerId,
        coordinatorId: coord.id,
        sessionId,
        sessionTitle: title,
        ...(topo?.groupId && { groupId: topo.groupId }),
        ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
        turnId,
        excerpt,
        eventAt,
      });
      await this.store.setWatermark(ownerId, coord.id, sessionId, turnId, eventAt);
      if (inserted) {
        const pendingCount = await this.store.countUnconsumedBuffer(ownerId, coord.id);
        const digestState = await this.store.getDigestState(ownerId, coord.id);
        await this.store.saveDigestState(coord.id, {
          ...digestState,
          pendingBufferCount: pendingCount,
          updatedAt: new Date().toISOString(),
        });
        this.hooks.onBufferAppended?.(ownerId, coord.id);
      }
    }
  }

  async handlePluginEvent(event: PierEvent): Promise<void> {
    if (event.type.startsWith('plugin.briefing.')) return;
    const payload = asRecord(event.payload);
    const sessionId =
      event.sessionId || pickString(payload, 'supervisorSessionId', 'childSessionId', 'sessionId');
    if (!sessionId) return;
    const bound = await this.findBoundCoordinators(sessionId);
    if (bound.length > 0) return;

    const ownerId = await this.resolveOwnerForEvent(event);
    const lowerType = event.type.toLowerCase();
    const isResolvedEvent =
      lowerType.includes('.resolved') ||
      lowerType.includes('.completed') ||
      lowerType.includes('.cancelled');
    if (isResolvedEvent) {
      const resolved = await this.store.resolveItemsBySession(
        ownerId,
        sessionId,
        'plugin_resolved',
        {
          reasons: ['needs-human', 'no_progress', 'plugin_attention'],
        },
      );
      if (resolved > 0) this.hooks.onQueueChanged?.(ownerId);
      return;
    }

    const isNeedsHuman =
      lowerType.includes('escalat') ||
      lowerType.includes('needs_human') ||
      lowerType.includes('needs-human');
    const isStalled = lowerType.includes('no_progress') || lowerType.includes('stalled');
    if (!isNeedsHuman && !isStalled) return;

    const { session, title, topo } = await this.resolveSessionMeta(sessionId);
    if (session?.archived) return;
    const resourceId = pickString(payload, 'delegationId', 'resourceId') || sessionId;
    const priority: BriefingPriority = isNeedsHuman ? 'urgent' : 'failed';
    const reason = isNeedsHuman ? 'needs-human' : 'no_progress';
    const itemTitle =
      pickString(payload, 'title', 'goal') ||
      (isNeedsHuman ? `${title} · 等待你拍板` : `${title} · 疑似无进展`);
    const summary =
      pickString(payload, 'reason', 'summary') ||
      (isNeedsHuman ? '协作流程触发人工拍板升级。' : '任务长时间无进展，请确认是否继续或介入。');

    await this.store.upsertItem({
      ownerId,
      coordinatorId: GLOBAL_COORDINATOR_ID,
      dedupeKey: `det:plugin:${reason}:${resourceId}`,
      sessionId,
      sessionTitle: title,
      ...(topo?.groupId && { groupId: topo.groupId }),
      ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
      source: 'deterministic',
      priority,
      reason,
      title: itemTitle.slice(0, briefingLimits.titleMaxChars),
      summary: summary.slice(0, briefingLimits.summaryMaxChars),
      suggestedOptions: pickStringArray(payload, 'options'),
      recommendedAction: isNeedsHuman
        ? '选择推荐方案或直接回复批示'
        : '检查会话状态或下发下一步指令',
      metadata: buildAncestorMetadata(topo),
      reopenIfClosed: true,
    });
    this.hooks.onQueueChanged?.(ownerId);
  }

  /**
   * Reconciles current merged attention items from the host (`listAttention`)
   * into the deterministic queue (0 Token), skipping this plugin's own items
   * and skipping every bound coordinator session across all instances.
   */
  async reconcileAttention(ownerId: string, request?: unknown): Promise<number> {
    if (!this.host.listAttention) return 0;
    let items: readonly AttentionItem[];
    try {
      items = await this.host.listAttention(request ? { request } : undefined);
    } catch (err) {
      this.host.log('warn', 'pier.briefing.attention_reconcile_failed', {
        ownerId,
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
    const coordSessionIds = await this.getAllCoordinatorSessionIds();
    const topoMap = await this.readTopologySafe();
    let synced = 0;

    for (const att of items) {
      if (att.source === 'briefing') continue;
      const sessionId = att.sessionId;
      if (!sessionId || coordSessionIds.has(sessionId)) continue;

      const reason = att.reason;
      let priority: BriefingPriority;
      if (reason === 'waiting-approval' || reason === 'waiting-input' || reason === 'needs-human') {
        priority = 'urgent';
      } else if (reason === 'failed' || reason === 'no_progress' || att.severity === 'urgent') {
        priority = reason === 'failed' || reason === 'no_progress' ? 'failed' : 'urgent';
      } else {
        continue;
      }

      const topo = topoMap.get(sessionId);
      const meta = asRecord(att.metadata);
      const options = pickStringArray(meta, 'options');
      const dedupeKey =
        att.source === 'core'
          ? `det:${reason === 'waiting-approval' ? 'approval' : reason}:${sessionId}`
          : `det:plugin:${reason}:${att.resourceId || att.id}`;

      await this.store.upsertItem({
        ownerId,
        coordinatorId: GLOBAL_COORDINATOR_ID,
        dedupeKey,
        sessionId,
        sessionTitle: att.title || sessionId,
        ...(topo?.groupId && { groupId: topo.groupId }),
        ...(topo?.groupTitle && { groupTitle: topo.groupTitle }),
        source: 'deterministic',
        priority,
        reason,
        title: (att.title || sessionId).slice(0, briefingLimits.titleMaxChars),
        summary: (att.summary || `状态：${reason}`).slice(0, briefingLimits.summaryMaxChars),
        suggestedOptions: options,
        metadata: buildAncestorMetadata(topo, { attentionId: att.id, attentionSource: att.source }),
        reopenIfClosed: false,
      });
      synced += 1;
    }

    if (synced > 0) this.hooks.onQueueChanged?.(ownerId);
    return synced;
  }
}
