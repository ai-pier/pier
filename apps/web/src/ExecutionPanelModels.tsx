import { useRef } from 'react';
import type { ReplyModel, ReplySettings } from '@ai-pier/core';
import { Icon } from './Icon.tsx';
import { problem } from './environment.ts';
import {
  resolveEffortForModelChange,
  resolveServiceTierForModelChange,
} from './execution-labels.ts';

export function ExecutionPanelModels({
  needsCwd,
  showProviderSection,
  proxyActive,
  modelDisabled,
  modelConfigurable,
  canSelectModel,
  lastReplyModel,
  modelCatalog,
  models,
  modelValue,
  selectedModel,
  search,
  setSearch,
  onChangeModel,
}: {
  needsCwd: boolean;
  showProviderSection: boolean;
  proxyActive: boolean;
  modelDisabled: boolean;
  modelConfigurable: boolean;
  canSelectModel: boolean;
  lastReplyModel?: string;
  modelCatalog: { isFetching: boolean; isPending: boolean; error: unknown };
  models: readonly ReplyModel[];
  modelValue?: ReplySettings;
  selectedModel?: ReplyModel;
  search: string;
  setSearch(value: string): void;
  onChangeModel?(settings?: ReplySettings): void;
}) {
  const modelList = useRef<HTMLDivElement>(null);
  const filter = search.trim().toLocaleLowerCase();
  const matchedModels = models.filter((model) =>
    [model.name, model.id, ...(model.aliases ?? [])].some((part) =>
      part.toLocaleLowerCase().includes(filter),
    ),
  );
  const exactManualMatch =
    !!search.trim() &&
    models.some((model) => model.id.toLocaleLowerCase() === search.trim().toLocaleLowerCase());

  return (
    <div className={'exec-block exec-block-grow' + (showProviderSection ? ' has-divider' : '')}>
      <div className="exec-col-title">
        <span>
          {proxyActive
            ? `上游模型${modelCatalog.isFetching ? '…' : models.length ? ` (${models.length})` : ''}`
            : '模型'}
        </span>
        <span className="exec-col-actions">
          {modelValue && (
            <button
              type="button"
              className="exec-inline-action"
              onClick={() => onChangeModel?.(undefined)}
            >
              还原
            </button>
          )}
        </span>
      </div>

      {modelDisabled ? (
        <p className="exec-state">会话使用中，恢复后可切换模型。</p>
      ) : !modelConfigurable ? (
        <p className="exec-state">
          {lastReplyModel
            ? `由原生客户端管理（上次使用 ${lastReplyModel}）`
            : '由原生客户端管理模型。'}
        </p>
      ) : needsCwd ? (
        <p className="exec-state">填写工作目录后读取可用模型。</p>
      ) : (
        <>
          {canSelectModel && (
            <label className="reply-model-search exec-search">
              <Icon name="search" size={14} />
              <input
                type="search"
                aria-label="搜索模型"
                placeholder={proxyActive ? '搜索或输入模型 ID…' : '搜索模型…'}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    const row = modelList.current?.querySelector('button');
                    if (row) {
                      event.preventDefault();
                      row.focus();
                    }
                  } else if (
                    event.key === 'Enter' &&
                    proxyActive &&
                    search.trim() &&
                    !exactManualMatch
                  ) {
                    event.preventDefault();
                    onChangeModel?.({ model: search.trim() });
                  }
                }}
              />
            </label>
          )}

          {modelCatalog.isPending ? (
            <p className="exec-state" role="status">
              正在读取可用模型…
            </p>
          ) : modelCatalog.error && !proxyActive && !models.length ? (
            <p className="exec-state is-error" role="alert">
              {problem(modelCatalog.error)}
            </p>
          ) : !canSelectModel ? (
            <p className="exec-state">由原生客户端管理模型。</p>
          ) : (
            <div className="exec-col-scroll" role="group" aria-label="可用模型" ref={modelList}>
              {proxyActive && search.trim() && !exactManualMatch && (
                <button
                  type="button"
                  className="exec-item is-compact is-manual"
                  onClick={() => onChangeModel?.({ model: search.trim() })}
                >
                  <span>使用自定义模型：{search.trim()}</span>
                  <Icon name="arrowRight" size={13} />
                </button>
              )}
              {matchedModels.length === 0 && !proxyActive && (
                <p className="exec-state">
                  {filter ? '没有匹配的模型' : '原生客户端没有返回可选模型'}
                </p>
              )}
              {matchedModels.length === 0 && proxyActive && !search.trim() && (
                <p className="exec-state">
                  {modelCatalog.error
                    ? problem(modelCatalog.error)
                    : '上游未返回模型，可输入模型 ID 回车'}
                </p>
              )}
              {matchedModels.map((model) => {
                const pressed =
                  selectedModel?.id === model.id ||
                  (!selectedModel && modelValue?.model === model.id);
                return (
                  <button
                    key={model.id}
                    type="button"
                    aria-pressed={pressed}
                    className={'exec-item is-compact' + (pressed ? ' is-active' : '')}
                    title={model.id}
                    onClick={() => {
                      const nextEffort = resolveEffortForModelChange(modelValue?.effort, model);
                      const nextTier = resolveServiceTierForModelChange(
                        modelValue?.serviceTier,
                        model,
                      );
                      if (
                        modelValue?.model === model.id &&
                        modelValue?.effort === nextEffort &&
                        modelValue?.serviceTier === nextTier
                      )
                        return;
                      onChangeModel?.({
                        model: model.id,
                        ...(nextEffort && { effort: nextEffort }),
                        ...(nextTier && { serviceTier: nextTier }),
                      });
                    }}
                  >
                    <span className="exec-item-name">{model.name}</span>
                    {pressed && <Icon name="check" size={14} />}
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
