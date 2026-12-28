import {
  PierError,
  type DeviceConnectionState,
  type DeviceMaintenance,
  type HubUplinkSummary,
  type LocalQuotaService,
  type PairHubUplinkInput,
  type UpdateHubUplinkInput,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { AutoUpdateScheduler } from './auto-update-scheduler.ts';
import { DeviceNode } from './device-node.ts';
import type { DeviceLinkBinding } from './device-node-wire-filter.ts';
import { handshakeHubUplink } from './device-pairing.ts';
import type { ModelCatalogCache } from './model-catalog-cache.ts';
import type { NodePluginRuntime } from './node-plugin-runtime.ts';
import type { ProviderStore } from './provider-store.ts';
import type { SessionDirectory } from './session-directory.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { DevicesStorage, JournalStorage, StoredHubUplink } from './storage/types.ts';
import { toHubUplinkSummary } from './storage/uplink-types.ts';
import { normalizeUplinkPolicy, UplinkPolicyGuard } from './uplink-policy.ts';
import type { WorkspaceRestartManager } from './workspace-restart.ts';

export interface UplinkManagerDeps {
  store: DevicesStorage;
  service: PierService;
  journal: JournalStorage;
  events: EventStorage;
  directory: SessionDirectory;
  providers?: ProviderStore;
  quota?: LocalQuotaService;
  localNodeRuntime?: NodePluginRuntime;
  autoUpdateScheduler?: AutoUpdateScheduler;
  workspaceRestart?: WorkspaceRestartManager;
  log?: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}

interface ActiveUplinkEntry {
  uplink: StoredHubUplink;
  node: DeviceNode;
  transportSignature: string;
  policySignature: string;
}

/**
 * Manages 0..N concurrent outbound Hub uplinks alongside a local Hub instance.
 * Every uplink reuses the daemon's single `PierService`, `EventStorage`, `SessionDirectory`,
 * `JournalStorage`, `LocalQuotaService`, and `NodePluginRuntime` with zero extra processes
 * or duplicate disk scans, enforcing an independent fail-closed `UplinkPolicyGuard` per channel.
 */
export class UplinkManager {
  private readonly deps: UplinkManagerDeps;
  private readonly active = new Map<string, ActiveUplinkEntry>();
  private modelCatalog?: ModelCatalogCache;
  private autoUpdateScheduler?: AutoUpdateScheduler;
  private workspaceRestart?: WorkspaceRestartManager;
  private started = false;
  private closed = false;

  constructor(deps: UplinkManagerDeps) {
    this.deps = deps;
    this.autoUpdateScheduler = deps.autoUpdateScheduler;
    this.workspaceRestart = deps.workspaceRestart;
  }

  bindModelCatalog(cache: ModelCatalogCache): void {
    this.modelCatalog = cache;
    for (const entry of this.active.values()) {
      try {
        entry.node.bindModelCatalog(cache);
      } catch {
        /* Already bound before start; new/rebuilt uplinks pick up `this.modelCatalog`. */
      }
    }
  }

  bindAutoUpdate(scheduler: AutoUpdateScheduler, workspaceRestart?: WorkspaceRestartManager): void {
    this.autoUpdateScheduler = scheduler;
    if (workspaceRestart) this.workspaceRestart = workspaceRestart;
    for (const entry of this.active.values()) {
      try {
        entry.node.bindAutoUpdate(scheduler, workspaceRestart);
      } catch {
        /* Already bound before start; new/rebuilt uplinks pick up updated deps. */
      }
    }
  }

  private createBinding(uplinkId: string, initial: StoredHubUplink): DeviceLinkBinding {
    const guard = new UplinkPolicyGuard(initial.policy);
    return {
      deviceId: initial.deviceId,
      policyGuard: guard,
      getTarget: async () => {
        const fresh = await this.deps.store.getUplink(uplinkId);
        if (!fresh || !fresh.enabled) return undefined;
        return {
          hubId: fresh.hubId,
          origin: fresh.origin,
          token: fresh.token,
          deviceId: fresh.deviceId,
          ...(fresh.pin && { pin: fresh.pin }),
        };
      },
      eventCursor: (_hubId, epoch, initialCursor) =>
        this.deps.store.uplinkEventCursor(uplinkId, epoch, initialCursor),
      saveEventCursor: (_hubId, epoch, cursor) =>
        this.deps.store.saveUplinkEventCursor(uplinkId, epoch, cursor),
    };
  }

  private buildNode(uplink: StoredHubUplink): DeviceNode {
    const binding = this.createBinding(uplink.id, uplink);
    const node = new DeviceNode(
      this.deps.store,
      this.deps.service,
      this.deps.journal,
      this.deps.providers,
      {
        quota: this.deps.quota,
        autoUpdateScheduler: this.autoUpdateScheduler,
        workspaceRestart: this.workspaceRestart,
        binding,
        log: this.deps.log,
      },
    );
    node.bindEvents(this.deps.events, this.deps.directory);
    if (this.deps.localNodeRuntime) {
      node.bindNodePlugins(this.deps.localNodeRuntime);
    }
    if (this.modelCatalog) {
      node.bindModelCatalog(this.modelCatalog);
    }
    return node;
  }

  private async stopActive(id: string): Promise<void> {
    const existing = this.active.get(id);
    if (!existing) return;
    this.active.delete(id);
    await existing.node.close();
  }

  private async reconcileUplink(uplink: StoredHubUplink, forceRebuild = false): Promise<void> {
    if (this.closed) return;
    if (!uplink.enabled) {
      await this.stopActive(uplink.id);
      return;
    }
    const nextGuard = new UplinkPolicyGuard(uplink.policy);
    const transportSignature = JSON.stringify({
      hubId: uplink.hubId,
      origin: uplink.origin,
      deviceId: uplink.deviceId,
      token: uplink.token,
      pin: uplink.pin ?? null,
      allowPlugins: nextGuard.allowsPlugins(),
      allowAutoUpdate: nextGuard.allowsAutoUpdate(),
    });
    const policySignature = JSON.stringify(uplink.policy);
    const existing = this.active.get(uplink.id);
    if (existing && !forceRebuild && existing.transportSignature === transportSignature) {
      existing.uplink = uplink;
      if (existing.policySignature !== policySignature) {
        existing.policySignature = policySignature;
        existing.node.updatePolicyGuard(nextGuard);
        try {
          await existing.node.pushCatalogSnapshot();
        } catch {
          /* Best-effort immediate catalog push; handshake/next pump reconciles if disconnected. */
        }
      }
      return;
    }
    if (existing) {
      await this.stopActive(uplink.id);
    }
    const node = this.buildNode(uplink);
    this.active.set(uplink.id, { uplink, node, transportSignature, policySignature });
    await node.start();
  }

  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    const uplinks = await this.deps.store.listUplinks();
    for (const uplink of uplinks) {
      if (!uplink.enabled) continue;
      await this.reconcileUplink(uplink);
    }
  }

  connectionState(id: string): DeviceConnectionState {
    return this.active.get(id)?.node.status() ?? 'disconnected';
  }

  lastConnectionError(id: string) {
    return this.active.get(id)?.node.lastConnectionError();
  }

  async listSummaries(): Promise<HubUplinkSummary[]> {
    const stored = await this.deps.store.listUplinks();
    return stored.map((uplink) =>
      toHubUplinkSummary(
        uplink,
        this.connectionState(uplink.id),
        this.lastConnectionError(uplink.id),
      ),
    );
  }

  async pair(input: PairHubUplinkInput): Promise<HubUplinkSummary> {
    if (this.closed) {
      throw new PierError('server_shutting_down', '服务正在关闭，无法添加上行通道。', 503);
    }
    // Validate any explicitly provided policy fields up front before handshaking the remote Hub,
    // while leaving omitted policy fields undefined so re-pairing preserves existing uplink policies.
    if (input.policy !== undefined) {
      normalizeUplinkPolicy(input.policy);
    }
    const handshake = await handshakeHubUplink(this.deps.store, input);
    const stored = await this.deps.store.upsertUplink({
      hubId: handshake.hubId,
      origin: handshake.origin,
      deviceId: handshake.deviceId,
      token: handshake.token,
      ...(handshake.pin && { pin: handshake.pin }),
      ...(handshake.name && { name: handshake.name }),
      ...(handshake.consoleUrl && { consoleUrl: handshake.consoleUrl }),
      enabled: true,
      ...(input.policy !== undefined && { policy: input.policy }),
    });
    await this.reconcileUplink(stored, true);
    return toHubUplinkSummary(
      stored,
      this.connectionState(stored.id),
      this.lastConnectionError(stored.id),
    );
  }

  async update(id: string, patch: UpdateHubUplinkInput): Promise<HubUplinkSummary> {
    if (this.closed) {
      throw new PierError('server_shutting_down', '服务正在关闭，无法更新上行通道。', 503);
    }
    const existing = await this.deps.store.getUplink(id);
    if (!existing) {
      throw new PierError('uplink_not_found', '上行通道不存在。', 404);
    }
    const nextPolicy = patch.policy
      ? normalizeUplinkPolicy(patch.policy, existing.policy)
      : undefined;
    const updated = await this.deps.store.updateUplink(id, {
      ...(patch.enabled !== undefined && { enabled: patch.enabled }),
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.consoleUrl !== undefined && { consoleUrl: patch.consoleUrl }),
      ...(nextPolicy && { policy: nextPolicy }),
    });
    await this.reconcileUplink(updated);
    return toHubUplinkSummary(
      updated,
      this.connectionState(updated.id),
      this.lastConnectionError(updated.id),
    );
  }

  async remove(id: string): Promise<void> {
    await this.stopActive(id);
    const deleted = await this.deps.store.deleteUplink(id);
    if (!deleted) {
      throw new PierError('uplink_not_found', '上行通道不存在。', 404);
    }
  }

  async announceMaintenance(notice?: DeviceMaintenance): Promise<void> {
    await Promise.allSettled(
      [...this.active.values()].map((entry) => entry.node.announceMaintenance(notice)),
    );
  }

  async syncSession(
    session: import('@ai-pier/core').Session,
  ): Promise<{ synced: boolean; syncMode: import('@ai-pier/core').SessionResolveSyncMode }> {
    const entries = [...this.active.values()];
    if (entries.length === 0) return { synced: false, syncMode: 'offline' };
    const settled = await Promise.allSettled(
      entries.map((entry) => entry.node.syncSession(session)),
    );
    let synced = false;
    let syncMode: import('@ai-pier/core').SessionResolveSyncMode = 'offline';
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled' && outcome.value.synced) {
        synced = true;
        if (outcome.value.syncMode === 'incremental') {
          syncMode = 'incremental';
        } else if (syncMode === 'offline') {
          syncMode = outcome.value.syncMode;
        }
      }
    }
    return { synced, syncMode };
  }

  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.active.values()];
    this.active.clear();
    await Promise.allSettled(entries.map((entry) => entry.node.close()));
  }
}
