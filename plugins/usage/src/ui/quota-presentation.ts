import type { QuotaMetric, QuotaView, RuntimeQuotaSnapshot } from '@ai-pier/core';
import type { QuotaDeviceView } from '../quota-model.ts';
import type { UsageLocale } from './format.ts';
import {
  formatUpdatedAgo,
  quotaStatusView,
  type QuotaCardTier,
  type QuotaStatusView,
} from './quota-display.ts';
import { quotaMetricLabel } from './quota-format.ts';

/**
 * Single presentation source of truth for quota views.
 *
 * Security & truthfulness invariant:
 * - Only `view.current.kind === 'available'` produces a `current` presentation.
 * - `lastSnapshot` NEVER impersonates current quota when `current` is
 *   `unavailable` (especially `scope-unverified`) or `failed`.
 * - Historical snapshots are only exposed in diagnostics when the current
 *   account scope is verified (`current.kind === 'failed'` with a matching
 *   `lastSnapshot`). Unverified scopes never leak prior-account snapshots.
 */

export interface QuotaExtraSummary {
  label: string;
  depleted: boolean;
}

export type QuotaPresentation =
  | {
      kind: 'current';
      snapshot: RuntimeQuotaSnapshot;
      freshness: QuotaView['freshness'];
      status: QuotaStatusView;
      updatedLabel: string;
      planLabel?: string;
      extraSummary?: QuotaExtraSummary;
      canExposeHistory: false;
    }
  | {
      kind: 'attention';
      status: QuotaStatusView;
      shortLabel: string;
      /**
       * Historical snapshot may only be inspected in diagnostics when the
       * current read failed for an already-verified scope. Never true for
       * `unavailable` states such as `scope-unverified`.
       */
      historySnapshot?: RuntimeQuotaSnapshot;
      canExposeHistory: boolean;
    }
  | {
      kind: 'quiet';
      status: QuotaStatusView;
      canExposeHistory: false;
    };

function isZeroMetric(metric: QuotaMetric): boolean {
  if (metric.kind === 'percent') return metric.remainingPercent <= 0;
  if (metric.kind === 'amount') {
    if (metric.remaining !== undefined) {
      const n = Number(metric.remaining);
      return Number.isFinite(n) && n <= 0;
    }
    if (metric.used !== undefined && metric.limit !== undefined) {
      const used = Number(metric.used);
      const limit = Number(metric.limit);
      return Number.isFinite(used) && Number.isFinite(limit) && limit > 0 && used >= limit;
    }
  }
  return false;
}

/**
 * Compact single-line summary for enabled extra usage on the primary surface.
 * Disabled or unknown extra usage stays hidden on the primary surface and
 * remains inspectable inside diagnostics.
 */
export function resolveExtraUsageSummary(
  extraUsage: RuntimeQuotaSnapshot['extraUsage'],
  locale: UsageLocale,
): QuotaExtraSummary | undefined {
  if (!extraUsage || extraUsage.enabled !== true) return undefined;
  const en = locale === 'en';
  if (!extraUsage.metric) {
    return {
      label: en ? 'Extra usage enabled' : '额外用量已启用',
      depleted: false,
    };
  }
  const depleted = isZeroMetric(extraUsage.metric);
  const metricText = quotaMetricLabel(extraUsage.metric, locale);
  return {
    label: depleted
      ? en
        ? `Extra: ${metricText} (depleted)`
        : `额外用量：${metricText}（已耗尽）`
      : en
        ? `Extra: ${metricText}`
        : `额外用量：${metricText}`,
    depleted,
  };
}

/**
 * Structural deduplication between `plan` and `extraUsage`: if the snapshot's
 * plan identity structurally mirrors the extra usage metric unit (e.g. both
 * carry the same unit identifier), omit the redundant plan badge when the
 * extra summary is already displayed. Never guesses semantics via hardcoded
 * English copy.
 */
export function resolvePlanLabel(
  snapshot: RuntimeQuotaSnapshot,
  extraSummary: QuotaExtraSummary | undefined,
): string | undefined {
  const raw = snapshot.plan?.label?.trim() || snapshot.plan?.id?.trim() || undefined;
  if (!raw) return undefined;
  if (extraSummary && snapshot.extraUsage?.metric) {
    const metric = snapshot.extraUsage.metric;
    const planId = snapshot.plan?.id?.trim().toLowerCase();
    const metricUnit =
      metric.kind === 'amount' || metric.kind === 'unlimited'
        ? (metric.unitLabel ?? metric.currency ?? metric.unit).trim().toLowerCase()
        : undefined;
    if (planId && metricUnit && planId === metricUnit) {
      return undefined;
    }
  }
  return raw;
}

