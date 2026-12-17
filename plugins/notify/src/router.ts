import type { Approval, AttentionSnapshot, Detail, PierEvent, TurnSummary } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginEventBatch,
  PluginSubject,
  PluginWorkspaceInfo,
} from '@ai-pier/core/plugin';
import type { NotifyChannel } from './channels/types.ts';
import {
  normalizeBackgroundSubject,
  type NotifyEventPayload,
  type NotifyPreferences,
} from './model.ts';
import type { PresenceTracker } from './presence.ts';
import type { DedupeMarkInput, NotifyStore } from './store.ts';

export const WATCHED_EVENT_TYPES = [
  'session.discovered',
  'session.updated',
  'session.activity',
  'session.capabilities',
  'approval.requested',
  'turn.completed',
  'turn.failed',
  'plugin.matters.delegation.escalated',
] as const;

export function resolveReliableTurnDurationMs(turn: TurnSummary | undefined): number | undefined {
  if (!turn) return undefined;
  if (turn.status !== 'completed' && turn.status !== 'failed') return undefined;
  if (
    typeof turn.durationMs === 'number' &&
    Number.isFinite(turn.durationMs) &&
    turn.durationMs >= 0
  ) {
    return turn.durationMs;
  }
  if (turn.startedAt && turn.completedAt) {
    const startMs = Date.parse(turn.startedAt);
    const endMs = Date.parse(turn.completedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return endMs - startMs;
    }
  }
  return undefined;
}

export class NotifyRouter {
  private readonly host: PierPluginServerHost;
  private readonly store: NotifyStore;
  private readonly presence: PresenceTracker;
  private readonly channels: readonly NotifyChannel[];
  private workspaceInfo: PluginWorkspaceInfo;
  private hubActive = false;
  private generation = 0;
  private stopWatch?: () => void;
  private stopWorkspaceListener?: () => void;
  private startupReconcileTimer?: ReturnType<typeof setTimeout>;
  private readonly inFlight = new Set<Promise<void>>();
  private lifecycleChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(input: {
    host: PierPluginServerHost;
    store: NotifyStore;
    presence: PresenceTracker;
    channels: readonly NotifyChannel[];
  }) {
    this.host = input.host;
    this.store = input.store;
    this.presence = input.presence;
    this.channels = input.channels;
    this.workspaceInfo = input.host.workspace();
  }

  getWorkspaceRole(): 'hub' | 'node' {
    return this.workspaceInfo.role;
  }

  isHubActive(): boolean {
    return this.hubActive;
  }

  private isGenerationActive(gen: number): boolean {
    return !this.closed && this.hubActive && this.generation === gen;
  }

  private trackInFlight(task: Promise<void>): Promise<void> {
    const cleanup = () => {
      this.inFlight.delete(task);
    };
    this.inFlight.add(task);
    // Attach two-sided cleanup handler without creating an unhandled derived rejection.
    task.then(cleanup, cleanup);
    return task;
  }

  private clearStartupReconcileTimer(): void {
    if (this.startupReconcileTimer !== undefined) {
      clearTimeout(this.startupReconcileTimer);
      this.startupReconcileTimer = undefined;
    }
  }

  async start(): Promise<void> {
    this.workspaceInfo = this.host.workspace();
    this.stopWorkspaceListener = this.host.onWorkspaceChange((next) => {
      this.workspaceInfo = next;
      this.enqueueLifecycle(() => this.syncWorkspaceRole(next.role));
    });
    await this.enqueueLifecycle(() => this.syncWorkspaceRole(this.workspaceInfo.role));
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.stopWorkspaceListener?.();
    this.stopWorkspaceListener = undefined;
    await this.enqueueLifecycle(() => this.deactivateHub());
  }

  /** Wait for any pending Hub/Node role transition and in-flight work to settle. */
  async waitForLifecycle(): Promise<void> {
    await this.lifecycleChain;
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    const run = this.lifecycleChain.then(task, task);
    this.lifecycleChain = run.catch(() => undefined);
    return run;
  }

