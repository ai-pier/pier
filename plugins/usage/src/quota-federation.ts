import { PierError, type QuotaTarget, type QuotaView } from '@ai-pier/core';
import type {
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PluginResourceAction,
} from '@ai-pier/core/plugin';
import {
  quotaLimits,
  quotaNodeResponseSchema,
  quotaOwnerKey,
  quotaPayloadSize,
  quotaTargetKey,
  type QuotaDeviceView,
  type QuotaNodeResponse,
  type QuotaOverviewResponse,
  type QuotaRefreshParams,
} from './quota-model.ts';
import {
  mergeRefreshFailureView,
  parseIsoMs,
  quotaSlotKey,
  quotaSnapshotObservedMs,
} from './quota-merge.ts';
import type { QuotaMirrorStore } from './quota-store.ts';

const TTL_MS = 60_000;
export const LIST_TIMEOUT_MS = 8_000;
export const REFRESH_TIMEOUT_MS = 18_000;

function deviceSupportsQuotaTimeout(device: PierPluginDeviceInfo): boolean {
  return device.capabilities?.quotaRequestTimeout === true;
}
function isInitialScope(view: QuotaView): boolean {
  return (
    view.current.kind === 'unavailable' &&
    view.current.reason === 'scope-unverified' &&
    !view.lastSnapshot &&
    view.capabilities?.active === 'supported'
  );
}
export function deviceHasQuotaMethod(device: PierPluginDeviceInfo, method: string): boolean {
  return (
    device.capabilities.pluginCall === true &&
    device.plugins.some((plugin) => plugin.id === 'usage' && plugin.methods?.includes(method))
  );
}
function failureCode(error: unknown): 'timeout' | 'protocol-error' | 'upstream-error' {
  if (error instanceof PierError) {
    if (/timeout|aborted/.test(error.code)) return 'timeout';
    if (error.code === 'quota_protocol_error') return 'protocol-error';
  }
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
    return 'timeout';
  return 'upstream-error';
}
export function staleQuotaView(
  view: QuotaView,
  connectivity: 'online' | 'offline',
  code?: 'timeout' | 'protocol-error' | 'upstream-error',
): QuotaView {
  const lastSnapshot =
    view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
  return {
    ...view,
    ...(code && { current: { kind: 'failed', code } }),
    ...(lastSnapshot && { lastSnapshot }),
    freshness: 'stale',
    connectivity,
  };
}