function shortAttentionLabel(view: QuotaView, locale: UsageLocale): string {
  const en = locale === 'en';
  if (view.current.kind === 'failed') {
    switch (view.current.code) {
      case 'rate-limited':
        return en ? 'Rate limited' : '请求受限';
      case 'timeout':
        return en ? 'Timed out' : '读取超时';
      case 'protocol-error':
        return en ? 'Protocol error' : '协议异常';
      case 'upstream-error':
        return en ? 'Upstream error' : '上游异常';
    }
  }
  if (view.current.kind === 'unavailable') {
    switch (view.current.reason) {
      case 'scope-unverified':
        return en ? 'Unverified' : '待确认';
      case 'not-observed':
        return en ? 'Not synced' : '待同步';
      case 'auth-required':
        return en ? 'Sign in' : '未登录';
      case 'schema-unverified':
        return en ? 'Schema pending' : '格式待确认';
      case 'source-unavailable':
        return en ? 'Source unavailable' : '来源不可用';
      default:
        return en ? 'Unavailable' : '暂不可用';
    }
  }
  return '';
}

export function resolveQuotaPresentation(
  view: QuotaView,
  now: number,
  locale: UsageLocale,
): QuotaPresentation {
  const status = quotaStatusView(view, now, locale) ?? {
    tone: 'neutral',
    label: locale === 'en' ? 'Unavailable' : '暂不可用',
  };

  if (view.current.kind === 'available') {
    const snapshot = view.current.snapshot;
    const extraSummary = resolveExtraUsageSummary(snapshot.extraUsage, locale);
    const planLabel = resolvePlanLabel(snapshot, extraSummary);
    return {
      kind: 'current',
      snapshot,
      freshness: view.freshness,
      status,
      updatedLabel: formatUpdatedAgo(snapshot.observedAt, now, locale),
      ...(planLabel ? { planLabel } : {}),
      ...(extraSummary ? { extraSummary } : {}),
      canExposeHistory: false,
    };
  }

  if (view.current.kind === 'failed') {
    const historySnapshot = view.lastSnapshot;
    return {
      kind: 'attention',
      status,
      shortLabel: shortAttentionLabel(view, locale),
      ...(historySnapshot ? { historySnapshot } : {}),
      canExposeHistory: Boolean(historySnapshot),
    };
  }

  // `view.current.kind === 'unavailable'`:
  // Never promote `lastSnapshot` to current quota and never leak it into
  // diagnostics.
  if (view.current.reason === 'unsupported' || view.current.reason === 'not-subscription') {
    return {
      kind: 'quiet',
      status,
      canExposeHistory: false,
    };
  }

  if (view.current.reason === 'not-observed' && view.capabilities?.active !== 'supported') {
    return {
      kind: 'quiet',
      status,
      canExposeHistory: false,
    };
  }

  return {
    kind: 'attention',
    status,
    shortLabel: shortAttentionLabel(view, locale),
    canExposeHistory: false,
  };
}

export function presentationTier(view: QuotaView): QuotaCardTier {
  if (view.current.kind === 'available') return 'quota';
  if (view.current.kind === 'failed') return 'attention';
  if (view.current.reason === 'unsupported' || view.current.reason === 'not-subscription') {
    return 'quiet';
  }
  if (view.current.reason === 'not-observed' && view.capabilities?.active !== 'supported') {
    return 'quiet';
  }
  return 'attention';
}

/**
 * Deterministic default device selection for the single-device quota focus
 * view:
 * 1. Explicit trusted `localDeviceId` when present in `devices`.
 * 2. First device (in stable server order) with at least one `current`
 *    available quota view.
 * 3. First device in stable server order.
 *
 * Never infers local identity from device name or ID substrings.
 */
export function resolveDefaultQuotaDevice(
  devices: readonly QuotaDeviceView[],
  localDeviceId?: string,
): string {
  if (devices.length === 0) return '';
  if (localDeviceId && devices.some((d) => d.deviceId === localDeviceId)) {
    return localDeviceId;
  }
  const withCurrent = devices.find((d) => d.views.some((v) => v.current.kind === 'available'));
  if (withCurrent) return withCurrent.deviceId;
  return devices[0]!.deviceId;
}

/** Count attention items on a device for compact switcher badges. */
export function countDeviceAttentionViews(device: QuotaDeviceView): number {
  let count = 0;
  for (const view of device.views) {
    if (presentationTier(view) === 'attention') count += 1;
  }
  return count;
}
