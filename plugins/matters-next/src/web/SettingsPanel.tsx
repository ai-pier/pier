import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { findReplyModel } from '@ai-pier/core';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { formatError, type DispatchMode, type MatterSettings, type ReplyModels } from './api.ts';
import type { MattersWebStore } from './store.ts';

interface ProfileDraft {
  agent: string;
  model: string;
  effort: string;
}

type ModelCatalogState =
  | { status: 'loading' }
  | { status: 'ready'; catalog: ReplyModels }
  | { status: 'error'; message: string; unsupported: boolean };

const CUSTOM_MODEL_SENTINEL = '__custom_model__';

const EFFORT_LABELS_ZH: Record<string, string> = {
  none: '无',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
  ultra: '超高',
};

const EFFORT_LABELS_EN: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
};

function formatEffort(effort: string, isEn: boolean): string {
  const table = isEn ? EFFORT_LABELS_EN : EFFORT_LABELS_ZH;
  return table[effort] ?? effort;
}

function isUnsupportedCatalogError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'reply_settings_unavailable' || code === 'create_unavailable';
}

const MODES: Array<{ key: DispatchMode; zh: string; en: string; descZh: string; descEn: string }> =
  [
    {
      key: 'work',
      zh: '执行干活 (work)',
      en: 'Execution (work)',
      descZh: '可写修改代码与验证的正式干活对话',
      descEn: 'Writable implementation and verification tasks',
    },
    {
      key: 'review',
      zh: '只读审查 / 核查 (review)',
      en: 'Read-only review (review)',
      descZh: '只读审查代码、查事实或核对改动',
      descEn: 'Read-only code review and fact checking',
    },
    {
      key: 'plan',
      zh: '独立盲出方案 (plan)',
      en: 'Independent plan (plan)',
      descZh: '只读独立推导方案，不喂主控草稿',
      descEn: 'Read-only blind design from requirements and code baseline',
    },
  ];

function toDraft(settings: MatterSettings): Record<DispatchMode, ProfileDraft> {
  return {
    work: {
      agent: settings.dispatchProfiles.work?.agent ?? '',
      model: settings.dispatchProfiles.work?.model ?? '',
      effort: settings.dispatchProfiles.work?.effort ?? '',
    },
    review: {
      agent: settings.dispatchProfiles.review?.agent ?? '',
      model: settings.dispatchProfiles.review?.model ?? '',
      effort: settings.dispatchProfiles.review?.effort ?? '',
    },
    plan: {
      agent: settings.dispatchProfiles.plan?.agent ?? '',
      model: settings.dispatchProfiles.plan?.model ?? '',
      effort: settings.dispatchProfiles.plan?.effort ?? '',
    },
  };
}

function cleanProfile(draft: ProfileDraft) {
  const agent = draft.agent.trim();
  const model = draft.model.trim();
  const effort = draft.effort.trim();
  if (!agent && !model && !effort) return undefined;
  return {
    ...(agent && { agent }),
    ...(model && { model }),
    ...(effort && { effort }),
  };
}