/** Request-triggered, authorized mirrors. No vendor query owner lives on the Hub. */
export class QuotaFederation {
  private readonly inFlight = new Map<string, Promise<QuotaDeviceView>>();
  private readonly host: PierPluginServerHost;
  private readonly store: QuotaMirrorStore;
  private readonly now: () => number;
  private lastRequestOrderMs = 0;
  constructor(host: PierPluginServerHost, store: QuotaMirrorStore, now: () => number = Date.now) {
    this.host = host;
    this.store = store;
    this.now = now;
  }
  /** Monotonic causal timestamp so same-millisecond list/read/refresh RPCs preserve strict order. */
  private nextRequestOrderMs(): number {
    const raw = this.now();
    const next = Math.max(raw, this.lastRequestOrderMs + 1);
    this.lastRequestOrderMs = next;
    return next;
  }
  private async allowed(
    request: unknown,
    device: PierPluginDeviceInfo,
    action: PluginResourceAction,
    target?: QuotaTarget,
  ): Promise<boolean> {
    return this.host.authorizeResource(request, action, {
      type: 'provider-quota',
      id: target ? quotaTargetKey(target) : 'device:' + device.id,
      scopeKey: target ? target.sourceBindingId : device.id,
      ...(device.ownerId && { ownerId: device.ownerId }),
    });
  }
  private principalId(request: unknown): string {
    const subject = this.host.captureSubject(request);
    if (!subject || !this.host.getRequestPrincipal(request))
      throw new PierError('quota_hidden', 'Account quota requires an authenticated subject', 403);
    return subject.role + ':' + subject.id;
  }
  private async visible(
    request: unknown,
    device: PierPluginDeviceInfo,
    views: readonly QuotaView[],
  ): Promise<QuotaView[]> {
    const result: QuotaView[] = [];
    for (const view of views) {
      if (view.target.deviceId !== device.id)
        throw new PierError('quota_protocol_error', 'Quota mirror identity mismatch', 502);
      // Never bypass target-level read authorization via `isInitialScope` / source-level grants,
      // which could leak another account's `quotaScopeId` and `accountGeneration` in `list()`.
      if (await this.allowed(request, device, 'read', view.target)) {
        result.push(view);
      }
    }
    return result;
  }
  private parseEnvelope(
    raw: unknown,
    device: PierPluginDeviceInfo,
    target?: Pick<QuotaTarget, 'sourceBindingId' | 'owner'>,
  ): QuotaNodeResponse {
    if (quotaPayloadSize(raw) > quotaLimits.payloadBytes)
      throw new PierError('quota_protocol_error', 'Quota payload exceeds the limit', 502);
    const parsed = quotaNodeResponseSchema.safeParse(raw);
    if (!parsed.success || parsed.data.deviceId !== device.id)
      throw new PierError('quota_protocol_error', 'Quota envelope identity mismatch', 502);
    for (const view of parsed.data.views) {
      if (
        view.target.deviceId !== device.id ||
        !parsed.data.sources.includes(view.target.sourceBindingId) ||
        (target &&
          (view.target.sourceBindingId !== target.sourceBindingId ||
            quotaOwnerKey(view.target.owner) !== quotaOwnerKey(target.owner))) ||
        (view.current.kind === 'available' &&
          quotaTargetKey(view.current.snapshot.target) !== quotaTargetKey(view.target)) ||
        (view.lastSnapshot &&
          quotaTargetKey(view.lastSnapshot.target) !== quotaTargetKey(view.target))
      )
        throw new PierError('quota_protocol_error', 'Quota target identity mismatch', 502);
    }
    return parsed.data;
  }
  private async rpc(
    request: unknown,
    device: PierPluginDeviceInfo,
    method: string,
    params: unknown,
    target?: Pick<QuotaTarget, 'sourceBindingId' | 'owner'>,
    timeoutMs: number = LIST_TIMEOUT_MS,
  ): Promise<QuotaNodeResponse> {
    const raw = await this.host.callDevicePlugin(device.id, 'usage', method, params, {
      request,
      timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return this.parseEnvelope(raw, device, target);
  }
  async list(request: unknown, deviceId?: string): Promise<QuotaOverviewResponse> {
    const principal = this.principalId(request);
    const allDevices = await this.host.listDevices({ request });
    if (this.host.getRequestPrincipal(request)?.role === 'admin')
      await this.store.pruneDevices(allDevices.map((device) => device.id));
    const devices = allDevices.filter((device) => !deviceId || device.id === deviceId);
    const results: QuotaDeviceView[] = [];
    // Bounded two-device fanout; each outcome is isolated.
    for (let start = 0; start < devices.length; start += 2) {
      results.push(
        ...(await Promise.all(
          devices.slice(start, start + 2).map(async (device) => {
            if (!(await this.allowed(request, device, 'read')))
              return this.deviceView(device, [], 'hidden');
            const key = principal + ':' + device.id;
            let work = this.inFlight.get(key);
            if (!work) {
              work = this.syncDevice(request, device);
              this.inFlight.set(key, work);
            }
            try {
              const result = await work;
              // Never treat an in-flight/mirror cache as an authorization decision.
              const views = await this.visible(request, device, result.views);
              const refreshableTargets: string[] = [];
              if (device.online && deviceHasQuotaMethod(device, 'usage.quota.refresh')) {
                for (const view of views)
                  if (
                    (!view.capabilities || view.capabilities.active === 'supported') &&
                    (isInitialScope(view)
                      ? await this.canEstablishScope(request, device, view.target.sourceBindingId)
                      : await this.allowed(request, device, 'write', view.target))
                  )
                    refreshableTargets.push(quotaTargetKey(view.target));
              }
              return {
                ...result,
                views,
                refreshableTargets,
              };
            } finally {
              if (this.inFlight.get(key) === work) this.inFlight.delete(key);
            }
          }),
        )),
      );
    }
    return { version: 1, devices: results };
  }
  private deviceView(
    device: PierPluginDeviceInfo,
    views: QuotaView[],
    status: QuotaDeviceView['status'],
    code?: QuotaDeviceView['code'],
  ): QuotaDeviceView {
    return {
      deviceId: device.id,
      deviceName: device.name,
      online: device.online,
      status,
      views,
      ...(device.lastSeen && { lastSeen: device.lastSeen }),
      ...(code && { code }),
    };
  }
  private async syncDevice(
    request: unknown,
    device: PierPluginDeviceInfo,
  ): Promise<QuotaDeviceView> {
    const cached = await this.store.readDevice(device.id);
    if (!device.online)
      return this.deviceView(
        device,
        cached.map((view) => staleQuotaView(view, 'offline')),
        'offline',
      );
    if (!deviceHasQuotaMethod(device, 'usage.quota.list'))
      return this.deviceView(device, [], 'unsupported');
    const fresh =
      cached.length > 0 &&
      cached.every((view) => view.fetchedAt && this.now() - Date.parse(view.fetchedAt) < TTL_MS);
    if (fresh)
      return this.deviceView(
        device,
        cached.map((view) => {
          const snapshot =
            view.current.kind === 'available' ? view.current.snapshot : view.lastSnapshot;
          const freshObservation =
            snapshot &&
            this.now() - Date.parse(snapshot.observedAt) < TTL_MS &&
            snapshot.windows.every((window) => this.now() - Date.parse(window.observedAt) < TTL_MS);
          return view.current.kind === 'available' && freshObservation
            ? view
            : staleQuotaView(view, 'online');
        }),
        'ready',
      );
    try {
      const requestStartedAtMs = this.nextRequestOrderMs();
      const result = await this.rpc(
        request,
        device,
        'usage.quota.list',
        deviceSupportsQuotaTimeout(device)
          ? { version: 1, timeoutMs: LIST_TIMEOUT_MS }
          : { version: 1 },
        undefined,
        LIST_TIMEOUT_MS,
      );
      const fetchedAt = new Date(requestStartedAtMs).toISOString();
      const views = result.views.map((view) => ({ ...view, fetchedAt }));
      await this.store.replaceDevice(device.id, views, { requestStartedAtMs });
      const committed = await this.store.readDevice(device.id);
      return this.deviceView(
        device,
        committed.length > 0 || views.length === 0 ? committed : views,
        'ready',
      );
    } catch (error) {
      const code = failureCode(error);
      this.host.log('warn', 'pier.quota.device_sync_failed', { deviceId: device.id, code });
      return this.deviceView(
        device,
        cached.map((view) => staleQuotaView(view, 'online', code)),
        'failed',
        code,
      );
    }
  }
  private async device(request: unknown, deviceId: string): Promise<PierPluginDeviceInfo> {
    this.principalId(request);
    const device = (await this.host.listDevices({ request })).find((item) => item.id === deviceId);
    if (!device || !(await this.allowed(request, device, 'read')))
      throw new PierError('quota_hidden', 'Account quota is hidden', 403);
    return device;
  }
  async read(request: unknown, params: QuotaRefreshParams): Promise<QuotaView> {
    return this.readInternal(request, params, false);
  }
  private async readInternal(
    request: unknown,
    params: QuotaRefreshParams,
    allowEstablishBaseline: boolean,
  ): Promise<QuotaView> {
    const device = await this.device(request, params.deviceId);
    const cached = await this.store.readDevice(device.id);
    let view = cached.find(
      (item) =>
        item.target.sourceBindingId === params.sourceBindingId &&
        quotaOwnerKey(item.target.owner) === quotaOwnerKey(params.owner),
    );
    const canReadView = async (candidate: QuotaView): Promise<boolean> => {
      if (await this.allowed(request, device, 'read', candidate.target)) return true;
      return (
        allowEstablishBaseline &&
        isInitialScope(candidate) &&
        (await this.canEstablishScope(request, device, candidate.target.sourceBindingId))
      );
    };
    if (view && !(await canReadView(view)))
      throw new PierError('quota_hidden', 'Account quota is hidden', 403);
    let onlineReadSucceeded = false;
    if (!device.online) {
      if (!view) throw new PierError('source_unavailable', 'Quota device is offline', 503);
      view = staleQuotaView(view, 'offline');
    } else if (deviceHasQuotaMethod(device, 'usage.quota.read')) {
      try {
        const readOrderMs = this.nextRequestOrderMs();
        const {
          deviceId: _,
          timeoutMs: _ignoredTimeoutMs,
          ...rpcParams
        } = params as QuotaRefreshParams & { timeoutMs?: unknown };
        const { views } = await this.rpc(
          request,
          device,
          'usage.quota.read',
          deviceSupportsQuotaTimeout(device)
            ? { ...rpcParams, timeoutMs: LIST_TIMEOUT_MS }
            : rpcParams,
          params,
          LIST_TIMEOUT_MS,
        );
        if (views.length !== 1)
          throw new PierError('quota_protocol_error', 'Expected exactly one quota scope', 502);
        view = { ...views[0]!, fetchedAt: new Date(readOrderMs).toISOString() };
        await this.store.write(view);
        onlineReadSucceeded = true;
      } catch (error) {
        const code = failureCode(error);
        this.host.log('warn', 'pier.quota.device_read_failed', {
          deviceId: device.id,
          sourceBindingId: params.sourceBindingId,
          code,
        });
        if (!view) throw new PierError('source_unavailable', 'Quota source unavailable', 503);
        view = staleQuotaView(view, 'online', code);
      }
    }
    if (!view) throw new PierError('quota_unsupported', 'Node quota is unsupported', 409);
    if (!(await canReadView(view)))
      throw new PierError('quota_hidden', 'Account quota is hidden', 403);
    if (onlineReadSucceeded) {
      await this.syncSharedMirrorSiblings(request, device, view, 'read');
    }
    return view;
  }
  async canRefresh(request: unknown, target: QuotaTarget): Promise<boolean> {
    const device = await this.device(request, target.deviceId);
    const view = (await this.store.readDevice(target.deviceId)).find(
      (item) => quotaTargetKey(item.target) === quotaTargetKey(target),
    );
    return (
      device.online &&
      deviceHasQuotaMethod(device, 'usage.quota.refresh') &&
      (!view?.capabilities || view.capabilities.active === 'supported') &&
      (view && isInitialScope(view)
        ? await this.canEstablishScope(request, device, target.sourceBindingId)
        : (await this.allowed(request, device, 'read', target)) &&
          (await this.allowed(request, device, 'write', target)))
    );
  }
  /** No account identifier is needed to classify a target-free session's privacy boundary. */
  async canReadSource(
    request: unknown,
    deviceId: string,
    sourceBindingId: string,
  ): Promise<boolean> {
    this.principalId(request);
    const device = (await this.host.listDevices({ request })).find((item) => item.id === deviceId);
    if (!device || !(await this.allowed(request, device, 'read'))) return false;
    return this.host.authorizeResource(request, 'read', {
      type: 'provider-quota',
      id: 'source:' + device.id + ':' + sourceBindingId,
      scopeKey: sourceBindingId,
      ...(device.ownerId && { ownerId: device.ownerId }),
    });
  }
  private async canEstablishScope(
    request: unknown,
    device: PierPluginDeviceInfo,
    sourceBindingId: string,
  ): Promise<boolean> {
    return (
      (await this.canReadSource(request, device.id, sourceBindingId)) &&
      (await this.allowed(request, device, 'write')) &&
      (await this.host.authorizeResource(request, 'write', {
        type: 'provider-quota',
        id: 'source:' + device.id + ':' + sourceBindingId,
        scopeKey: sourceBindingId,
        ...(device.ownerId && { ownerId: device.ownerId }),
      }))
    );
  }
  async refresh(request: unknown, params: QuotaRefreshParams): Promise<QuotaView> {
    const baseline = await this.readInternal(request, params, true);
    if (!(await this.canRefresh(request, baseline.target)))
      throw new PierError('forbidden', 'Quota refresh requires independent permission', 403);
    const device = await this.device(request, params.deviceId);
    try {
      const {
        deviceId: _,
        timeoutMs: _ignoredTimeoutMs,
        ...rpcParams
      } = params as QuotaRefreshParams & { timeoutMs?: unknown };
      const fence = isInitialScope(baseline)
        ? { establishScope: true as const }
        : {
            expectedScope: {
              quotaScopeId: baseline.target.quotaScopeId,
              accountGeneration: baseline.target.accountGeneration,
            },
          };
      const refreshOrderMs = this.nextRequestOrderMs();
      const { views } = await this.rpc(
        request,
        device,
        'usage.quota.refresh',
        {
          ...rpcParams,
          ...(deviceSupportsQuotaTimeout(device) && { timeoutMs: REFRESH_TIMEOUT_MS }),
          ...fence,
        },
        params,
        REFRESH_TIMEOUT_MS,
      );
      if (views.length !== 1)
        throw new PierError('quota_protocol_error', 'Expected exactly one quota scope', 502);
      const view = { ...views[0]!, fetchedAt: new Date(refreshOrderMs).toISOString() };
      if (!(await this.allowed(request, device, 'read', view.target)))
        throw new PierError('quota_hidden', 'Account quota is hidden', 403);
      if (!(await this.allowed(request, device, 'write', view.target)))
        throw new PierError('forbidden', 'Quota refresh permission changed for this account', 403);
      await this.store.write(view);
      await this.syncSharedMirrorSiblings(request, device, view, 'write');
      return view;
    } catch (error) {
      if (
        error instanceof PierError &&
        (error.code === 'quota_hidden' || error.code === 'forbidden')
      )
        throw error;
      const code = failureCode(error);
      this.host.log('warn', 'pier.quota.device_refresh_failed', {
        deviceId: device.id,
        sourceBindingId: params.sourceBindingId,
        code,
      });
      const baselineObservedAtMs = quotaSnapshotObservedMs(baseline);
      const baselineFetchedAtMs = parseIsoMs(baseline.fetchedAt);
      let candidateView: QuotaView;
      if (this.store.writeRefreshFailure) {
        candidateView = await this.store.writeRefreshFailure(
          baseline,
          code,
          baselineObservedAtMs,
          baselineFetchedAtMs,
        );
      } else {
        const existing = (await this.store.readDevice(device.id)).find(
          (item) => quotaSlotKey(item.target) === quotaSlotKey(baseline.target),
        );
        const merged = mergeRefreshFailureView(
          existing,
          baseline,
          code,
          baselineObservedAtMs,
          baselineFetchedAtMs,
        );
        if (merged.changed) {
          await this.store.write(merged.view);
        }
        candidateView = merged.view;
      }
      // B1: When the mirror has switched to a different target/account, strictly require
      // target-level read authorization for the switched target — never bypass via source-level
      // `isInitialScope` / `canReadSource`, which could leak account B's scopeId & generation.
      if (quotaTargetKey(candidateView.target) !== quotaTargetKey(baseline.target)) {
        const canReadSwitched = await this.allowed(request, device, 'read', candidateView.target);
        if (!canReadSwitched) {
          return staleQuotaView(baseline, 'online', code);
        }
      }
      return candidateView;
    }
  }
  private async syncSharedMirrorSiblings(
    request: unknown,
    device: PierPluginDeviceInfo,
    updated: QuotaView,
    mode: 'read' | 'write',
  ): Promise<void> {
    if (updated.target.owner.kind !== 'runtime') return;
    if (updated.current.kind === 'unavailable' && updated.current.reason === 'scope-unverified') {
      return;
    }
    const updatedKey = quotaTargetKey(updated.target);
    const updatedObsMs = Date.parse(
      (updated.current.kind === 'available'
        ? updated.current.snapshot.observedAt
        : updated.lastSnapshot?.observedAt) ??
        updated.fetchedAt ??
        '',
    );
    const cached = await this.store.readDevice(device.id);
    for (const sibling of cached) {
      if (
        sibling.target.owner.kind !== 'runtime' ||
        quotaTargetKey(sibling.target) === updatedKey ||
        sibling.target.quotaScopeId !== updated.target.quotaScopeId ||
        sibling.target.accountGeneration !== updated.target.accountGeneration
      ) {
        continue;
      }
      // Never project verified pool data onto a sibling whose own scope is currently unverified.
      if (sibling.current.kind === 'unavailable' && sibling.current.reason === 'scope-unverified') {
        continue;
      }
      // Enforce target-level authorization before mutating any sibling mirror record.
      if (!(await this.allowed(request, device, 'read', sibling.target))) continue;
      if (mode === 'write' && !(await this.allowed(request, device, 'write', sibling.target))) {
        continue;
      }
      // Re-verify the current mirror record AFTER async authorization so a concurrent
      // account switch or unverified transition is never overwritten with a stale scope.
      const expectedSiblingKey = quotaTargetKey(sibling.target);
      const currentSibling = (await this.store.readDevice(device.id)).find(
        (item) =>
          item.target.sourceBindingId === sibling.target.sourceBindingId &&
          quotaOwnerKey(item.target.owner) === quotaOwnerKey(sibling.target.owner),
      );
      if (
        !currentSibling ||
        quotaTargetKey(currentSibling.target) !== expectedSiblingKey ||
        (currentSibling.current.kind === 'unavailable' &&
          currentSibling.current.reason === 'scope-unverified')
      ) {
        continue;
      }
      // Never downgrade a healthy available sibling with another binding's failure/unavailability.
      if (updated.current.kind !== 'available' && currentSibling.current.kind === 'available') {
        continue;
      }
      if (mode === 'read') {
        const siblingObsMs = Date.parse(
          currentSibling.current.kind === 'available'
            ? (currentSibling.current.snapshot.observedAt ?? currentSibling.fetchedAt ?? '')
            : (currentSibling.lastSnapshot?.observedAt ?? ''),
        );
        if (
          Number.isFinite(siblingObsMs) &&
          (!Number.isFinite(updatedObsMs) || updatedObsMs < siblingObsMs)
        ) {
          continue;
        }
      }
      const priorLabel =
        currentSibling.current.kind === 'available'
          ? currentSibling.current.snapshot.label
          : currentSibling.lastSnapshot?.label;
      const projectedCurrent =
        updated.current.kind === 'available'
          ? {
              kind: 'available' as const,
              snapshot: {
                ...updated.current.snapshot,
                target: currentSibling.target,
                ...(priorLabel ? { label: priorLabel } : {}),
              },
            }
          : updated.current;
      const projectedLastSnapshot =
        projectedCurrent.kind === 'available'
          ? projectedCurrent.snapshot
          : updated.lastSnapshot
            ? {
                ...updated.lastSnapshot,
                target: currentSibling.target,
                ...(priorLabel ? { label: priorLabel } : {}),
              }
            : currentSibling.lastSnapshot;
      const projected: QuotaView = {
        target: currentSibling.target,
        ...(currentSibling.capabilities && { capabilities: currentSibling.capabilities }),
        current: projectedCurrent,
        ...(projectedLastSnapshot && { lastSnapshot: projectedLastSnapshot }),
        freshness: updated.freshness,
        connectivity: updated.connectivity,
        ...(updated.fetchedAt && { fetchedAt: updated.fetchedAt }),
        ...(updated.nextRefreshAt && { nextRefreshAt: updated.nextRefreshAt }),
      };
      if (this.store.writeIfTargetUnchanged) {
        await this.store.writeIfTargetUnchanged(projected, expectedSiblingKey);
      } else {
        await this.store.write(projected);
      }
    }
  }
}
