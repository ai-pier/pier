import { useEffect, useRef, useState } from 'react';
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
import { findReplyModel, nativeProviderId, type Agent, type ReplySettings } from '@ai-pier/core';
import { shouldAutoFocusInput } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { AgentLogo } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';
import { useModelCatalog } from './model-catalog-cache.ts';
import { ModelCatalogRefresh } from './ModelCatalogRefresh.tsx';
import { problem } from './environment.ts';
import {
  formatEffortName,
  resolveCatalogEffortState,
  resolveEffortForModelChange,
  sanitizeModelSettingsForCatalog,
} from './execution-labels.ts';
import { useLocale } from './i18n.tsx';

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
  const { isEn } = useLocale();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const modelList = useRef<HTMLDivElement>(null);
  const useProviderCatalog = !!providerId && providerId !== nativeProviderId;
  const catalog = useModelCatalog(
    { client, deviceId, agent, providerId, sessionId: id, cwd, proxy: useProviderCatalog },
    configurable && !disabled,
    open,
  );
  const data = catalog.data;
  const canSelectModel = configurable && data?.controls?.model !== false;
  const models = data?.models ?? [];
  const selection = current ?? data?.current;
  const nativeModel = selection?.model ?? providerDefaultModel;
  const nativeEffort = selection?.effort;
  const modelId = value?.model ?? nativeModel;
  const defaultCatalogModel = models.find((m) => m.isDefault);
  const selected =
    findReplyModel(models, modelId) ?? (useProviderCatalog ? defaultCatalogModel : undefined);
  const implicitDefaultModelId = !modelId && useProviderCatalog ? selected?.id : undefined;
  const showLastUsed = !value && !current?.model && !providerDefaultModel && !!lastReplyModel;
  const visibleModelId = showLastUsed ? lastReplyModel : (modelId ?? implicitDefaultModelId);
  const label =
    findReplyModel(models, visibleModelId)?.name ??
    (visibleModelId === 'default' ? '默认模型' : visibleModelId);
  const tooltip = showLastUsed ? `上次使用的模型 · ${lastReplyModel}` : label;
  const { canSelectEffort, inheritedEffort, effort } = resolveCatalogEffortState({
    configurable,
    disabled,
    isProxy: useProviderCatalog,
    catalog: data,
    selectedModel: selected,
    explicitModel: value?.model,
    explicitEffort: value?.effort,
    nativeEffort,
    showLastUsed,
  });
  useEffect(() => {
    if (!data || !catalog.isLiveData || !value?.effort) return;
    const sanitized = sanitizeModelSettingsForCatalog({
      catalog: data,
      isProxy: useProviderCatalog,
      selectedModel: selected,
      value,
    });
    if (sanitized?.effort !== value.effort) {
      onChange(sanitized);
    }
  }, [data, catalog.isLiveData, useProviderCatalog, selected, value, onChange]);
  const showEffortColumn = !useProviderCatalog || canSelectEffort;
  const interactive = canSelectModel || canSelectEffort || (useProviderCatalog && allowManualModel);
  const canOpen = interactive || (configurable && !!value);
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
      {effort && <span className="reply-effort-label">{formatEffortName(effort, isEn)}</span>}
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
        {...getReferenceProps({
          'aria-label': '模型与思考深度',
          title: tooltip,
          onFocus: catalog.prefetch,
          onMouseEnter: catalog.prefetch,
        })}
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
            initialFocus={canSelectModel && shouldAutoFocusInput() ? searchInput : -1}
          >
            <div
              ref={refs.setFloating}
              className={'reply-model-panel' + (showEffortColumn ? '' : ' is-single-column')}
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
                  {catalog.enabled && (
                    <ModelCatalogRefresh
                      refresh={catalog.refresh}
                      refreshing={catalog.refreshing}
                    />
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
              {!!catalog.refreshError && (
                <p className="reply-model-state" role="alert">
                  {problem(catalog.refreshError)}
                </p>
              )}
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
                    (!showEffortColumn ? ' is-model-only' : '')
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
                            const nextEffort = resolveEffortForModelChange(value?.effort, model);
                            const shouldClose = useProviderCatalog && model.efforts.length === 0;
                            if (value?.model === model.id && value?.effort === nextEffort) {
                              if (shouldClose) setOpen(false);
                              return;
                            }
                            onChange({
                              model: model.id,
                              ...(nextEffort && { effort: nextEffort }),
                            });
                            if (shouldClose) setOpen(false);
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
                  {showEffortColumn && (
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
                                ? `${useProviderCatalog || !id ? (isEn ? 'Default' : '默认') : isEn ? 'Session default' : '沿用会话设置'} · ${formatEffortName(inheritedEffort, isEn)}`
                                : useProviderCatalog || !id
                                  ? isEn
                                    ? 'Default'
                                    : '默认'
                                  : isEn
                                    ? 'Session default'
                                    : '沿用会话设置'}
                            </span>
                            {!value?.effort && <Icon name="check" size={15} />}
                          </button>
                          {selected.efforts.map((option) => {
                            const nextModel = value?.model ?? implicitDefaultModelId;
                            return (
                              <button
                                type="button"
                                className="reply-option"
                                key={option.id}
                                aria-pressed={value?.effort === option.id}
                                title={option.description || undefined}
                                onClick={() =>
                                  onChange({
                                    ...(nextModel && { model: nextModel }),
                                    effort: option.id,
                                  })
                                }
                              >
                                <span>{formatEffortName(option.id, isEn)}</span>
                                {value?.effort === option.id && <Icon name="check" size={15} />}
                              </button>
                            );
                          })}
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