export function PluginSettingsSlot({ store, isEn }: { store: MattersWebStore; isEn: boolean }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const runtimes = store.host.getState().runtimes;

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [autoGroupEnabled, setAutoGroupEnabled] = useState(snap.settings?.autoGroupEnabled ?? true);
  const [granularity, setGranularity] = useState<'project' | 'requirement'>(
    snap.settings?.autoGroupGranularity ?? 'project',
  );
  const [profiles, setProfiles] = useState<Record<DispatchMode, ProfileDraft>>(() =>
    toDraft(
      snap.settings ?? {
        autoGroupEnabled: true,
        autoGroupGranularity: 'project',
        dispatchProfiles: {},
      },
    ),
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [error, setError] = useState('');
  const [catalogs, setCatalogs] = useState<Record<string, ModelCatalogState>>({});
  const [customModelModes, setCustomModelModes] = useState<Partial<Record<DispatchMode, boolean>>>(
    {},
  );
  const inflightRef = useRef(new Map<string, AbortController>());

  const fetchCatalog = useCallback(
    (agent: string) => {
      const existing = inflightRef.current.get(agent);
      existing?.abort();
      const controller = new AbortController();
      inflightRef.current.set(agent, controller);
      setCatalogs((map) => ({ ...map, [agent]: { status: 'loading' } }));
      void store.api
        .createModels(agent, controller.signal)
        .then((catalog) => {
          if (controller.signal.aborted) return;
          inflightRef.current.delete(agent);
          setCatalogs((map) => ({ ...map, [agent]: { status: 'ready', catalog } }));
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          inflightRef.current.delete(agent);
          setCatalogs((map) => ({
            ...map,
            [agent]: {
              status: 'error',
              message: formatError(err, isEn),
              unsupported: isUnsupportedCatalogError(err),
            },
          }));
        });
    },
    [store, isEn],
  );

  useEffect(() => {
    return () => {
      for (const controller of inflightRef.current.values()) controller.abort();
      inflightRef.current.clear();
    };
  }, [store]);

  useEffect(() => {
    if (loading || loadFailed) return;
    const needed = [...new Set(MODES.map((m) => profiles[m.key].agent).filter(Boolean))];
    if (!needed.length) return;
    const runtimeMap = new Map(runtimes.map((r) => [r.id, r]));
    for (const agent of needed) {
      if (catalogs[agent] || inflightRef.current.has(agent)) continue;
      const rt = runtimeMap.get(agent);
      if (runtimes.length > 0 && (!rt || !rt.canCreate)) {
        setCatalogs((map) =>
          map[agent]
            ? map
            : {
                ...map,
                [agent]: {
                  status: 'error',
                  message: isEn
                    ? 'Runtime does not support creating sessions.'
                    : '当前运行时不可用或不支持新建会话。',
                  unsupported: true,
                },
              },
        );
        continue;
      }
      fetchCatalog(agent);
    }
  }, [loading, loadFailed, profiles, runtimes, catalogs, fetchCatalog, isEn]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadFailed(false);
    setError('');
    void store
      .loadSettingsStrict()
      .then((loaded) => {
        if (!alive) return;
        setAutoGroupEnabled(loaded.autoGroupEnabled);
        setGranularity(loaded.autoGroupGranularity);
        setProfiles(toDraft(loaded));
      })
      .catch((err) => {
        if (!alive) return;
        setLoadFailed(true);
        setError(formatError(err, isEn));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [store, isEn, reloadTick]);

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    setSavedNotice('');
    try {
      const work = cleanProfile(profiles.work);
      const review = cleanProfile(profiles.review);
      const plan = cleanProfile(profiles.plan);
      const saved = await store.saveSettings({
        autoGroupEnabled,
        autoGroupGranularity: granularity,
        dispatchProfiles: {
          ...(work && { work }),
          ...(review && { review }),
          ...(plan && { plan }),
        },
      });
      setAutoGroupEnabled(saved.autoGroupEnabled);
      setGranularity(saved.autoGroupGranularity);
      setProfiles(toDraft(saved));
      setSavedNotice(isEn ? 'Settings saved.' : '配置已保存。');
    } catch (err) {
      setError(formatError(err, isEn));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="mn-settings" role="status">
        {isEn ? 'Loading settings…' : '正在加载配置…'}
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="mn-settings" data-testid="mn-settings-panel">
        <p className="mn-alert" role="alert">
          {error || (isEn ? 'Unable to load settings.' : '无法读取配置，请重试。')}
        </p>
        <div>
          <button
            type="button"
            className="mn-btn"
            onClick={() => setReloadTick((prev) => prev + 1)}
          >
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="mn-settings"
      data-testid="mn-settings-panel"
      onSubmit={(e) => void handleSave(e)}
    >
      <section className="mn-settings-card">
        <div className="mn-settings-row">
          <div>
            <strong>{isEn ? 'Automatic grouping' : '自动归组总开关'}</strong>
            <p className="mn-muted">
              {isEn
                ? 'Group tasks in new local chats started on the web. Turning this off keeps existing matters and delegations intact.'
                : '从网页新建本机会话时自动归组任务。关闭后，已有事项与托管保持不变。'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoGroupEnabled}
            aria-label={isEn ? 'Automatic grouping' : '自动归组总开关'}
            data-testid="mn-setting-auto-group"
            className="mn-switch"
            onClick={() => {
              setAutoGroupEnabled((prev) => !prev);
              setSavedNotice('');
            }}
          >
            <span className="mn-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <div className="mn-settings-divider" />

        <div className="mn-settings-block">
          <strong>{isEn ? 'Grouping granularity' : '自动归组粒度'}</strong>
          <p className="mn-muted">
            {isEn
              ? 'Changes apply only to newly created chats and will not reorganize existing matters.'
              : '切换粒度仅对之后新开的对话生效，不会重拆或合并已经建好的老事项。'}
          </p>
          <div
            className="mn-choice-grid"
            role="radiogroup"
            data-testid="mn-setting-granularity"
            aria-label={isEn ? 'Grouping granularity' : '自动归组粒度'}
          >
            <label className={'mn-choice-card' + (granularity === 'project' ? ' is-selected' : '')}>
              <input
                type="radio"
                name="mn-granularity"
                value="project"
                checked={granularity === 'project'}
                onChange={() => {
                  setGranularity('project');
                  setSavedNotice('');
                }}
              />
              <strong>{isEn ? 'By project (default)' : '按项目聚合（默认）'}</strong>
              <small>
                {isEn
                  ? 'Parallel goals in the same project share one matter, memory, and conflict visibility.'
                  : '同一项目的并行需求各自开并列主控，共享项目记忆并互相看见在办任务。'}
              </small>
            </label>

            <label
              className={'mn-choice-card' + (granularity === 'requirement' ? ' is-selected' : '')}
            >
              <input
                type="radio"
                name="mn-granularity"
                value="requirement"
                checked={granularity === 'requirement'}
                onChange={() => {
                  setGranularity('requirement');
                  setSavedNotice('');
                }}
              />
              <strong>{isEn ? 'By requirement' : '按独立需求拆分'}</strong>
              <small>
                {isEn
                  ? 'Create a separate matter for each independent requirement.'
                  : '每个独立需求各自建立单独事项。'}
              </small>
            </label>
          </div>
        </div>
      </section>

      <section className="mn-settings-card">
        <div className="mn-settings-block">
          <strong>
            {isEn ? 'Heterogeneous dispatch preferences (optional)' : '派活异构模型偏好（可选）'}
          </strong>
          <p className="mn-muted">
            {isEn
              ? 'Leave blank to inherit the lead session runtime and model.'
              : '按派发模式指定默认运行时、模型与思考深度；留空即继承当前主控，零配置门槛。'}
          </p>
        </div>

        <div className="mn-profiles-grid">
          {MODES.map((item) => {
            const draft = profiles[item.key];
            const runtimeById = new Map(runtimes.map((r) => [r.id, r]));
            const creatableRuntimes = runtimes.filter((r) => r.canCreate);
            const creatableIds = new Set(creatableRuntimes.map((r) => r.id));
            const catalogState = draft.agent ? catalogs[draft.agent] : undefined;
            const catalog = catalogState?.status === 'ready' ? catalogState.catalog : undefined;
            const catalogLoading = Boolean(
              draft.agent && (!catalogState || catalogState.status === 'loading'),
            );
            const catalogUnsupported = Boolean(
              draft.agent && catalogState?.status === 'error' && catalogState.unsupported,
            );
            const modelManaged = catalog?.controls?.model === false || catalogUnsupported;
            const effortManaged = catalog?.controls?.effort === false || catalogUnsupported;
            const hasModelList = Boolean(catalog && !modelManaged && catalog.models.length > 0);
            const isCustomModel = Boolean(hasModelList && customModelModes[item.key]);
            const transientFallback = Boolean(
              draft.agent &&
              !catalogLoading &&
              !catalogUnsupported &&
              (catalogState?.status === 'error' ||
                (catalog && !modelManaged && catalog.models.length === 0)),
            );

            const selectedModel = catalog
              ? draft.model
                ? findReplyModel(catalog.models, draft.model)
                : modelManaged
                  ? findReplyModel(catalog.models, catalog.current?.model)
                  : undefined
              : undefined;
            const draftModelInList = Boolean(
              catalog && draft.model && catalog.models.some((m) => m.id === draft.model),
            );
            const draftEffortInList = Boolean(
              selectedModel &&
              draft.effort &&
              selectedModel.efforts.some((opt) => opt.id === draft.effort),
            );

            const defaultInheritLabel = isEn ? 'Default / inherit lead' : '跟随默认 / 继承主控';

            const updateProfile = (patch: Partial<ProfileDraft>) => {
              setProfiles((prev) => ({
                ...prev,
                [item.key]: { ...prev[item.key], ...patch },
              }));
              setSavedNotice('');
            };

            const setCustomMode = (enabled: boolean) => {
              setCustomModelModes((prev) => ({ ...prev, [item.key]: enabled }));
            };

            const handleAgentChange = (agent: string) => {
              setCustomMode(false);
              updateProfile({ agent, model: '', effort: '' });
            };

            const handleModelChange = (model: string) => {
              if (model === CUSTOM_MODEL_SENTINEL) {
                const keepUnlisted = Boolean(draft.model && !selectedModel);
                setCustomMode(true);
                if (!keepUnlisted) updateProfile({ model: '', effort: '' });
                return;
              }
              if (!model) {
                updateProfile({ model: '', effort: '' });
                return;
              }
              if (catalog) {
                const nextEntry = findReplyModel(catalog.models, model);
                const keepEffort = Boolean(
                  draft.effort && nextEntry?.efforts.some((opt) => opt.id === draft.effort),
                );
                updateProfile({ model, effort: keepEffort ? draft.effort : '' });
                return;
              }
              updateProfile({ model });
            };

            const modelFieldId = `mn-profile-${item.key}-model`;
            const effortFieldId = `mn-profile-${item.key}-effort`;

            const renderModelControl = () => {
              const testId = `mn-profile-${item.key}-model`;
              const loc = isEn ? 'en' : 'zh';
              if (!draft.agent) {
                return (
                  <PierSelect
                    id={modelFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Model' : '模型'}
                    title={isEn ? 'Model' : '选择模型'}
                    value={draft.model}
                    disabled={!draft.model}
                    options={[
                      { value: '', label: isEn ? 'Inherit lead' : '随主控继承' },
                      ...(draft.model
                        ? [
                            {
                              value: draft.model,
                              label: `${draft.model}${isEn ? ' (saved)' : '（当前配置）'}`,
                            },
                          ]
                        : []),
                    ]}
                    onChange={handleModelChange}
                  />
                );
              }
              if (catalogLoading) {
                return (
                  <PierSelect
                    id={modelFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Model' : '模型'}
                    title={isEn ? 'Model' : '选择模型'}
                    value={draft.model}
                    disabled
                    options={[
                      ...(draft.model ? [{ value: draft.model, label: draft.model }] : []),
                      { value: '', label: isEn ? 'Loading models…' : '正在读取模型…' },
                    ]}
                  />
                );
              }
              if (modelManaged) {
                return (
                  <PierSelect
                    id={modelFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Model' : '模型'}
                    title={isEn ? 'Model' : '选择模型'}
                    value={draft.model}
                    disabled={!draft.model}
                    options={[
                      { value: '', label: isEn ? 'Managed by runtime' : '由原生客户端管理' },
                      ...(draft.model
                        ? [
                            {
                              value: draft.model,
                              label: `${draft.model}${isEn ? ' (saved)' : '（当前配置）'}`,
                            },
                          ]
                        : []),
                    ]}
                    onChange={(next) => updateProfile({ model: next })}
                  />
                );
              }
              if (isCustomModel) {
                return (
                  <input
                    id={modelFieldId}
                    type="text"
                    data-testid={testId}
                    value={draft.model}
                    placeholder={
                      isEn ? 'Enter model ID (e.g. proxy model)' : '输入模型 ID（如代理专属模型）'
                    }
                    onChange={(e) => updateProfile({ model: e.target.value })}
                  />
                );
              }
              if (hasModelList && catalog) {
                const aliasMatch =
                  draft.model && !draftModelInList
                    ? findReplyModel(catalog.models, draft.model)
                    : undefined;
                return (
                  <PierSelect
                    id={modelFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Model' : '模型'}
                    title={isEn ? 'Model' : '选择模型'}
                    value={draft.model}
                    options={[
                      { value: '', label: defaultInheritLabel },
                      ...catalog.models.map((m) => ({
                        value: m.id,
                        label: m.name || m.id,
                      })),
                      ...(draft.model && !draftModelInList
                        ? [
                            {
                              value: draft.model,
                              label: aliasMatch
                                ? `${aliasMatch.name || aliasMatch.id} (${draft.model})`
                                : isEn
                                  ? `${draft.model} (custom)`
                                  : `${draft.model}（自定义）`,
                            },
                          ]
                        : []),
                      {
                        value: CUSTOM_MODEL_SENTINEL,
                        label: isEn ? 'Custom model ID…' : '其他模型（手动输入）…',
                      },
                    ]}
                    onChange={handleModelChange}
                  />
                );
              }
              return (
                <input
                  id={modelFieldId}
                  type="text"
                  data-testid={testId}
                  value={draft.model}
                  placeholder={isEn ? 'Default / inherit lead' : '留空跟随默认或继承主控'}
                  onChange={(e) => updateProfile({ model: e.target.value })}
                />
              );
            };

            const renderEffortControl = () => {
              const testId = `mn-profile-${item.key}-effort`;
              const loc = isEn ? 'en' : 'zh';
              if (!draft.agent) {
                return (
                  <PierSelect
                    id={effortFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Effort' : '思考深度'}
                    title={isEn ? 'Effort' : '选择思考深度'}
                    value={draft.effort}
                    disabled={!draft.effort}
                    options={[
                      { value: '', label: isEn ? 'Inherit lead' : '随主控继承' },
                      ...(draft.effort
                        ? [
                            {
                              value: draft.effort,
                              label: `${formatEffort(draft.effort, isEn)}${isEn ? ' (saved)' : '（当前配置）'}`,
                            },
                          ]
                        : []),
                    ]}
                    onChange={(next) => updateProfile({ effort: next })}
                  />
                );
              }
              if (catalogLoading) {
                return (
                  <PierSelect
                    id={effortFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Effort' : '思考深度'}
                    title={isEn ? 'Effort' : '选择思考深度'}
                    value={draft.effort}
                    disabled
                    options={[
                      ...(draft.effort
                        ? [{ value: draft.effort, label: formatEffort(draft.effort, isEn) }]
                        : []),
                      { value: '', label: isEn ? 'Waiting for models…' : '等待模型列表…' },
                    ]}
                  />
                );
              }
              if (effortManaged) {
                return (
                  <PierSelect
                    id={effortFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Effort' : '思考深度'}
                    title={isEn ? 'Effort' : '选择思考深度'}
                    value={draft.effort}
                    disabled={!draft.effort}
                    options={[
                      { value: '', label: isEn ? 'Managed by runtime' : '由原生客户端管理' },
                      ...(draft.effort
                        ? [
                            {
                              value: draft.effort,
                              label: `${formatEffort(draft.effort, isEn)}${isEn ? ' (saved)' : '（当前配置）'}`,
                            },
                          ]
                        : []),
                    ]}
                    onChange={(next) => updateProfile({ effort: next })}
                  />
                );
              }
              if (transientFallback || isCustomModel) {
                return (
                  <input
                    id={effortFieldId}
                    type="text"
                    data-testid={testId}
                    value={draft.effort}
                    placeholder={isEn ? 'e.g. high' : '例如 high / medium'}
                    onChange={(e) => updateProfile({ effort: e.target.value })}
                  />
                );
              }
              if (catalog && !modelManaged && !draft.model) {
                return (
                  <PierSelect
                    id={effortFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Effort' : '思考深度'}
                    title={isEn ? 'Effort' : '选择思考深度'}
                    value={draft.effort}
                    disabled={!draft.effort}
                    options={[
                      { value: '', label: isEn ? 'Select a model first' : '先选择模型' },
                      ...(draft.effort
                        ? [
                            {
                              value: draft.effort,
                              label: `${formatEffort(draft.effort, isEn)}${isEn ? ' (saved)' : '（当前配置）'}`,
                            },
                          ]
                        : []),
                    ]}
                    onChange={(next) => updateProfile({ effort: next })}
                  />
                );
              }
              if (catalog && draft.model && !selectedModel) {
                return (
                  <input
                    id={effortFieldId}
                    type="text"
                    data-testid={testId}
                    value={draft.effort}
                    placeholder={isEn ? 'e.g. high' : '例如 high / medium'}
                    onChange={(e) => updateProfile({ effort: e.target.value })}
                  />
                );
              }
              if (!selectedModel || selectedModel.efforts.length === 0) {
                return (
                  <PierSelect
                    id={effortFieldId}
                    testId={testId}
                    locale={loc}
                    ariaLabel={isEn ? 'Effort' : '思考深度'}
                    title={isEn ? 'Effort' : '选择思考深度'}
                    value={draft.effort}
                    disabled={!draft.effort}
                    options={[
                      { value: '', label: isEn ? 'Not supported by model' : '该模型不支持调整' },
                      ...(draft.effort
                        ? [
                            {
                              value: draft.effort,
                              label: `${formatEffort(draft.effort, isEn)}${isEn ? ' (unsupported)' : '（当前模型不支持）'}`,
                            },
                          ]
                        : []),
                    ]}
                    onChange={(next) => updateProfile({ effort: next })}
                  />
                );
              }
              return (
                <PierSelect
                  id={effortFieldId}
                  testId={testId}
                  locale={loc}
                  ariaLabel={isEn ? 'Effort' : '思考深度'}
                  title={isEn ? 'Effort' : '选择思考深度'}
                  value={draft.effort}
                  options={[
                    { value: '', label: defaultInheritLabel },
                    ...selectedModel.efforts.map((opt) => ({
                      value: opt.id,
                      label: formatEffort(opt.id, isEn),
                    })),
                    ...(draft.effort && !draftEffortInList
                      ? [
                          {
                            value: draft.effort,
                            label: `${formatEffort(draft.effort, isEn)}${isEn ? ' (not in list)' : '（未在列表中）'}`,
                          },
                        ]
                      : []),
                  ]}
                  onChange={(next) => updateProfile({ effort: next })}
                />
              );
            };

            const fallbackHint = catalogUnsupported
              ? isEn
                ? 'Model and effort settings are managed by this runtime; leave blank.'
                : '当前运行时由原生客户端管理模型与思考深度，留空即可。'
              : transientFallback
                ? catalogState?.status === 'error'
                  ? isEn
                    ? `Could not load models (${catalogState.message}); manual input enabled.`
                    : `未能读取模型列表（${catalogState.message}），已切换为手动输入。`
                  : isEn
                    ? 'No models were returned; leave blank or enter values manually.'
                    : '当前运行时返回了空的模型列表，可留空或手动填写。'
                : '';
            const canRetryCatalog = transientFallback;
            const fallbackRuntimeLabel = draft.agent
              ? (runtimeById.get(draft.agent)?.label ?? draft.agent)
              : '';

            return (
              <div
                key={item.key}
                className="mn-profile-card"
                data-testid={`mn-profile-${item.key}`}
              >
                <div className="mn-profile-head">
                  <strong>{isEn ? item.en : item.zh}</strong>
                  <small>{isEn ? item.descEn : item.descZh}</small>
                </div>
                <div className="mn-profile-fields">
                  <label className="mn-field">
                    <span>{isEn ? 'Runtime' : '运行时'}</span>
                    <PierSelect
                      ariaLabel={isEn ? 'Runtime' : '运行时'}
                      title={isEn ? 'Runtime' : '选择运行时'}
                      testId={`mn-profile-${item.key}-agent`}
                      locale={isEn ? 'en' : 'zh'}
                      value={draft.agent}
                      options={[
                        { value: '', label: isEn ? 'Inherit lead' : '继承主控' },
                        ...creatableRuntimes.map((rt) => ({
                          value: rt.id,
                          label: rt.label,
                        })),
                        ...(draft.agent && !creatableIds.has(draft.agent)
                          ? [{ value: draft.agent, label: fallbackRuntimeLabel }]
                          : []),
                      ]}
                      onChange={handleAgentChange}
                    />
                  </label>
                  <span className="mn-cascade-arrow" aria-hidden="true">
                    ›
                  </span>
                  <div className="mn-field">
                    <div className="mn-field-head">
                      <label htmlFor={modelFieldId}>{isEn ? 'Model' : '模型'}</label>
                      {isCustomModel && (
                        <button
                          type="button"
                          className="mn-inline-link"
                          data-testid={`mn-profile-${item.key}-use-list`}
                          onClick={() => setCustomMode(false)}
                        >
                          {isEn ? 'Use list' : '返回列表'}
                        </button>
                      )}
                    </div>
                    {renderModelControl()}
                  </div>
                  <span className="mn-cascade-arrow" aria-hidden="true">
                    ›
                  </span>
                  <div className="mn-field">
                    <div className="mn-field-head">
                      <label htmlFor={effortFieldId}>{isEn ? 'Effort' : '思考深度'}</label>
                    </div>
                    {renderEffortControl()}
                  </div>
                </div>
                {fallbackHint && (
                  <div className="mn-profile-hint" data-testid={`mn-profile-${item.key}-hint`}>
                    <span>{fallbackHint}</span>
                    {canRetryCatalog && (
                      <button
                        type="button"
                        className="mn-inline-link"
                        data-testid={`mn-profile-${item.key}-retry`}
                        onClick={() => fetchCatalog(draft.agent)}
                      >
                        {isEn ? 'Retry' : '重试'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {error && (
        <p className="mn-alert" role="alert">
          {error}
        </p>
      )}
      {savedNotice && (
        <p className="mn-status-ok" role="status" data-testid="mn-settings-saved">
          {savedNotice}
        </p>
      )}

      <div className="mn-settings-footer">
        <button
          type="submit"
          className="mn-btn is-primary"
          data-testid="mn-settings-save"
          disabled={saving}
        >
          {saving ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save settings' : '保存配置'}
        </button>
      </div>
    </form>
  );
}
