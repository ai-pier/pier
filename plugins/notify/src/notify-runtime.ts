import type { Approval, AttentionSnapshot, Detail } from '@ai-pier/core';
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

interface EligiblePrincipal {
  principalId: string;
  subject: PluginSubject;
  preferences: NotifyPreferences;
  activeChannels: NotifyChannel[];
}
export abstract class NotifyRuntime {
  protected readonly host: PierPluginServerHost;
  protected readonly store: NotifyStore;
  protected readonly presence: PresenceTracker;
  private readonly channels: readonly NotifyChannel[];
  private readonly now: () => number;
  private workspaceInfo: PluginWorkspaceInfo;
  private hubActive = false;
  protected hubActivatedAtMs = 0;
  protected generation = 0;
  private stopWatch?: () => void;
  private stopWorkspaceListener?: () => void;
  private startupReconcileTimer?: ReturnType<typeof setTimeout>;
  private readonly inFlight = new Set<Promise<void>>();
  private lifecycleChain: Promise<void> = Promise.resolve();
  protected closed = false;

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

  abstract handleBatch(batch: PluginEventBatch, expectedGeneration?: number): Promise<void>;
  abstract reconcilePendingBlocking(
    cursor?: { epoch: string; cursor: number },
    expectedGeneration?: number,
  ): Promise<void>;

  getWorkspaceRole(): 'hub' | 'node' {
    return this.workspaceInfo.role;
  }

  isHubActive(): boolean {
    return this.hubActive;
  }

  protected isGenerationActive(gen: number): boolean {
    return !this.closed && this.hubActive && this.generation === gen;
  }

  protected trackInFlight(task: Promise<void>): Promise<void> {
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

  protected eligiblePrincipals(): EligiblePrincipal[] {
    const out: EligiblePrincipal[] = [];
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

  protected async fetchSessionDetail(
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

  protected async fetchTerminalRole(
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

  protected async fetchApprovals(subject: PluginSubject, sessionId: string): Promise<Approval[]> {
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

  protected async fetchAttention(subject: PluginSubject): Promise<AttentionSnapshot | undefined> {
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

  protected async commitAndDispatch(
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
