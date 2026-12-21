import {
  findReplyModel,
  nativeProviderId,
  providerAllowsAgent,
  type Agent,
  type ExecutionPresetSelection,
  type ProviderProfile,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { readModelCatalog } from './model-catalog-cache.ts';

export interface RuntimeChoice {
  id: Agent;
  label: string;
  canCreate?: boolean;
  supportedWireApis?: readonly string[];
}

export function supportsPresetProvider(
  selection: ExecutionPresetSelection,
  runtime: RuntimeChoice,
  providers: readonly ProviderProfile[],
) {
  const id = selection.providerId || nativeProviderId;
  return (
    id === nativeProviderId ||
    providers.some(
      (profile) =>
        profile.id === id &&
        !!profile.wireApi &&
        !!runtime.supportedWireApis?.includes(profile.wireApi) &&
        providerAllowsAgent(profile, selection.agent),
    )
  );
}

export function presetModelSettings({
  model,
  effort,
}: ExecutionPresetSelection): ReplySettings | undefined {
  return model || effort ? { model, effort } : undefined;
}

export function presetSelection(
  client: PierClient,
  deviceId: string | undefined,
  runtime: { agent: Agent; agentLabel?: string },
  provider: { id?: string; label?: string; defaultModel?: string },
  settings?: Pick<ReplySettings, 'model' | 'effort' | 'permissionMode'>,
): ExecutionPresetSelection {
  const model = settings?.model ?? provider.defaultModel;
  const providerId = provider.id || nativeProviderId;
  const data = model
    ? readModelCatalog({ client, deviceId, agent: runtime.agent, providerId })
    : undefined;
  return {
    agent: runtime.agent,
    agentLabel: runtime.agentLabel,
    providerId,
    providerLabel: provider.label,
    model,
    modelLabel: findReplyModel(data?.models ?? [], model)?.name,
    effort: settings?.effort,
    permissionMode: settings?.permissionMode,
  };
}

export function confirmPresetPermission(
  mode: import('@ai-pier/core').PermissionMode | undefined,
  current: string | undefined,
  isEn: boolean,
) {
  return (
    !mode?.requiresConfirmation ||
    mode.id === current ||
    window.confirm(
      isEn
        ? 'Full access lets the agent run actions without per-step approval. Continue?'
        : '完全访问允许 Agent 执行操作，无需逐项授权。确认使用？',
    )
  );
}
