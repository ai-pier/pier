import type {
  Approval,
  AttentionItem,
  AttentionSnapshot,
  Detail,
  Message,
  PierEvent,
} from '@ai-pier/core';
import { selectExchanges } from '@ai-pier/core/timeline';
import type {
  PierPluginServerHost,
  PluginEventBatch,
  PluginSubject,
  PluginWorkspaceInfo,
} from '@ai-pier/core/plugin';
import type { ChannelDeliveryResult, NotifyChannel } from './channels/types.ts';
import {
  normalizeBackgroundSubject,
  type NotifyEventPayload,
  type NotifyPreferences,
  type NotifyTurnTerminalDetail,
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
  'plugin.matters-next.delegation.escalated',
] as const;

export function extractTurnFinalText(
  messages: readonly Message[],
  turnId: string,
): string | undefined {
  const last = selectExchanges(messages.filter((m) => m.turnId === turnId && !m.provisional)).at(
    -1,
  );
  if (!last) return undefined;
  return (
    last.answer
      .filter(
        (m) =>
          m.role === 'assistant' && !m.presentation && m.phase !== 'commentary' && m.text.trim(),
      )
      .map((m) => m.text)
      .join('\n\n') || undefined
  );
}

function isEscalation(item: AttentionItem): item is AttentionItem & {
  source: 'matters' | 'matters-next';
  resourceId: string;
} {
  return (
    (item.source === 'matters' || item.source === 'matters-next') &&
    item.reason === 'needs-human' &&
    Boolean(item.resourceId)
  );
}

function escalationKey(source: 'matters' | 'matters-next', delegationId: string): string {
  return source === 'matters-next'
    ? `escalation:matters-next:${delegationId}`
    : `escalation:${delegationId}`;
}

