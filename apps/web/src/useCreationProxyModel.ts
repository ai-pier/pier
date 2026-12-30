import {
  resolveCreationProxyModel,
  type Agent,
  type CreationProxyModelSource,
  type ReplyModels,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { useModelCatalog } from './model-catalog-cache.ts';

export interface CreationProxyModelState {
  effectiveModel: string;
  source: CreationProxyModelSource;
  pickerDefaultModel?: string;
  catalog?: ReplyModels;
  catalogLoading: boolean;
  catalogError?: unknown;
  catalogEmpty: boolean;
  missingModel: boolean;
  statusMessage?: string;
}

export function useCreationProxyModel(input: {
  client: PierClient;
  deviceId?: string;
  agent: Agent;
  providerId?: string;
  cwd?: string;
  isProxy: boolean;
  explicitModel?: string;
  rememberedModel?: string;
  providerDefaultModel?: string;
  isEn: boolean;
}): CreationProxyModelState {
  const {
    client,
    deviceId,
    agent,
    providerId,
    cwd,
    isProxy,
    explicitModel,
    rememberedModel,
    providerDefaultModel,
    isEn,
  } = input;
  const trimmedExplicit = explicitModel?.trim() || undefined;
  const trimmedRemembered = rememberedModel?.trim() || undefined;
  const trimmedProviderDefault = providerDefaultModel?.trim() || undefined;
  const enabled = Boolean(isProxy && agent && providerId);
  const needsCatalog = Boolean(
    enabled && !trimmedExplicit && !trimmedRemembered && !trimmedProviderDefault,
  );
  const catalog = useModelCatalog(
    {
      client,
      deviceId: deviceId || undefined,
      agent,
      providerId,
      cwd,
      proxy: true,
    },
    enabled,
    needsCatalog,
  );

  if (!isProxy) {
    return {
      effectiveModel: trimmedExplicit ?? '',
      source: trimmedExplicit ? 'explicit' : 'none',
      catalogLoading: false,
      catalogEmpty: false,
      missingModel: false,
    };
  }

  const resolution = resolveCreationProxyModel({
    explicitModel: trimmedExplicit,
    rememberedModel: trimmedRemembered,
    providerDefaultModel: trimmedProviderDefault,
    catalog: catalog.data,
  });
  const effectiveModel = resolution.model ?? '';
  const pickerDefaultModel =
    trimmedProviderDefault ??
    (resolution.source === 'catalog_default' ? resolution.model : undefined);
  const catalogLoading = Boolean(!effectiveModel && (catalog.isPending || catalog.isFetching));
  const catalogError = !effectiveModel && !catalogLoading ? catalog.error : undefined;
  const catalogEmpty = Boolean(
    !effectiveModel &&
    !catalogLoading &&
    !catalogError &&
    catalog.data &&
    catalog.data.models.length === 0,
  );
  const missingModel = !effectiveModel;

  let statusMessage: string | undefined;
  if (missingModel) {
    if (catalogLoading) {
      statusMessage = isEn
        ? 'Loading available models for this proxy channel…'
        : '正在加载代理通道可用模型…';
    } else if (catalogError) {
      statusMessage = isEn
        ? 'Failed to load proxy models. Enter a model ID manually or refresh to retry.'
        : '无法加载代理通道模型列表，请手动输入模型 ID 或刷新重试。';
    } else if (catalogEmpty) {
      statusMessage = isEn
        ? 'No models returned by this proxy channel. Enter a model ID manually.'
        : '该代理通道未返回可用模型，请手动输入模型 ID。';
    } else {
      statusMessage = isEn
        ? 'Select a target model from the list or enter a model ID manually.'
        : '请先从列表中选择目标模型，或手动输入模型 ID。';
    }
  }

  return {
    effectiveModel,
    source: resolution.source,
    pickerDefaultModel,
    catalog: catalog.data,
    catalogLoading,
    catalogError,
    catalogEmpty,
    missingModel,
    statusMessage,
  };
}
