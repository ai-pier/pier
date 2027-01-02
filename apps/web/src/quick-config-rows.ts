import {
  nativeProviderId,
  providerAllowsAgent,
  type CreateCatalogSnapshot,
  type ProviderWireApi,
} from '@ai-pier/core';
import type { PierSelectOption } from '@ai-pier/react';

export const DEFAULT_VISIBLE_SWITCHABLE_LIMIT = 4;

export interface RuntimeProxyChoice {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly wireApi: ProviderWireApi;
  readonly isDefaultGateway: boolean;
}

export interface RuntimeDefaultRow {
  readonly agent: string;
  readonly label: string;
  readonly activeProviderId: string;
  readonly activeWireApi?: ProviderWireApi;
  readonly proxies: readonly RuntimeProxyChoice[];
}

export interface PartitionedRuntimeRows {
  readonly switchable: readonly RuntimeDefaultRow[];
  readonly nativeOnlyCount: number;
  readonly totalCount: number;
}

export function deriveRuntimeRows(catalog: CreateCatalogSnapshot): RuntimeDefaultRow[] {
  const providerById = new Map(catalog.providers.map((provider) => [provider.id, provider]));
  const rows: RuntimeDefaultRow[] = [];
  for (const runtime of catalog.runtimes) {
    if (!runtime.canCreate) continue;
    const supported = runtime.supportedWireApis ?? [];
    const proxies: RuntimeProxyChoice[] = [];
    for (const channel of catalog.channels) {
      if (channel.agent !== runtime.id || channel.mode !== 'proxy') continue;
      const profile = providerById.get(channel.providerId);
      const wireApi = profile?.wireApi;
      if (!wireApi || !supported.includes(wireApi)) continue;
      if (!providerAllowsAgent(profile, runtime.id)) continue;
      proxies.push({
        providerId: channel.providerId,
        providerLabel: channel.providerLabel,
        wireApi,
        isDefaultGateway: Boolean(channel.isDefaultGateway),
      });
    }
    const activeProxy = proxies.find((item) => item.isDefaultGateway);
    rows.push({
      agent: runtime.id,
      label: runtime.label || runtime.id,
      activeProviderId: activeProxy?.providerId ?? nativeProviderId,
      activeWireApi: activeProxy?.wireApi,
      proxies,
    });
  }
  return rows;
}

/**
 * Separate switchable runtimes (`proxies.length > 0`) from native-only runtimes.
 * Switchable runtimes currently bound to a non-native proxy are stably promoted first.
 */
export function partitionRuntimeRows(rows: readonly RuntimeDefaultRow[]): PartitionedRuntimeRows {
  const activeProxyRows: RuntimeDefaultRow[] = [];
  const nativeSelectedRows: RuntimeDefaultRow[] = [];
  let nativeOnlyCount = 0;

  for (const row of rows) {
    if (row.proxies.length === 0) {
      nativeOnlyCount += 1;
      continue;
    }
    if (row.activeProviderId !== nativeProviderId) {
      activeProxyRows.push(row);
    } else {
      nativeSelectedRows.push(row);
    }
  }

  return {
    switchable: [...activeProxyRows, ...nativeSelectedRows],
    nativeOnlyCount,
    totalCount: rows.length,
  };
}

export function buildRuntimeSelectOptions(
  row: RuntimeDefaultRow,
  nativeLabel: string,
): PierSelectOption[] {
  return [
    { value: nativeProviderId, label: nativeLabel },
    ...row.proxies.map((proxy) => ({
      value: proxy.providerId,
      label: proxy.providerLabel,
    })),
  ];
}
