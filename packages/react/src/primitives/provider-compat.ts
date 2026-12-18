import {
  nativeProviderId,
  providerAllowsAgent,
  type Agent,
  type ProviderProfile,
  type RuntimeSource,
} from '@ai-pier/core';
import type { PierLocale } from './shared.ts';

/**
 * Filter the workspace provider catalog to channels that can run the given
 * agent and report a compatible wire API. The current provider is always
 * retained (or synthesized) so the recovery bar can exclude it while the fork
 * dialog can still show it as the selected source channel.
 */
export function selectCompatibleProviders(input: {
  providers: readonly ProviderProfile[];
  runtimes: readonly RuntimeSource[];
  agent: Agent;
  currentProviderId: string;
  locale: PierLocale;
}): ProviderProfile[] {
  const { providers, runtimes, agent, currentProviderId, locale } = input;
  const isEn = locale === 'en';
  const supportedWireApis = runtimes.find((runtime) => runtime.id === agent)?.supportedWireApis;
  const list = providers.filter(
    (profile) =>
      (profile.mode === 'native' ||
        !supportedWireApis?.length ||
        (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi))) &&
      providerAllowsAgent(profile, agent),
  );
  if (!list.some((p) => p.id === nativeProviderId)) {
    list.unshift({
      id: nativeProviderId,
      label: isEn ? 'Native (Default)' : '原生（默认）',
      mode: 'native',
      hasCredentials: true,
    });
  }
  return list;
}

export function synthesizeCurrentProvider(
  currentProviderId: string,
  locale: PierLocale,
): ProviderProfile {
  const isEn = locale === 'en';
  return {
    id: currentProviderId,
    label: currentProviderId === nativeProviderId ? (isEn ? 'Native' : '原生') : currentProviderId,
    mode: currentProviderId === nativeProviderId ? 'native' : 'proxy',
    hasCredentials: true,
  };
}
