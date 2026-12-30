import {
  findReplyModel,
  nativeProviderId,
  providerAllowsAgent,
  type Agent,
  type ExecutionPresetSelection,
  type PermissionMode,
  type ProviderProfile,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { elevatedPermissionConfirmOptions, type ConfirmFn } from './ConfirmDialog.tsx';
import { readModelCatalog } from './model-catalog-cache.ts';

export interface RuntimeChoice {
  id: Agent;
  label: string;
  canCreate?: boolean;
  canListModels?: boolean;
  supportsPierMcp?: boolean;
  boundCwd?: string;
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
  scope?: { cwd?: string; sessionId?: string },
): ExecutionPresetSelection {
  const model = settings?.model ?? provider.defaultModel;
  const providerId = provider.id || nativeProviderId;
  const data = model
    ? readModelCatalog({
        client,
        deviceId,
        agent: runtime.agent,
        providerId,
        cwd: scope?.cwd,
        sessionId: scope?.sessionId,
        proxy: providerId !== nativeProviderId,
      })
    : undefined;
  return {
    agent: runtime.agent,
    agentLabel: runtime.agentLabel,
    providerId,
    providerLabel: providerId === nativeProviderId ? undefined : provider.label,
    model,
    modelLabel: findReplyModel(data?.models ?? [], model)?.name,
    effort: settings?.effort,
    permissionMode: settings?.permissionMode,
  };
}

export async function confirmPresetPermission(
  confirm: ConfirmFn,
  mode: PermissionMode | undefined,
  current: string | undefined,
  isEn: boolean,
): Promise<boolean> {
  if (!mode?.requiresConfirmation || mode.id === current) return true;
  return confirm(elevatedPermissionConfirmOptions(mode, isEn));
}
