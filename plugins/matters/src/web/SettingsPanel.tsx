import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  PierWebSlotContexts,
  PluginExecutionPickerHandle,
  PluginExecutionPickerOptions,
  PluginExecutionPickerValue,
} from '@ai-pier/core/plugin';
import { rolePromptMaxLength, type MatterSettings, type ProfileRole } from '../model.ts';
import type { MattersClient } from '../client.ts';
import { sameProfile } from './preset-ui.ts';
import { roles as ROLE_PROMPT_ITEMS } from './dispatch-roles.ts';
import { DispatchPresets } from './DispatchPresets.tsx';
import { Icon } from './Icon.tsx';
import {
  readParallelTreeEnabled,
  subscribeParallelTreeEnabled,
  writeParallelTreeEnabled,
} from './sidebar-storage.ts';

type SaveTarget = 'autoGroupEnabled' | 'autoWorktreeEnabled' | 'adjustments';
type MatterDispatchProfile = NonNullable<MatterSettings['dispatchProfiles']['work']>;

function MountedExecutionPicker({
  mountExecutionPicker,
  options,
}: {
  mountExecutionPicker: NonNullable<PierWebSlotContexts['settings.plugin']['mountExecutionPicker']>;
  options: PluginExecutionPickerOptions;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<PluginExecutionPickerHandle | null>(null);
  const latestRef = useRef(options);
  latestRef.current = options;

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const handle = mountExecutionPicker(el, latestRef.current);
    handleRef.current = handle;
    return () => {
      handle.dispose();
      handleRef.current = null;
    };
  }, [mountExecutionPicker]);

  useLayoutEffect(() => {
    handleRef.current?.update(options);
  }, [
    options.value?.agent,
    options.value?.provider,
    options.value?.model,
    options.value?.effort,
    options.disabled,
    options.placeholder,
    options.clearLabel,
    options.testId,
    options.onChange,
  ]);

  return <div ref={hostRef} className="matter-settings-picker-host" />;
}

function cleanProfile(v?: PluginExecutionPickerValue): MatterDispatchProfile | undefined {
  if (!v) return undefined;
  const next: MatterDispatchProfile = {
    ...(v.agent?.trim() && { agent: v.agent.trim() }),
    ...(v.provider?.trim() && { provider: v.provider.trim() }),
    ...(v.model?.trim() && { model: v.model.trim() }),
    ...(v.effort?.trim() && { effort: v.effort.trim() }),
  };
  return Object.keys(next).length ? next : undefined;
}

function isForbiddenError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: unknown; code?: unknown; message?: unknown };
  if (candidate.status === 403 || candidate.code === 'forbidden') return true;
  if (typeof candidate.message === 'string' && /403|forbidden|仅管理员/i.test(candidate.message)) {
    return true;
  }
  return false;
}

