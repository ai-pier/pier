import type { QuotaOverviewItem, QuotaView } from '@ai-pier/core';

const STATUS_PRIORITY: Record<Exclude<QuotaOverviewItem['status'], 'hidden'>, number> = {
  unsupported: 1,
  failed: 2,
  offline: 3,
  ready: 4,
};

/**
 * Stable deduplication key for a `QuotaView` within a device overview:
 * `(sourceBindingId, owner)` with a safe fallback when fields are missing.
 */
export function quotaViewDedupeKey(view: QuotaView): string {
  const target = view.target;
  const sourceBindingId =
    typeof target?.sourceBindingId === 'string' ? target.sourceBindingId.trim() : '';
  const owner = target?.owner;
  let ownerKey: string;
  if (owner?.kind === 'runtime') {
    ownerKey = `runtime:${owner.agent}`;
  } else if (owner?.kind === 'provider') {
    ownerKey = `provider:${owner.providerId}`;
  } else {
    ownerKey = `unknown:${target?.quotaScopeId ?? ''}:${target?.accountGeneration ?? ''}`;
  }
  return `${sourceBindingId}\0${ownerKey}`;
}

interface DeviceQuotaBucket {
  deviceId: string;
  status: QuotaOverviewItem['status'];
  views: QuotaView[];
  seenKeys: Set<string>;
}

/**
 * Accumulates and merges `QuotaOverviewItem` entries across multiple quota sources
 * (multiple plugin `quotaOverviewProviders` + local `DeviceQuotaService`) for the
 * same `deviceId`:
 * - `hidden` / `quota_hidden` dominates and clears all views for that device.
 * - Non-hidden sources merge `views[]` with stable `(sourceBindingId, owner)` dedupe.
 * - Status resolves by priority `ready > offline > failed > unsupported`.
 */
export class QuotaOverviewAccumulator {
  private readonly buckets = new Map<string, DeviceQuotaBucket>();
  private readonly hiddenDevices = new Set<string>();
  private allHidden = false;

  markAllHidden(): void {
    this.allHidden = true;
    this.buckets.clear();
    this.hiddenDevices.clear();
  }

  markHidden(deviceId: string): void {
    if (this.allHidden) return;
    this.hiddenDevices.add(deviceId);
    this.buckets.set(deviceId, {
      deviceId,
      status: 'hidden',
      views: [],
      seenKeys: new Set(),
    });
  }

  isHidden(deviceId: string): boolean {
    return this.allHidden || this.hiddenDevices.has(deviceId);
  }

  has(deviceId: string): boolean {
    return this.buckets.has(deviceId);
  }

  hasView(deviceId: string, view: QuotaView): boolean {
    const bucket = this.buckets.get(deviceId);
    if (!bucket) return false;
    return bucket.seenKeys.has(quotaViewDedupeKey(view));
  }

  merge(item: QuotaOverviewItem): void {
    if (this.allHidden) return;
    const deviceId = item?.deviceId;
    if (!deviceId) return;
    if (item.status === 'hidden') {
      this.markHidden(deviceId);
      return;
    }
    if (this.hiddenDevices.has(deviceId)) return;

    let bucket = this.buckets.get(deviceId);
    if (!bucket) {
      bucket = {
        deviceId,
        status: item.status,
        views: [],
        seenKeys: new Set(),
      };
      this.buckets.set(deviceId, bucket);
    } else if (
      bucket.status !== 'hidden' &&
      STATUS_PRIORITY[item.status] > STATUS_PRIORITY[bucket.status]
    ) {
      bucket.status = item.status;
    }

    for (const view of item.views ?? []) {
      const key = quotaViewDedupeKey(view);
      if (bucket.seenKeys.has(key)) continue;
      bucket.seenKeys.add(key);
      bucket.views.push(view);
    }
  }

  get(deviceId: string): QuotaOverviewItem | undefined {
    const bucket = this.buckets.get(deviceId);
    if (!bucket) return undefined;
    return {
      deviceId: bucket.deviceId,
      status: bucket.status,
      views: bucket.views,
    };
  }

  values(): QuotaOverviewItem[] {
    return [...this.buckets.values()].map(({ deviceId, status, views }) => ({
      deviceId,
      status,
      views,
    }));
  }
}