export class NotifyRouter {
  private readonly host: PierPluginServerHost;
  private readonly store: NotifyStore;
  private readonly presence: PresenceTracker;
  private readonly channels: readonly NotifyChannel[];
  private readonly now: () => number;
  private workspaceInfo: PluginWorkspaceInfo;
  private hubActive = false;
  private hubActivatedAtMs = 0;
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
    now?: () => number;
  }) {
    this.host = input.host;
    this.store = input.store;
    this.presence = input.presence;
    this.channels = input.channels;
    this.now = input.now ?? Date.now;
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
    this.hubActivatedAtMs = this.now();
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
    // Start at the live journal head. Replaying a saved cursor would send pre-start replies.
    this.stopWatch = this.host.watchEvents({ types: WATCHED_EVENT_TYPES }, (batch) =>
      this.handleBatch(batch, gen),
    );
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

  private async deactivateHub(): Promise<void> {
    this.clearStartupReconcileTimer();
    const wasActive = this.hubActive || Boolean(this.stopWatch) || this.inFlight.size > 0;
    this.hubActive = false;
    this.hubActivatedAtMs = 0;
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
        url:
          `/api/sessions/${encodeURIComponent(sessionId)}?turns=${turns}` +
          (turns === 4 ? '&toolBodies=on-demand' : ''),
      });
    } catch {
      return undefined;
    }
  }

  private async fetchTerminalRole(
    subject: PluginSubject,
    sessionId: string,
    pluginId: string | undefined,
  ): Promise<NotifyTurnTerminalDetail['role'] | undefined> {
    if (pluginId === undefined) return 'standalone';
    if (pluginId !== 'matters' && pluginId !== 'matters-next') return undefined;
    try {
      const { role, delegated } = await this.host.requestAs<{
        role?: string;
        delegated?: boolean;
      }>(normalizeBackgroundSubject(subject), {
        origin: 'automation',
        method: 'GET',
        url: `/api/${pluginId}/sessions/${encodeURIComponent(sessionId)}/role`,
      });
      if (delegated) return undefined;
      return role === 'coordinator' || role === 'standalone' ? role : undefined;
    } catch {
      // An inaccessible role never establishes that a session is standalone.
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
        } else if (p.preferences.categories.escalation && isEscalation(item)) {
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
                dedupeKey: `${escalationKey(item.source, item.resourceId)}:${revision}`,
                sessionId: childSessionId,
                title: item.title,
                summary: item.summary || '事项升级等待人工拍板',
                escalation: {
                  source: item.source,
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

    const { sessionGroupingPluginId } = this.host.workspace();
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
          // Remote Nodes replay unacknowledged events after Hub restarts with fresh Hub cursors
          // but their original observedAt; never push historical turns completed before activation.
          const observedMs = Date.parse(ev.observedAt);
          if (Number.isFinite(observedMs) && observedMs < this.hubActivatedAtMs) {
            continue;
          }
          terminalTurns.push({
            sessionId: ev.sessionId,
            turnId: ev.turnId,
            type: ev.type,
          });
        }
      } else if (
        ev.type === 'plugin.matters.delegation.escalated' ||
        ev.type === 'plugin.matters-next.delegation.escalated'
      ) {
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
            .filter(isEscalation)
            .map((item) => [escalationKey(item.source, item.resourceId), item]),
        );
        const latestEventByDelegation = new Map<string, PierEvent>();
        for (const ev of escalatedEvents) {
          const delegationId =
            (typeof ev.payload?.delegationId === 'string' && ev.payload.delegationId) ||
            ev.resourceId ||
            '';
          if (!delegationId) continue;
          const source =
            ev.type === 'plugin.matters-next.delegation.escalated' ? 'matters-next' : 'matters';
          const key = escalationKey(source, delegationId);
          const liveItem = liveEscalations.get(key);
          if (!liveItem) continue;
          const liveRev =
            liveItem.metadata?.escalationRevision !== undefined
              ? Number(liveItem.metadata.escalationRevision)
              : undefined;
          const prev = latestEventByDelegation.get(key);
          if (!prev) {
            latestEventByDelegation.set(key, ev);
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
            latestEventByDelegation.set(key, ev);
          } else if (!(liveRev !== undefined && prevRev === liveRev) && curRev >= prevRev) {
            latestEventByDelegation.set(key, ev);
          }
        }
        for (const [key, ev] of latestEventByDelegation) {
          const liveItem = liveEscalations.get(key);
          if (!liveItem) continue;
          const meta = liveItem.metadata ?? {};
          const liveRevision =
            meta.escalationRevision !== undefined ? Number(meta.escalationRevision) : undefined;
          const evRevision =
            ev.payload?.escalationRevision !== undefined
              ? Number(ev.payload.escalationRevision)
              : undefined;
          const revision = liveRevision ?? evRevision ?? 1;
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
            : [];
          const goal = liveItem.title;
          const reason = liveItem.summary || '等待人工拍板';
          if (!childSessionId) continue;
          candidates.push({
            channels: p.activeChannels,
            notification: {
              principalId: p.principalId,
              subject: p.subject,
              category: 'escalation',
              dedupeKey: `${key}:${revision}`,
              sessionId: childSessionId,
              title: liveItem.title || goal,
              summary: reason,
              escalation: {
                source: liveItem.source,
                matterId,
                ...(matterTitle ? { matterTitle } : {}),
                delegationId: liveItem.resourceId,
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

      // 4. Only coordinator and standalone sessions can deliver terminal answers.
      if (p.preferences.categories.turn_terminal && terminalTurns.length > 0) {
        const roles = new Map<string, NotifyTurnTerminalDetail['role'] | undefined>();
        for (const item of terminalTurns) {
          if (!this.isGenerationActive(expectedGeneration)) return;
          const { sessionId, turnId } = item;
          const detail = await getDetail(sessionId, 4);
          if (!this.isGenerationActive(expectedGeneration)) return;
          if (!detail || detail.session.visibility === 'hidden' || detail.session.ephemeral)
            continue;
          const turn = detail.turns?.find((t) => t.id === turnId);
          const status = item.type === 'turn.failed' ? 'failed' : 'completed';
          if (status === 'completed' ? turn?.status !== 'completed' : turn?.status === 'running') {
            continue;
          }
          if (!roles.has(sessionId)) {
            roles.set(
              sessionId,
              await this.fetchTerminalRole(p.subject, sessionId, sessionGroupingPluginId),
            );
            if (!this.isGenerationActive(expectedGeneration)) return;
          }
          const role = roles.get(sessionId);
          if (!role) continue;
          const finalText = extractTurnFinalText(detail.messages, turnId);
          if (status === 'completed' && !finalText) continue;
          candidates.push({
            channels: p.activeChannels,
            notification: {
              principalId: p.principalId,
              subject: p.subject,
              category: 'turn_terminal',
              dedupeKey: `turn_terminal:${sessionId}:${turnId}`,
              sessionId,
              title: detail.session.title || sessionId,
              summary: status === 'failed' ? '任务执行失败' : '会话已回复',
              ...(detail.session.device?.name && { deviceName: detail.session.device.name }),
              turnTerminal: { sessionId, turnId, status, role, finalText },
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
      const suppressed = this.presence.isActive(c.notification.principalId);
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
        let result: ChannelDeliveryResult;
        try {
          result = await channel.send(entry.notification);
        } catch (err) {
          result = { delivered: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (result.skipped) continue;
        if (this.closed) return;
        // A transport error may echo the serialized card, including private answer text.
        const { principalId, category, dedupeKey, sessionId } = entry.notification;
        this.store.recordDelivery({
          principalId,
          channel: channel.id,
          category,
          dedupeKey,
          sessionId,
          status: result.delivered ? 'sent' : 'failed',
          ...(result.externalMessageId && { externalMessageId: result.externalMessageId }),
          ...(result.error && {
            error: category === 'turn_terminal' ? '终态通知发送失败。' : result.error,
          }),
        });
      }
    }
  }
}
