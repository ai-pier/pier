import {
  findReplyModel,
  resolveCreationProxyModel,
  type CreationProxyModelSource,
  type ReplyModel,
  type ReplyModels,
  type Session,
} from '@ai-pier/core';
import type { PierRecentDirectory } from './DirectoryPicker.tsx';

export interface ReactNewSessionProxyModelState {
  effectiveModel: string;
  source: CreationProxyModelSource;
  missingModel: boolean;
  statusMessage?: string;
}

export function aggregateRecentDirs(
  sessions: readonly Session[],
  deviceId: string,
): PierRecentDirectory[] {
  const map = new Map<string, PierRecentDirectory>();
  for (const session of sessions) {
    const matchesDevice = deviceId ? session.device?.id === deviceId : !session.device;
    if (!matchesDevice || !session.cwd) continue;
    const cwd = session.cwd.trim();
    if (!cwd) continue;
    const existing = map.get(cwd);
    if (!existing) {
      map.set(cwd, { path: cwd, count: 1, updatedAt: session.updatedAt });
    } else {
      existing.count += 1;
      if (session.updatedAt > (existing.updatedAt ?? '')) existing.updatedAt = session.updatedAt;
    }
  }
  return [...map.values()].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

export function formatDefaultModelOptionLabel(input: {
  usingProxy: boolean;
  explicitModel: string;
  effectiveModel: string;
  catalogCurrentModel?: string;
  models: readonly ReplyModel[];
  isEn: boolean;
}): string {
  const target =
    input.usingProxy && input.effectiveModel && !input.explicitModel.trim()
      ? input.effectiveModel
      : input.catalogCurrentModel;
  if (target) {
    const name = findReplyModel(input.models, target)?.name ?? target;
    return input.isEn ? `Default (${name})` : `默认（${name}）`;
  }
  return input.isEn ? 'Runtime default' : '沿用默认模型';
}

export function resolveReactNewSessionProxyModel(input: {
  usingProxy: boolean;
  explicitModel: string;
  providerDefaultModel?: string;
  catalog?: ReplyModels;
  loading: boolean;
  loadError: boolean;
  isEn: boolean;
}): ReactNewSessionProxyModelState {
  const { usingProxy, explicitModel, providerDefaultModel, catalog, loading, loadError, isEn } =
    input;
  const trimmedExplicit = explicitModel.trim();
  if (!usingProxy) {
    return {
      effectiveModel: trimmedExplicit,
      source: trimmedExplicit ? 'explicit' : 'none',
      missingModel: false,
    };
  }
  const resolution = resolveCreationProxyModel({
    explicitModel: trimmedExplicit,
    providerDefaultModel,
    catalog,
  });
  const effectiveModel = resolution.model ?? '';
  const missingModel = !effectiveModel;
  let statusMessage: string | undefined;
  if (missingModel) {
    if (loading) {
      statusMessage = isEn
        ? 'Loading available models for this proxy channel…'
        : '正在加载代理通道可用模型…';
    } else if (loadError) {
      statusMessage = isEn
        ? 'Failed to load proxy models. Enter a model ID manually.'
        : '无法加载代理通道模型列表，请手动输入模型 ID。';
    } else {
      statusMessage = isEn
        ? 'No models returned by this proxy channel. Enter a model ID manually.'
        : '该代理通道未返回可用模型，请手动输入模型 ID。';
    }
  }
  return { effectiveModel, source: resolution.source, missingModel, statusMessage };
}
