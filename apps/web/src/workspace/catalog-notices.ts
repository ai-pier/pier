import { duringMaintenance, type DeviceMaintenance } from '@ai-pier/core';
import type { ConnectionBannerKind } from '../ConnectionBanner.tsx';
import { isStaleNetworkFailure, problem } from '../environment.ts';
import type { PierConnectionStatus } from '../usePierEvents.ts';

/** The global banner owns connectivity and maintenance states. */
export function connectionBannerKind(
  status: PierConnectionStatus,
  maintenance: DeviceMaintenance | undefined,
): ConnectionBannerKind | undefined {
  if (maintenance && (duringMaintenance(maintenance) || status === 'online')) return 'maintenance';
  return status === 'online' ? undefined : status;
}

export interface CatalogNotices {
  /** Blocking failure: first load without any catalog snapshot. */
  sidebarFailure: string;
  /** Non-blocking notice shown above a usable (possibly stale) catalog. */
  sidebarNotice: string;
}

// Connectivity outages while cached sessions are on screen are owned by the
// global connection banner. Other background failures (e.g. a 503 from one
// slow runtime) must stay visible but must not replace a usable catalog with a
// blocking red alert; only a first load with no snapshot is a hard failure.
export function catalogNotices(input: {
  failure: unknown;
  hasCatalogData: boolean;
  hasSessions: boolean;
  disconnected: boolean;
  refreshState: 'fresh' | 'stale' | undefined;
  isEn: boolean;
}): CatalogNotices {
  const { failure, hasCatalogData, isEn } = input;
  const locale = isEn ? 'en' : 'zh';
  const staleNetworkFailure = isStaleNetworkFailure(input.disconnected, input.hasSessions, failure);
  const sidebarFailure =
    failure && !hasCatalogData && !staleNetworkFailure ? problem(failure, locale) : '';
  const sidebarNotice = failure
    ? hasCatalogData && !staleNetworkFailure
      ? problem(failure, locale)
      : ''
    : input.refreshState === 'stale'
      ? isEn
        ? 'Catalog refresh is taking longer than expected; showing the last published sessions.'
        : '目录刷新超时，当前显示上次采集的会话，稍后将自动更新。'
      : '';
  return { sidebarFailure, sidebarNotice };
}
