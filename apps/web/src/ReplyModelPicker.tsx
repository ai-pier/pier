import { useRef, useState } from 'react';
import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  size,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { findReplyModel, nativeProviderId, type Agent, type ReplySettings } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { AgentLogo } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';
import { usePierKeys } from './pier-cache.ts';
import { problem } from './environment.ts';

const effortNames: Record<string, string> = {
  none: '无',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
  ultra: '超高',
};

export function ReplyModelPicker({
  id,
  cwd,
  agent,
  client,
  deviceId,
  providerId,
  providerDefaultModel,
  hideAgentLogo = false,
  allowManualModel = false,
  placement = 'top-start',
  value,
  current,
  lastReplyModel,
  configurable,
  disabled,
  onChange,
}: {
  id?: string;
  cwd?: string;
  agent: Agent;
  client: PierClient;
  deviceId?: string;
  providerId?: string;
  providerDefaultModel?: string;
  hideAgentLogo?: boolean;
  allowManualModel?: boolean;
  placement?: 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end';
  value?: ReplySettings;
  current?: ReplySettings;
  lastReplyModel?: string;
  configurable: boolean;
  disabled: boolean;
  onChange(value?: ReplySettings): void;
}) {
  const cache = useQueryClient();
  const keys = usePierKeys();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const modelList = useRef<HTMLDivElement>(null);
  const useProviderCatalog = !!providerId && providerId !== nativeProviderId;
  const catalog = useQuery({
    queryKey: useProviderCatalog
      ? ['provider-models', deviceId ?? '', providerId]
      : id
        ? [...keys.session(id), 'models']
        : ['create-models', deviceId ?? '', agent, cwd],
    queryFn: ({ signal }) =>
      useProviderCatalog
        ? client.providerModels(providerId, { deviceId, signal })
        : id
          ? client.replyModels(id, { signal })
          : client.createModels(agent, cwd ?? '', { deviceId, signal }),
    enabled: open && configurable,
    staleTime: 30_000,
    retry: false,
  });
  const data = catalog.data;
  const canSelectModel = configurable && data?.controls?.model !== false;
  const canSelectEffort = configurable && !useProviderCatalog && data?.controls?.effort !== false;
  const interactive = canSelectModel || canSelectEffort || (useProviderCatalog && allowManualModel);
  const canOpen = interactive || (configurable && !!value);
  const models = data?.models ?? [];
  const nativeModel = current?.model ?? data?.current?.model ?? providerDefaultModel;
  const nativeEffort = current?.effort ?? data?.current?.effort;
  const modelId = value?.model ?? nativeModel;
  const selected = findReplyModel(models, modelId);
  const showLastUsed = !value && !current?.model && !providerDefaultModel && !!lastReplyModel;
  const visibleModelId = showLastUsed ? lastReplyModel : modelId;
  const label =
    findReplyModel(models, visibleModelId)?.name ??
    (visibleModelId === 'default' ? '默认模型' : visibleModelId);
  const tooltip = showLastUsed ? `上次使用的模型 · ${lastReplyModel}` : label;
  const inheritedEffort = value?.model ? selected?.defaultEffort : nativeEffort;
  const effort =
    showLastUsed || useProviderCatalog ? undefined : (value?.effort ?? inheritedEffort);
  const filter = search.trim().toLocaleLowerCase();
  const matches = models.filter((model) =>
    [model.name, model.id, ...(model.aliases ?? [])].some((part) =>
      part.toLocaleLowerCase().includes(filter),
    ),
  );
  const exactManualMatch =
    !!search.trim() &&
    models.some((model) => model.id.toLocaleLowerCase() === search.trim().toLocaleLowerCase());

  const { refs, floatingStyles, context } = useFloating({
    open: open && configurable && !disabled,
    onOpenChange(next) {
      setOpen(next);
      setSearch('');
    },
    strategy: 'fixed',
    placement,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ availableHeight, availableWidth, elements }) {
          elements.floating.style.setProperty('--picker-height', `${availableHeight}px`);
          elements.floating.style.setProperty('--picker-width', `${availableWidth}px`);
        },
      }),
    ],
  });
  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'dialog' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  const chip = (
    <>
      {!hideAgentLogo && <AgentLogo agent={agent} decorative />}
      {hideAgentLogo && <Icon name="sparkles" size={13} />}
      {showLastUsed && <span className="reply-model-last-used">上次使用</span>}
      <span className="reply-model-label">{label ?? (interactive ? '默认模型' : '原生设置')}</span>
      {effort && <span className="reply-effort-label">{effortNames[effort] ?? effort}</span>}
      {canOpen && <Icon name="chevronDown" size={12} />}
    </>
  );
  const panelOpen = open && configurable && !disabled;
  if (!canOpen && !panelOpen) {
    return (
      <div
        className="ctrl-chip reply-model-trigger is-static"
        title={tooltip ?? '由原生客户端管理'}
      >
        {chip}
      </div>
    );
  }
  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        className={'ctrl-chip reply-model-trigger' + (panelOpen ? ' is-open' : '')}
        disabled={disabled}
        {...getReferenceProps({ 'aria-label': '模型与思考深度', title: tooltip })}
      >
        {chip}
      </button>
      {panelOpen && (
        <FloatingPortal
          root={refs.domReference.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined}
        >
          <FloatingFocusManager
            context={context}
            modal={false}
            initialFocus={canSelectModel && matchMedia('(pointer:fine)').matches ? searchInput : -1}
          >
            <div
              ref={refs.setFloating}
              className={'reply-model-panel' + (useProviderCatalog ? ' is-single-column' : '')}
              style={floatingStyles}
              {...getFloatingProps({ 'aria-label': '模型与思考深度' })}
            >
              <div className="reply-model-heading">
                <div>
                  <span>
                    {useProviderCatalog
                      ? `上游模型${catalog.isFetching ? '（刷新中…）' : models.length ? `（${models.length}）` : ''}`
                      : value
                        ? '本会话单独选择'
                        : id
                          ? '沿用会话设置'
                          : '沿用原生设置'}
                  </span>
                  {showLastUsed && <div className="reply-model-origin">{tooltip}</div>}
                </div>
                <div className="reply-model-head-actions">
                  {useProviderCatalog && (
                    <button
                      type="button"
                      disabled={catalog.isFetching}
                      onClick={() => {
                        void cache.fetchQuery({
                          queryKey: ['provider-models', deviceId ?? '', providerId],
                          queryFn: ({ signal }) =>
                            client.providerModels(providerId, { deviceId, refresh: true, signal }),
                        });
                      }}
                    >
                      刷新列表
                    </button>
                  )}
                  {value && (
                    <button type="button" onClick={() => onChange()}>
                      {useProviderCatalog
                        ? '恢复通道默认'
                        : id
                          ? '恢复沿用会话设置'
                          : '恢复沿用原生设置'}
                    </button>
                  )}
                </div>
              </div>
              {canSelectModel && (
                <label className="reply-model-search">
                  <Icon name="search" size={15} />
                  <input
                    ref={searchInput}
                    type="search"
                    aria-label="搜索模型"
                    placeholder={
                      allowManualModel ? '搜索上游模型，或直接输入模型 ID…' : '搜索模型…'
                    }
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
                        allowManualModel &&
                        search.trim() &&
                        !exactManualMatch
                      ) {
                        event.preventDefault();
                        onChange({ model: search.trim() });
                        setOpen(false);
                      }
                    }}
                  />
                </label>
              )}
              {catalog.isPending ? (
                <p className="reply-model-state" role="status">
                  正在读取可用模型…
                </p>
              ) : catalog.error && !(useProviderCatalog && allowManualModel) ? (
                <p className="reply-model-state" role="alert">
                  {problem(catalog.error)}
                </p>
              ) : !interactive ? (
                <p className="reply-model-state">由原生客户端管理模型与思考深度。</p>
              ) : (
                <div
                  className={
                    'reply-model-columns' +
                    (!canSelectModel ? ' is-effort-only' : '') +
                    (useProviderCatalog ? ' is-model-only' : '')
                  }
                >
                  {canSelectModel && (
                    <div
                      className="reply-model-list"
                      role="group"
                      aria-label="可用模型"
                      ref={modelList}
                    >
                      {allowManualModel && search.trim() && !exactManualMatch && (
                        <button
                          type="button"
                          className="reply-option is-manual"
                          onClick={() => {
                            onChange({ model: search.trim() });
                            setOpen(false);
                          }}
                        >
                          <span>使用自定义模型：{search.trim()}</span>
                          <Icon name="arrowRight" size={14} />
                        </button>
                      )}
                      {matches.length === 0 && !allowManualModel && (
                        <p className="reply-model-state">
                          {filter ? '没有匹配的模型' : '原生客户端没有返回可选模型'}
                        </p>
                      )}
                      {matches.length === 0 && allowManualModel && !search.trim() && (
                        <p className="reply-model-state">
                          {catalog.error
                            ? problem(catalog.error)
                            : '上游未返回模型列表，可直接输入模型 ID 后回车。'}
                        </p>
                      )}
                      {matches.map((model) => (
                        <button
                          type="button"
                          key={model.id}
                          aria-pressed={
                            selected?.id === model.id || (!selected && value?.model === model.id)
                          }
                          className="reply-option"
                          title={model.id}
                          onClick={() => {
                            if (value?.model === model.id) {
                              if (useProviderCatalog) setOpen(false);
                              return;
                            }
                            onChange({ model: model.id });
                            if (useProviderCatalog) setOpen(false);
                          }}
                        >
                          <span>{model.name}</span>
                          {(selected?.id === model.id ||
                            (!selected && value?.model === model.id)) && (
                            <Icon name="check" size={15} />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                  {!useProviderCatalog && (
                    <section className="reply-effort-list" aria-label="思考深度">
                      <div className="reply-effort-heading">思考深度</div>
                      {!canSelectEffort ? (
                        <p className="reply-model-state">由原生客户端管理。</p>
                      ) : !selected ? (
                        <p className="reply-model-state">
                          {canSelectModel
                            ? '选择模型后查看可用深度。'
                            : '当前模型没有报告可用深度。'}
                        </p>
                      ) : !selected.efforts.length ? (
                        <p className="reply-model-state">该模型没有可选的思考深度。</p>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="reply-option"
                            aria-pressed={!value?.effort}
                            onClick={() =>
                              onChange(value?.model ? { model: value.model } : undefined)
                            }
                          >
                            <span>
                              {inheritedEffort
                                ? `沿用会话设置 · ${effortNames[inheritedEffort] ?? inheritedEffort}`
                                : '沿用会话设置'}
                            </span>
                            {!value?.effort && <Icon name="check" size={15} />}
                          </button>
                          {selected.efforts.map((option) => (
                            <button
                              type="button"
                              className="reply-option"
                              key={option.id}
                              aria-pressed={value?.effort === option.id}
                              title={option.description || undefined}
                              onClick={() =>
                                onChange({
                                  ...(value?.model && { model: value.model }),
                                  effort: option.id,
                                })
                              }
                            >
                              <span>{effortNames[option.id] ?? option.id}</span>
                              {value?.effort === option.id && <Icon name="check" size={15} />}
                            </button>
                          ))}
                        </>
                      )}
                    </section>
                  )}
                </div>
              )}
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </>
  );
}