function SidebarDisplaySettingsCard({
  isEn,
  onPreferenceChange,
}: {
  isEn: boolean;
  onPreferenceChange?: () => void;
}) {
  const [parallelTree, setParallelTree] = useState<boolean>(() => readParallelTreeEnabled());

  useEffect(
    () => subscribeParallelTreeEnabled(() => setParallelTree(readParallelTreeEnabled())),
    [],
  );

  function toggleParallelTree() {
    const next = !parallelTree;
    setParallelTree(next);
    writeParallelTreeEnabled(next);
    onPreferenceChange?.();
  }

  return (
    <section className="matter-settings-card" data-testid="matters-sidebar-display-card">
      <div className="matter-settings-switch-row">
        <div className="matter-settings-copy">
          <strong>{isEn ? 'Parallel matters tree view' : '并行事项层级树'}</strong>
          <p>
            {isEn
              ? 'Expand multiple matters, sub-matters and sessions together in the sidebar.'
              : '在侧栏同时展开多个事项、子事项和会话。关闭后一次聚焦一个事项。'}
          </p>
          <p className="matter-settings-note">
            {isEn ? 'This browser only · Takes effect immediately' : '仅此浏览器 · 即时生效'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          className="settings-switch matter-settings-switch"
          data-testid="matters-sidebar-parallel-tree"
          aria-checked={parallelTree}
          aria-label={isEn ? 'Parallel matters tree view' : '并行事项层级树'}
          onClick={toggleParallelTree}
        >
          <span className="settings-switch-thumb matter-settings-switch-thumb" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

export function SettingsPanel({
  client,
  context,
  refreshWorkspaceNow,
  onPreferenceChange,
  devices,
}: {
  devices?: import('@ai-pier/core/plugin').PierWebState['devices'];
  client: MattersClient;
  context: PierWebSlotContexts['settings.plugin'];
  refreshWorkspaceNow(): Promise<void>;
  onPreferenceChange?: () => void;
}) {
  const { isEn, mountExecutionPicker } = context;
  const [savedState, setSavedState] = useState<MatterSettings>();
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [manualRevision, setManualRevision] = useState(0);
  const [savingKey, setSavingKey] = useState<SaveTarget>();
  const saving = !!savingKey;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<SaveTarget>();
  const [expanded, setExpanded] = useState(false);
  const [openPrompt, setOpenPrompt] = useState<ProfileRole>();
  const [defaultRolePrompts, setDefaultRolePrompts] = useState<MatterSettings['rolePrompts']>({});
  const [profiles, setProfiles] = useState<MatterSettings['dispatchProfiles']>({});
  const [prompts, setPrompts] = useState<MatterSettings['rolePrompts']>({});

  useEffect(() => {
    let active = true;
    setLoading(true);
    setSavedState(undefined);
    setNotice(undefined);
    setForbidden(false);
    setError('');
    client
      .getSettings()
      .then(({ defaultRolePrompts, ...settings }) => {
        if (!active) return;
        setSavedState(settings);
        setProfiles(settings.dispatchProfiles);
        setPrompts(settings.rolePrompts);
        setDefaultRolePrompts(defaultRolePrompts);
      })
      .catch((err) => {
        if (!active) return;
        if (isForbiddenError(err)) {
          setForbidden(true);
          return;
        }
        setError(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to load Matters settings.'
              : '读取事项设置失败。',
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, isEn, reloadNonce]);

  async function save(key: SaveTarget) {
    if (!savedState || saving) return;
    setSavingKey(key);
    setError('');
    setNotice(undefined);
    const patch =
      key === 'adjustments'
        ? {
            dispatchProfiles: Object.fromEntries(
              ROLE_PROMPT_ITEMS.map(({ key }) => [key, profiles[key] ?? {}]),
            ),
            rolePrompts: Object.fromEntries(
              ROLE_PROMPT_ITEMS.map(({ key }) => [key, prompts[key]?.trim() ?? '']),
            ),
          }
        : { [key]: !savedState[key] };
    try {
      const saved = await client.updateSettings({ expectedSettings: savedState, ...patch });
      setSavedState(saved);
      if (key === 'adjustments') {
        setProfiles(saved.dispatchProfiles);
        setPrompts(saved.rolePrompts);
      }
      setManualRevision((n) => n + 1);
      void refreshWorkspaceNow();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Save failed. Please retry.'
            : '保存失败，请重试。',
      );
    } finally {
      setNotice(key);
      setSavingKey(undefined);
    }
  }

  function feedback(key: SaveTarget) {
    if (savingKey === key)
      return (
        <span role="status" className="matter-settings-note">
          {isEn ? 'Saving…' : '正在保存…'}
        </span>
      );
    if (notice !== key) return null;
    return error ? (
      <div role="alert" className="matter-intake-error" data-testid="matters-settings-error">
        {error}{' '}
        <button
          type="button"
          className="matter-intake-btn"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          {isEn ? 'Reload saved settings' : '重新加载已保存设置'}
        </button>
      </div>
    ) : (
      <span className="matter-settings-saved" role="status" data-testid={`matters-${key}-saved`}>
        {isEn ? 'Saved' : '已保存'}
      </span>
    );
  }

  if (loading) {
    return (
      <div className="matter-settings" data-testid="matters-settings-panel">
        <SidebarDisplaySettingsCard isEn={isEn} onPreferenceChange={onPreferenceChange} />
        <div role="status" className="matter-settings-note">
          {isEn ? 'Loading Matters settings…' : '正在加载事项设置…'}
        </div>
      </div>
    );
  }

  if (!savedState) {
    return (
      <div className="matter-settings" data-testid="matters-settings-panel">
        <SidebarDisplaySettingsCard isEn={isEn} onPreferenceChange={onPreferenceChange} />
        {!forbidden && (
          <section className="matter-settings-card">
            <div className="matter-settings-copy">
              <strong>{isEn ? 'Unable to load Matters settings' : '暂时无法加载事项设置'}</strong>
              <p className="matter-intake-error" role="alert" data-testid="matters-settings-error">
                {error ||
                  (isEn
                    ? 'Please retry before making changes.'
                    : '请先重试加载后再修改，避免覆盖已有配置。')}
              </p>
            </div>
            <div className="matter-settings-footer">
              <button
                type="button"
                className="btn primary"
                data-testid="matters-settings-retry"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                {isEn ? 'Retry loading' : '重试加载'}
              </button>
            </div>
          </section>
        )}
      </div>
    );
  }

  const profilesDirty = ROLE_PROMPT_ITEMS.some(
    ({ key }) => !sameProfile(profiles[key], savedState.dispatchProfiles[key]),
  );
  const promptsDirty = ROLE_PROMPT_ITEMS.some(
    ({ key }) => (prompts[key]?.trim() ?? '') !== (savedState.rolePrompts[key] ?? ''),
  );
  const customPromptCount = ROLE_PROMPT_ITEMS.filter(({ key }) => prompts[key]?.trim()).length;
  const manual = Object.keys(savedState.dispatchProfiles).length > 0;
  const promptSummary = isEn
    ? customPromptCount
      ? `${customPromptCount} custom prompts`
      : 'Default prompts'
    : customPromptCount
      ? `提示词：已自定义 ${customPromptCount} 岗`
      : '提示词：全部默认';
  const dirty = profilesDirty || promptsDirty;
  const switches = [
    {
      key: 'autoGroupEnabled',
      title: isEn ? 'Pilot Mode' : '领航模式',
      description: isEn
        ? 'New local chats coordinate work and group tasks automatically. On supported runtimes, new web chats start with read-write Pier MCP access.'
        : '新建本机对话默认担任主控，按需归组和派发。网页新建时，支持 Pier MCP 的运行时默认开启读写权限。',
    },
    {
      key: 'autoWorktreeEnabled',
      title: isEn ? 'Automatic isolation (Git Worktree)' : '自动代码副本隔离（Git Worktree）',
      description: isEn
        ? 'Use a separate Git worktree for writable local delegations. Each dispatch can override this choice.'
        : '本机可写托管任务默认从已提交代码创建工作树，已有独立工作树则复用。单次派发可另选策略。',
    },
  ] as const;

  return (
    <div className="matter-settings" data-testid="matters-settings-panel">
      <SidebarDisplaySettingsCard isEn={isEn} onPreferenceChange={onPreferenceChange} />
      {switches.map(({ key, title, description }) => (
        <section key={key} className="matter-settings-card">
          <div className="matter-settings-switch-row">
            <div className="matter-settings-copy">
              <strong>{title}</strong>
              <p>{description}</p>
              <div className="matter-settings-note">
                {isEn ? 'Workspace · ' : '整个工作区 · '}
                {feedback(key) ?? (isEn ? 'Saves automatically' : '自动保存')}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              className="settings-switch matter-settings-switch"
              aria-checked={savingKey === key ? !savedState[key] : savedState[key]}
              aria-label={title}
              disabled={saving}
              onClick={() => void save(key)}
            >
              <span
                className="settings-switch-thumb matter-settings-switch-thumb"
                aria-hidden="true"
              />
            </button>
          </div>
        </section>
      ))}
      <DispatchPresets
        settingsRevision={manualRevision}
        client={client}
        devices={devices}
        isEn={isEn}
        dirty={profilesDirty}
        disabled={saving}
        onApplied={(settings) => {
          setSavedState(settings);
          setProfiles(settings.dispatchProfiles);
          if (!promptsDirty) setPrompts(settings.rolePrompts);
          setNotice(undefined);
          void refreshWorkspaceNow();
        }}
        renderAdjustments={(activeName) => (
          <div className="matter-adjustments">
            <button
              type="button"
              className="matter-settings-collapse-trigger"
              data-testid="matters-adjustments-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <span className="matter-settings-collapse-title">
                <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={16} />
                <strong>
                  {isEn ? 'Adjust models and prompts by role' : '按岗位微调模型与提示词'}
                </strong>
                {dirty && (
                  <span className="matter-settings-badge">{isEn ? 'Unsaved' : '未保存'}</span>
                )}
              </span>
              <span className="matter-settings-note">
                {isEn
                  ? (activeName ?? (manual ? 'Manual adjustments' : 'Automatic routing'))
                  : '模型：' +
                    (activeName
                      ? `沿用「${activeName}」`
                      : manual
                        ? '已自定义微调'
                        : '默认自动路由')}
                {' · '}
                {promptSummary}
              </span>
            </button>
            {expanded && (
              <div className="matter-settings-modes">
                <p className="matter-settings-note">
                  {isEn
                    ? 'Role prompts are saved separately from model presets. Switching presets keeps your prompts. Blank prompts use built-in guidance. Read-only and protocol rules always apply.'
                    : '角色提示词独立于上方搭配方案持久保留，切换模型搭配不会覆盖已写的提示词。留空使用内置规范，只读限制和协作协议始终生效。'}
                </p>
                {ROLE_PROMPT_ITEMS.map((item) => {
                  const current = profiles[item.key];
                  const val = prompts[item.key] ?? '';
                  const builtIn = defaultRolePrompts[item.key];
                  const open = openPrompt === item.key;
                  const title = isEn ? item.en : item.zh;
                  return (
                    <div
                      key={item.key}
                      className="matter-settings-mode-row"
                      data-testid={`matters-profile-${item.key}`}
                    >
                      <div className="matter-settings-mode-meta">
                        <strong>
                          {title} ({item.key})
                        </strong>
                        <small>{isEn ? item.descEn : item.descZh}</small>
                      </div>
                      {mountExecutionPicker ? (
                        <MountedExecutionPicker
                          mountExecutionPicker={mountExecutionPicker}
                          options={{
                            value: current,
                            placeholder: isEn ? 'Automatic routing' : '智能路由',
                            clearLabel: isEn ? 'Reset' : '恢复默认',
                            disabled: saving,
                            testId: `matters-profile-picker-${item.key}`,
                            onChange: (nextVal) => {
                              setProfiles((prev) => ({
                                ...prev,
                                [item.key]: cleanProfile(nextVal),
                              }));
                              setNotice(undefined);
                            },
                          }}
                        />
                      ) : (
                        <span className="matter-settings-note">
                          {current?.agent
                            ? [current.agent, current.provider, current.model, current.effort]
                                .filter(Boolean)
                                .join(' · ')
                            : isEn
                              ? 'Automatic routing'
                              : '智能路由'}
                        </span>
                      )}

                      <button
                        type="button"
                        className="matter-intake-btn matter-prompt-toggle"
                        data-testid={`matters-prompt-toggle-${item.key}`}
                        aria-expanded={open}
                        aria-label={isEn ? title + ' prompt' : title + '提示词'}
                        onClick={() => setOpenPrompt(open ? undefined : item.key)}
                      >
                        {val.trim() ? (
                          <span className="matter-settings-badge">
                            {isEn ? 'Custom prompt' : '已自定义'}
                          </span>
                        ) : isEn ? (
                          'Prompt'
                        ) : (
                          '提示词'
                        )}
                        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={13} />
                      </button>
                      {open && (
                        <div className="matter-settings-prompt-field">
                          <div className="matter-settings-prompt-head">
                            <span>
                              <label htmlFor={`matter-prompt-${item.key}`}>
                                {isEn ? title + ' prompt' : title + '提示词'}
                              </label>{' '}
                              <output
                                className="matter-settings-note"
                                htmlFor={`matter-prompt-${item.key}`}
                              >
                                {val.length} / {rolePromptMaxLength}
                              </output>
                            </span>
                            <button
                              type="button"
                              className="matter-intake-btn"
                              data-testid={`matters-prompt-${val.trim() ? 'reset' : 'fill'}-${item.key}`}
                              disabled={saving || !builtIn}
                              onClick={() => {
                                setPrompts({ ...prompts, [item.key]: val.trim() ? '' : builtIn });
                                setNotice(undefined);
                              }}
                            >
                              {val.trim()
                                ? isEn
                                  ? 'Restore default'
                                  : '恢复内置默认'
                                : item.key === 'coordinator'
                                  ? isEn
                                    ? 'Fill full guidance'
                                    : '填入完整主控规范'
                                  : isEn
                                    ? 'Fill default'
                                    : '填入内置默认'}
                            </button>
                          </div>
                          {item.key === 'coordinator' && (
                            <small className="matter-settings-note">
                              {isEn
                                ? 'When blank, regular coordinators use the full guidance and Pilot chats start with a short version. Custom guidance applies to both.'
                                : '留空时，普通主控使用完整规范，领航对话首轮使用精简版。自定义后两者共用。'}
                            </small>
                          )}
                          <textarea
                            id={`matter-prompt-${item.key}`}
                            rows={4}
                            maxLength={rolePromptMaxLength}
                            data-testid={`matters-prompt-input-${item.key}`}
                            placeholder={
                              isEn ? 'Leave blank for built-in guidance' : '留空使用内置规范'
                            }
                            value={val}
                            disabled={saving}
                            onChange={(e) => {
                              setPrompts({ ...prompts, [item.key]: e.target.value });
                              setNotice(undefined);
                            }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
                <div className="matter-settings-footer">
                  <button
                    type="button"
                    className="btn primary"
                    data-testid="matters-adjustments-save"
                    disabled={saving || !dirty}
                    onClick={() => void save('adjustments')}
                  >
                    {isEn ? 'Save adjustments' : '保存微调'}
                  </button>
                  {feedback('adjustments')}
                </div>
              </div>
            )}
          </div>
        )}
      />
    </div>
  );
}