  private async syncWorkspaceRole(role: 'hub' | 'node'): Promise<void> {
    if (this.closed) return;
    if (role === 'hub') {
      await this.activateHub();
    } else {
      await this.deactivateHub();
    }
  }

  private async activateHub(): Promise<void> {
    if (this.hubActive || this.closed) return;
    const gen = ++this.generation;
    this.hubActive = true;
    for (const channel of this.channels) {
      if (!this.isGenerationActive(gen)) return;
      if (channel.start) {
        try {
          await channel.start();
        } catch (err) {
          this.host.log('warn', 'pier.notify.channel.start_failed', {
            channel: channel.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    if (!this.isGenerationActive(gen)) return;
    const savedCursor = this.store.getWatchCursor();
    this.stopWatch = this.host.watchEvents(
      {
        types: WATCHED_EVENT_TYPES,
        ...(savedCursor ? { after: savedCursor } : {}),
      },
      (batch) => this.handleBatch(batch, gen),
    );
    if (!savedCursor) {
      // Defer initial blocking-item sweep until after Fastify plugin registration completes,
      // preventing FST_ERR_PLUGIN_TIMEOUT deadlocks from calling host.requestAs/app.inject during boot.
      this.clearStartupReconcileTimer();
      const timer = setTimeout(() => {
        if (this.startupReconcileTimer === timer) {
          this.startupReconcileTimer = undefined;
        }
        if (!this.isGenerationActive(gen)) return;
        void this.trackInFlight(
          this.reconcilePendingBlocking(undefined, gen).catch((err) => {
            this.host.log('warn', 'pier.notify.startup_reconcile_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          }),
        );
      }, 0);
      timer.unref?.();
      this.startupReconcileTimer = timer;
    }
  }

  private async deactivateHub(): Promise<void> {
    this.clearStartupReconcileTimer();
    const wasActive = this.hubActive || Boolean(this.stopWatch) || this.inFlight.size > 0;
    this.hubActive = false;
    // Bump generation immediately so every in-flight batch aborts before committing or sending.
    this.generation += 1;
    this.stopWatch?.();
    this.stopWatch = undefined;
    if (wasActive) {
      for (const channel of this.channels) {
        if (channel.stop) {
          try {
            await channel.stop();
          } catch (err) {
            this.host.log('warn', 'pier.notify.channel.stop_failed', {
              channel: channel.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private eligiblePrincipals(): Array<{
    principalId: string;
    subject: PluginSubject;
    preferences: NotifyPreferences;
    activeChannels: NotifyChannel[];
  }> {
    const out: Array<{
      principalId: string;
      subject: PluginSubject;
      preferences: NotifyPreferences;
      activeChannels: NotifyChannel[];
    }> = [];
    for (const item of this.store.listPrincipals()) {
      if (!item.preferences.enabled) continue;
      const activeChannels = this.channels.filter((ch) => {
        if (ch.id === 'web-push' && !item.preferences.channels.webPush) return false;
        if (ch.id === 'feishu' && !item.preferences.channels.feishu) return false;
        return ch.isConfiguredFor(item.principalId);
      });
      if (activeChannels.length > 0) {
        out.push({ ...item, activeChannels });
      }
    }
    return out;
  }

  private async fetchSessionDetail(
    subject: PluginSubject,
    sessionId: string,
    turns = 1,
  ): Promise<Detail | undefined> {
    try {
      return await this.host.requestAs<Detail>(normalizeBackgroundSubject(subject), {
        origin: 'automation',
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=${turns}`,
      });
    } catch {
      return undefined;
    }
  }

  private async fetchApprovals(subject: PluginSubject, sessionId: string): Promise<Approval[]> {
    try {
      const list = await this.host.requestAs<Approval[]>(normalizeBackgroundSubject(subject), {
        origin: 'automation',
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/approvals/inspect`,
      });
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  private async fetchAttention(subject: PluginSubject): Promise<AttentionSnapshot | undefined> {
    try {
      return await this.host.requestAs<AttentionSnapshot>(normalizeBackgroundSubject(subject), {
        origin: 'automation',
        method: 'GET',
        url: '/api/attention',
      });
    } catch {
      return undefined;
    }
  }

  /**
   * Startup / cursor-reset sweep: checks ONLY currently pending blocking items
   * (approvals, pending questions, Matters needs-human escalations).
   * Explicitly never backfills historical completed or failed turns.
   */
  async reconcilePendingBlocking(
    cursor?: { epoch: string; cursor: number },
    expectedGeneration = this.generation,
  ): Promise<void> {
    if (!this.isGenerationActive(expectedGeneration)) return;
    const principals = this.eligiblePrincipals();
    const candidates: Array<{
      notification: NotifyEventPayload;
      channels: NotifyChannel[];
    }> = [];

    for (const p of principals) {
      if (!this.isGenerationActive(expectedGeneration)) return;
      const attention = await this.fetchAttention(p.subject);
      if (!this.isGenerationActive(expectedGeneration)) return;
      if (!attention?.items?.length) continue;
      for (const item of attention.items) {
        if (!this.isGenerationActive(expectedGeneration)) return;
        if (item.source === 'core' && item.sessionId) {
          if (item.reason === 'waiting-approval' && p.preferences.categories.approval) {
            const detail = await this.fetchSessionDetail(p.subject, item.sessionId, 1);
            if (!this.isGenerationActive(expectedGeneration)) return;
            if (
              detail &&
              detail.session.activity.state === 'waiting-approval' &&
              detail.canReview !== false
            ) {
              const approvals = await this.fetchApprovals(p.subject, item.sessionId);
              if (!this.isGenerationActive(expectedGeneration)) return;
              for (const approval of approvals) {
                candidates.push({
                  channels: p.activeChannels,
                  notification: {
                    principalId: p.principalId,
                    subject: p.subject,
                    category: 'approval',
                    dedupeKey: `approval:${item.sessionId}:${approval.key}`,
                    sessionId: item.sessionId,
                    title: detail.session.title || item.title || item.sessionId,
                    summary: approval.title || '需要审批确认',
                    ...(detail.session.device?.name && { deviceName: detail.session.device.name }),
                    approval: {
                      sessionId: item.sessionId,
                      key: approval.key,
                      title: approval.title,
                      description: approval.description,
                      choices: approval.choices,
                    },
                  },
                });
              }
            }
          } else if (item.reason === 'waiting-input' && p.preferences.categories.question) {
            const detail = await this.fetchSessionDetail(p.subject, item.sessionId, 1);
            if (!this.isGenerationActive(expectedGeneration)) return;
            if (detail?.pendingQuestions?.length) {
              for (const pq of detail.pendingQuestions) {
                candidates.push({
                  channels: p.activeChannels,
                  notification: {
                    principalId: p.principalId,
                    subject: p.subject,
                    category: 'question',
                    dedupeKey: `question:${item.sessionId}:${pq.key}`,
                    sessionId: item.sessionId,
                    title: detail.session.title || item.title || item.sessionId,
                    summary: pq.questions[0]?.title || '需要回答问题',
                    ...(detail.session.device?.name && { deviceName: detail.session.device.name }),
                    question: {
                      sessionId: item.sessionId,
                      pending: pq,
                    },
                  },
                });
              }
            }
          }
        } else if (
          item.source === 'matters' &&
          item.reason === 'needs-human' &&
          item.resourceId &&
          p.preferences.categories.escalation
        ) {
          const meta = item.metadata ?? {};
          const revision = Number(meta.escalationRevision ?? 1);
          const childSessionId =
            typeof meta.childSessionId === 'string' ? meta.childSessionId : item.sessionId || '';
          const supervisorSessionId =
            typeof meta.supervisorSessionId === 'string' ? meta.supervisorSessionId : '';
          const matterId =
            typeof meta.matterId === 'string' ? meta.matterId : item.parentResourceId || '';
          const matterTitle = typeof meta.matterTitle === 'string' ? meta.matterTitle : undefined;
          const options = Array.isArray(meta.options)
            ? meta.options.filter((v): v is string => typeof v === 'string')
            : [];
          if (childSessionId) {
            candidates.push({
              channels: p.activeChannels,
              notification: {
                principalId: p.principalId,
                subject: p.subject,
                category: 'escalation',
                dedupeKey: `escalation:${item.resourceId}:${revision}`,
                sessionId: childSessionId,
                title: item.title,
                summary: item.summary || '事项升级等待人工拍板',
                escalation: {
                  matterId,
                  ...(matterTitle ? { matterTitle } : {}),
                  delegationId: item.resourceId,
                  supervisorSessionId,
                  childSessionId,
                  escalationRevision: revision,
                  goal: item.title,
                  reason: item.summary || '等待人工拍板',
                  options,
                },
              },
            });
          }
        }
      }
    }

    await this.commitAndDispatch(cursor, candidates, expectedGeneration);
  }

  async handleBatch(batch: PluginEventBatch, expectedGeneration = this.generation): Promise<void> {
    return this.trackInFlight(this.processBatch(batch, expectedGeneration));
  }

  private async processBatch(batch: PluginEventBatch, expectedGeneration: number): Promise<void> {
    if (!this.isGenerationActive(expectedGeneration)) return;
    const cursor = { epoch: batch.epoch, cursor: batch.cursor };
    if (batch.reset) {
      await this.reconcilePendingBlocking(cursor, expectedGeneration);
      return;
    }

    const principals = this.eligiblePrincipals();
    if (!principals.length || !batch.events.length) {
      if (!this.isGenerationActive(expectedGeneration)) return;
      this.store.commitBatchCursorAndMarks(cursor, []);
      return;
    }

    // Group relevant signals from the batch so we do minimal redundant internal reads.
    const approvalSessions = new Set<string>();
    const questionSessions = new Set<string>();
    const terminalTurns: Array<{
      sessionId: string;
      turnId: string;
      type: 'turn.completed' | 'turn.failed';
    }> = [];
    const escalatedEvents: PierEvent[] = [];

    for (const ev of batch.events) {
      if (ev.type === 'approval.requested') {
        if (ev.sessionId) approvalSessions.add(ev.sessionId);
      } else if (ev.type === 'session.discovered') {
        // Newly discovered sessions (e.g. from a freshly paired/reconnected device) may already
        // be waiting for approval or pending questions; never backfill old completed turns.
        if (ev.sessionId) {
          const state = ev.activity?.state;
          if (!state || state === 'waiting-approval') {
            approvalSessions.add(ev.sessionId);
          }
          if (
            !state ||
            state === 'waiting-approval' ||
            state === 'waiting-input' ||
            state === 'running'
          ) {
            questionSessions.add(ev.sessionId);
          }
        }
      } else if (ev.type === 'session.updated') {
        if (ev.sessionId && (!ev.activity?.state || ev.activity.state === 'waiting-approval')) {
          approvalSessions.add(ev.sessionId);
        }
      } else if (ev.type === 'session.activity') {
        if (ev.sessionId) {
          if (ev.activity?.state === 'waiting-approval') {
            approvalSessions.add(ev.sessionId);
          }
          // Pending questions can occur even while running or waiting-input.
          if (
            ev.activity?.state === 'waiting-input' ||
            ev.activity?.state === 'running' ||
            ev.activity?.state === 'waiting-approval'
          ) {
            questionSessions.add(ev.sessionId);
          }
        }
      } else if (ev.type === 'session.capabilities') {
        if (ev.sessionId) {
          questionSessions.add(ev.sessionId);
          approvalSessions.add(ev.sessionId);
        }
      } else if (ev.type === 'turn.completed' || ev.type === 'turn.failed') {
        if (ev.sessionId && ev.turnId) {
          terminalTurns.push({
            sessionId: ev.sessionId,
            turnId: ev.turnId,
            type: ev.type,
          });
        }
      } else if (ev.type === 'plugin.matters.delegation.escalated') {
        escalatedEvents.push(ev);
      }
    }

    const candidates: Array<{
      notification: NotifyEventPayload;
      channels: NotifyChannel[];
    }> = [];

    for (const p of principals) {
      if (!this.isGenerationActive(expectedGeneration)) return;
      const detailCache = new Map<string, Detail | undefined>();
      const getDetail = async (sessionId: string, turns = 1): Promise<Detail | undefined> => {
        const key = `${sessionId}:${turns}`;
        if (detailCache.has(key)) return detailCache.get(key);
        const detail = await this.fetchSessionDetail(p.subject, sessionId, turns);
        detailCache.set(key, detail);
        if (turns > 1) detailCache.set(`${sessionId}:1`, detail);
        return detail;
      };

      // 1. Native approvals
      if (p.preferences.categories.approval) {
        for (const sessionId of approvalSessions) {
          if (!this.isGenerationActive(expectedGeneration)) return;
          const detail = await getDetail(sessionId, 1);
          if (!this.isGenerationActive(expectedGeneration)) return;
          if (
            !detail ||
            detail.session.activity.state !== 'waiting-approval' ||
            detail.canReview === false
          ) {
            continue;
          }
          const approvals = await this.fetchApprovals(p.subject, sessionId);
          if (!this.isGenerationActive(expectedGeneration)) return;
          for (const approval of approvals) {
            candidates.push({
              channels: p.activeChannels,
              notification: {
                principalId: p.principalId,
                subject: p.subject,
                category: 'approval',
                dedupeKey: `approval:${sessionId}:${approval.key}`,
                sessionId,
                title: detail.session.title || sessionId,
                summary: approval.title || '需要审批确认',
                ...(detail.session.device?.name && { deviceName: detail.session.device.name }),
                approval: {
                  sessionId,
                  key: approval.key,
                  title: approval.title,
                  description: approval.description,
                  choices: approval.choices,
                },
              },
            });
          }
        }
      }

      // 2. Native pending questions (works during running or waiting-input; ordinary waiting-input without pendingQuestions is ignored)
      if (p.preferences.categories.question) {
        for (const sessionId of questionSessions) {
          if (!this.isGenerationActive(expectedGeneration)) return;
          const detail = await getDetail(sessionId, 1);
          if (!this.isGenerationActive(expectedGeneration)) return;
          if (!detail?.pendingQuestions?.length) continue;
          for (const pq of detail.pendingQuestions) {
            candidates.push({
              channels: p.activeChannels,
              notification: {
                principalId: p.principalId,
                subject: p.subject,
                category: 'question',
                dedupeKey: `question:${sessionId}:${pq.key}`,
                sessionId,
                title: detail.session.title || sessionId,
                summary: pq.questions[0]?.title || '需要回答问题',
                ...(detail.session.device?.name && { deviceName: detail.session.device.name }),
                question: {
                  sessionId,
                  pending: pq,
                },
              },
            });
          }
        }
      }

      // 3. Matters escalation (confirmed live as needs-human via ACL-scoped /api/attention)
      if (p.preferences.categories.escalation && escalatedEvents.length > 0) {
        if (!this.isGenerationActive(expectedGeneration)) return;
        const attention = await this.fetchAttention(p.subject);
        if (!this.isGenerationActive(expectedGeneration)) return;
        const liveEscalations = new Map(
          (attention?.items ?? [])
            .filter(
              (item) =>
                item.source === 'matters' && item.reason === 'needs-human' && item.resourceId,
            )
            .map((item) => [item.resourceId!, item]),
        );
        const latestEventByDelegation = new Map<string, PierEvent>();
        for (const ev of escalatedEvents) {
          const delegationId =
            (typeof ev.payload?.delegationId === 'string' && ev.payload.delegationId) ||
            ev.resourceId ||
            '';
          if (!delegationId) continue;
          const liveItem = liveEscalations.get(delegationId);
          if (!liveItem) continue;
          const liveRev =
            liveItem.metadata?.escalationRevision !== undefined
              ? Number(liveItem.metadata.escalationRevision)
              : undefined;
          const prev = latestEventByDelegation.get(delegationId);
          if (!prev) {
            latestEventByDelegation.set(delegationId, ev);
            continue;
          }
          const prevRev =
            prev.payload?.escalationRevision !== undefined
              ? Number(prev.payload.escalationRevision)
              : -1;
          const curRev =
            ev.payload?.escalationRevision !== undefined
              ? Number(ev.payload.escalationRevision)
              : -1;
          if (liveRev !== undefined && curRev === liveRev) {
            latestEventByDelegation.set(delegationId, ev);
          } else if (!(liveRev !== undefined && prevRev === liveRev) && curRev >= prevRev) {
            latestEventByDelegation.set(delegationId, ev);
          }
        }
        for (const [delegationId, ev] of latestEventByDelegation.entries()) {
          const liveItem = liveEscalations.get(delegationId);
          if (!liveItem) continue;
          const meta = liveItem.metadata ?? {};
          const liveRevision =
            meta.escalationRevision !== undefined ? Number(meta.escalationRevision) : undefined;
          const evRevision =
            ev.payload?.escalationRevision !== undefined
              ? Number(ev.payload.escalationRevision)
              : undefined;
          const revision = liveRevision ?? evRevision ?? 1;
          const eventMatchesLiveRevision =
            liveRevision === undefined || evRevision === undefined || evRevision === liveRevision;
          const childSessionId =
            (typeof meta.childSessionId === 'string' && meta.childSessionId) ||
            (typeof ev.payload?.childSessionId === 'string' && ev.payload.childSessionId) ||
            ev.sessionId ||
            '';
          const supervisorSessionId =
            (typeof meta.supervisorSessionId === 'string' && meta.supervisorSessionId) ||
            (typeof ev.payload?.supervisorSessionId === 'string' &&
              ev.payload.supervisorSessionId) ||
            '';
          const matterId =
            (typeof meta.matterId === 'string' && meta.matterId) ||
            (typeof ev.payload?.matterId === 'string' && ev.payload.matterId) ||
            liveItem.parentResourceId ||
            '';
          const matterTitle = typeof meta.matterTitle === 'string' ? meta.matterTitle : undefined;
          const options = Array.isArray(meta.options)
            ? meta.options.filter((v): v is string => typeof v === 'string')
            : eventMatchesLiveRevision && Array.isArray(ev.payload?.options)
              ? ev.payload.options.filter((v): v is string => typeof v === 'string')
              : [];
          const goal =
            (eventMatchesLiveRevision && typeof ev.payload?.goal === 'string' && ev.payload.goal) ||
            liveItem.title;
          const reason =
            liveItem.summary ||
            (eventMatchesLiveRevision &&
              typeof ev.payload?.reason === 'string' &&
              ev.payload.reason) ||
            '等待人工拍板';
          if (!childSessionId) continue;
          candidates.push({
            channels: p.activeChannels,
            notification: {
              principalId: p.principalId,
              subject: p.subject,
              category: 'escalation',
              dedupeKey: `escalation:${delegationId}:${revision}`,
              sessionId: childSessionId,
              title: liveItem.title || goal,
              summary: reason,
              escalation: {
                matterId,
                ...(matterTitle ? { matterTitle } : {}),
                delegationId,
                supervisorSessionId,
                childSessionId,
                escalationRevision: revision,
                goal,
                reason,
                options,
              },
            },
          });
        }
      }

      // 4. Long-running turn terminal states (strictly > longTurnThresholdMs, reliable native duration only)
      if (p.preferences.categories.long_turn && terminalTurns.length > 0) {
        const seenTurns = new Set<string>();
        for (const item of terminalTurns) {
          if (!this.isGenerationActive(expectedGeneration)) return;
          const turnKey = `${item.sessionId}:${item.turnId}`;
          if (seenTurns.has(turnKey)) continue;
          seenTurns.add(turnKey);
          const detail = await getDetail(item.sessionId, 4);
          if (!this.isGenerationActive(expectedGeneration)) return;
          if (!detail?.turns?.length) continue;
          const turn = detail.turns.find((t) => t.id === item.turnId);
          const durationMs = resolveReliableTurnDurationMs(turn);
          if (durationMs === undefined) continue;
          if (!(durationMs > p.preferences.longTurnThresholdMs)) continue;
          const terminalStatus = turn!.status as 'completed' | 'failed';
          candidates.push({
            channels: p.activeChannels,
            notification: {
              principalId: p.principalId,
              subject: p.subject,
              category: 'long_turn',
              dedupeKey: `long_turn:${item.sessionId}:${turn!.id}`,
              sessionId: item.sessionId,
              title: detail.session.title || item.sessionId,
              summary: terminalStatus === 'failed' ? '长耗时任务执行失败' : '长耗时任务已完成',
              ...(detail.session.device?.name && { deviceName: detail.session.device.name }),
              longTurn: {
                sessionId: item.sessionId,
                turnId: turn!.id,
                status: terminalStatus,
                durationMs,
              },
            },
          });
        }
      }
    }

    await this.commitAndDispatch(cursor, candidates, expectedGeneration);
  }

  private async commitAndDispatch(
    cursor: { epoch: string; cursor: number } | undefined,
    candidates: readonly { notification: NotifyEventPayload; channels: NotifyChannel[] }[],
    expectedGeneration: number,
  ): Promise<void> {
    if (!this.isGenerationActive(expectedGeneration)) return;
    // Deduplicate within the same batch before committing to SQLite.
    const uniqueByKey = new Map<
      string,
      { notification: NotifyEventPayload; channels: NotifyChannel[]; mark: DedupeMarkInput }
    >();
    for (const c of candidates) {
      const k = `${c.notification.principalId}\0${c.notification.category}\0${c.notification.dedupeKey}`;
      if (uniqueByKey.has(k)) continue;
      const suppressed = this.presence.isViewing(
        c.notification.principalId,
        c.notification.sessionId,
      );
      uniqueByKey.set(k, {
        ...c,
        mark: {
          principalId: c.notification.principalId,
          category: c.notification.category,
          dedupeKey: c.notification.dedupeKey,
          suppressed,
        },
      });
    }

    if (!this.isGenerationActive(expectedGeneration)) return;
    const marks = [...uniqueByKey.values()].map((entry) => entry.mark);
    const newlyInserted = this.store.commitBatchCursorAndMarks(cursor, marks);
    if (!newlyInserted.length) return;

    const insertedKeys = new Set(
      newlyInserted.map((m) => `${m.principalId}\0${m.category}\0${m.dedupeKey}`),
    );

    for (const [k, entry] of uniqueByKey) {
      if (!this.isGenerationActive(expectedGeneration)) return;
      if (!insertedKeys.has(k)) continue;
      if (entry.mark.suppressed) continue;
      for (const channel of entry.channels) {
        if (!this.isGenerationActive(expectedGeneration)) return;
        try {
          const result = await channel.send(entry.notification);
          if (result.skipped) continue;
          if (this.closed) return;
          this.store.recordDelivery({
            principalId: entry.notification.principalId,
            channel: channel.id,
            category: entry.notification.category,
            dedupeKey: entry.notification.dedupeKey,
            sessionId: entry.notification.sessionId,
            status: result.delivered ? 'sent' : 'failed',
            ...(result.externalMessageId && { externalMessageId: result.externalMessageId }),
            ...(result.error && { error: result.error }),
          });
        } catch (err) {
          if (this.closed) return;
          const msg = err instanceof Error ? err.message : String(err);
          this.store.recordDelivery({
            principalId: entry.notification.principalId,
            channel: channel.id,
            category: entry.notification.category,
            dedupeKey: entry.notification.dedupeKey,
            sessionId: entry.notification.sessionId,
            status: 'failed',
            error: msg,
          });
        }
      }
    }
  }
}
