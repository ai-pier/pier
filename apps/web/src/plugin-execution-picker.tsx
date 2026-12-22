import { createRoot } from 'react-dom/client';
import { QueryClientProvider, useQuery, type QueryClient } from '@tanstack/react-query';
import { nativeProviderId, providerAllowsAgent } from '@ai-pier/core';
import type {
  PluginExecutionPickerHandle,
  PluginExecutionPickerOptions,
  PluginExecutionPickerValue,
} from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { ExecutionPanel, type RuntimeChoice } from './ExecutionPanel.tsx';
import { agentName } from './environment.ts';
import { LocaleProvider, useLocale, type UiLocale } from './i18n.tsx';

function PluginExecutionPicker({
  client,
  options,
}: {
  client: PierClient;
  options: PluginExecutionPickerOptions;
}) {
  const { isEn } = useLocale();
  const { value, placeholder, clearLabel, disabled = false, testId, onChange } = options;

  const runtimesQuery = useQuery({
    queryKey: ['runtimes', ''],
    queryFn: ({ signal }) => client.runtimes({ signal }),
    retry: false,
  });
  const providersQuery = useQuery({
    queryKey: ['providers', ''],
    queryFn: ({ signal }) => client.providers({ signal }),
    retry: false,
  });

  const activeRuntimes = runtimesQuery.data?.filter((rt) => rt.canCreate) ?? [];
  const runtimeOptions: RuntimeChoice[] = activeRuntimes.map((rt) => ({
    id: rt.id,
    label: rt.label || agentName(rt.id),
    canCreate: rt.canCreate,
  }));

  const selectedAgent = value?.agent?.trim() || '';
  const hasSelection = Boolean(
    selectedAgent || value?.provider?.trim() || value?.model?.trim() || value?.effort?.trim(),
  );

  if (!hasSelection) {
    const firstAgent = activeRuntimes[0]?.id;
    return (
      <div className="plugin-exec-picker is-empty">
        <button
          type="button"
          className="btn plugin-exec-picker-placeholder"
          data-testid={testId}
          disabled={disabled || !firstAgent}
          onClick={() => {
            if (!firstAgent) return;
            onChange({ agent: firstAgent });
          }}
        >
          <span>{placeholder || (isEn ? 'Inherit lead (default)' : '跟随默认 / 继承主控')}</span>
          <span className="plugin-exec-picker-action">{isEn ? 'Customize…' : '自定义…'}</span>
        </button>
      </div>
    );
  }

  const effectiveAgent = selectedAgent || activeRuntimes[0]?.id || '';
  const selectedRuntime = activeRuntimes.find((rt) => rt.id === effectiveAgent);
  const supportedWireApis = selectedRuntime?.supportedWireApis;
  const compatibleProviders = supportedWireApis?.length
    ? (providersQuery.data ?? []).filter(
        (profile) =>
          (profile.mode === 'native' ||
            (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi))) &&
          providerAllowsAgent(profile, effectiveAgent || undefined),
      )
    : [];
  const activeProviderId =
    value?.provider && compatibleProviders.some((p) => p.id === value.provider)
      ? value.provider
      : nativeProviderId;
  const activeProvider = compatibleProviders.find((p) => p.id === activeProviderId);
  const usingProxy = activeProvider?.mode === 'proxy';

  const emit = (next: PluginExecutionPickerValue) => {
    const cleaned: PluginExecutionPickerValue = {
      ...(next.agent?.trim() && { agent: next.agent.trim() }),
      // Preserve explicit provider (including nativeProviderId) so a preset pinned to native
      // is never silently overridden by a proxy provider inherited from the lead session.
      ...(next.provider?.trim() && { provider: next.provider.trim() }),
      ...(next.model?.trim() && { model: next.model.trim() }),
      ...(next.effort?.trim() && { effort: next.effort.trim() }),
    };
    onChange(Object.keys(cleaned).length ? cleaned : undefined);
  };

  return (
    <div className="plugin-exec-picker">
      <ExecutionPanel
        mode="create"
        client={client}
        agent={effectiveAgent}
        agentLabel={selectedRuntime?.label}
        runtimes={runtimeOptions}
        onSelectRuntime={(nextAgent) => emit({ agent: nextAgent })}
        providers={
          supportedWireApis?.length
            ? compatibleProviders.length
              ? compatibleProviders
              : [
                  {
                    id: nativeProviderId,
                    label: isEn ? 'Native (default)' : '原生（默认）',
                    mode: 'native',
                    hasCredentials: true,
                  },
                ]
            : []
        }
        providerId={activeProviderId}
        onSelectProvider={
          supportedWireApis?.length
            ? (profile) =>
                emit({
                  agent: effectiveAgent,
                  provider: profile.id,
                  model: profile.mode === 'proxy' ? profile.defaultModel : undefined,
                })
            : undefined
        }
        modelConfigurable={Boolean(selectedRuntime?.canCreate)}
        useProviderModels={usingProxy}
        providerDefaultModel={usingProxy ? activeProvider?.defaultModel : undefined}
        modelValue={
          value?.model || value?.effort
            ? {
                ...(value.model && { model: value.model }),
                ...(value.effort && { effort: value.effort }),
              }
            : undefined
        }
        onChangeModel={(settings) =>
          emit({
            agent: effectiveAgent,
            ...(value?.provider?.trim() && { provider: value.provider.trim() }),
            model: settings?.model,
            effort: settings?.effort,
          })
        }
        showPermissions={false}
        disabled={disabled}
        placement="bottom-start"
        testId={testId}
      />
      <button
        type="button"
        className="btn plugin-exec-picker-clear"
        data-testid={testId ? `${testId}-clear` : undefined}
        disabled={disabled}
        onClick={() => onChange(undefined)}
      >
        {clearLabel || (isEn ? 'Reset' : '恢复默认')}
      </button>
    </div>
  );
}

export function createPluginExecutionPickerMount({
  client,
  queryClient,
  locale,
}: {
  client: PierClient;
  queryClient: QueryClient;
  locale: UiLocale;
}) {
  return function mountExecutionPicker(
    container: HTMLElement,
    initialOptions: PluginExecutionPickerOptions,
  ): PluginExecutionPickerHandle {
    const root = createRoot(container);
    let disposed = false;
    function render(next: PluginExecutionPickerOptions) {
      if (disposed) return;
      root.render(
        <QueryClientProvider client={queryClient}>
          <LocaleProvider initialLocale={locale} syncTitle={false}>
            <PluginExecutionPicker client={client} options={next} />
          </LocaleProvider>
        </QueryClientProvider>,
      );
    }
    render(initialOptions);
    return {
      update: render,
      dispose() {
        disposed = true;
        queueMicrotask(() => root.unmount());
      },
    };
  };
}
