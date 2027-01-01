import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  PierQuickConfigSectionContext,
  PluginExecutionPickerHandle,
  PluginExecutionPickerOptions,
  PluginExecutionPickerValue,
} from '@ai-pier/core/plugin';
import type { MattersClient } from '../client.ts';
import { rolePromptMaxLength, type MatterSettings, type ProfileRole } from '../model.ts';
import { roles as ROLE_PROMPT_ITEMS } from './dispatch-roles.ts';
import { Icon } from './Icon.tsx';
import { sameProfile } from './preset-ui.ts';

type MatterDispatchProfile = NonNullable<MatterSettings['dispatchProfiles']['work']>;

export function MountedQuickPicker({
  mountExecutionPicker,
  options,
}: {
  mountExecutionPicker: NonNullable<PierQuickConfigSectionContext['mountExecutionPicker']>;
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

  return <div ref={hostRef} className="cr-picker-host" />;
}

export function cleanPickerProfile(
  value?: PluginExecutionPickerValue,
): MatterDispatchProfile | undefined {
  if (!value) return undefined;
  const next: MatterDispatchProfile = {
    ...(value.agent?.trim() && { agent: value.agent.trim() }),
    ...(value.provider?.trim() && { provider: value.provider.trim() }),
    ...(value.model?.trim() && { model: value.model.trim() }),
    ...(value.effort?.trim() && { effort: value.effort.trim() }),
  };
  return Object.keys(next).length ? next : undefined;
}

export function RoleAdjustmentsDrawer({
  client,
  isEn,
  revision,
  mountExecutionPicker,
  onSaved,
}: {
  client: MattersClient;
  isEn: boolean;
  revision: number;
  mountExecutionPicker?: PierQuickConfigSectionContext['mountExecutionPicker'];
  onSaved: (settings: MatterSettings) => void;
}) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const [savedState, setSavedState] = useState<MatterSettings>();
  const [defaultPrompts, setDefaultPrompts] = useState<MatterSettings['rolePrompts']>({});
  const [profiles, setProfiles] = useState<MatterSettings['dispatchProfiles']>({});
  const [prompts, setPrompts] = useState<MatterSettings['rolePrompts']>({});
  const [openPrompt, setOpenPrompt] = useState<ProfileRole>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedOk, setSavedOk] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    client
      .getSettings({ signal: controller.signal })
      .then(({ defaultRolePrompts, ...settings }) => {
        if (controller.signal.aborted) return;
        setSavedState(settings);
        setProfiles(settings.dispatchProfiles);
        setPrompts(settings.rolePrompts);
        setDefaultPrompts(defaultRolePrompts);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : t('加载失败', 'Failed to load settings'));
        setLoading(false);
      });
    return () => controller.abort();
  }, [client, revision]);

  if (loading) {
    return (
      <div className="cr-roles-drawer" data-testid="cr-roles-drawer">
        <span className="cr-muted" role="status">
          {t('正在读取 10 岗配置…', 'Loading 10-role settings…')}
        </span>
      </div>
    );
  }

  if (!savedState) {
    return (
      <div className="cr-roles-drawer" data-testid="cr-roles-drawer">
        <div className="cr-error" role="alert">
          {error || t('无法读取岗位配置。', 'Unable to load role settings.')}
        </div>
      </div>
    );
  }

  const profilesDirty = ROLE_PROMPT_ITEMS.some(
    ({ key }) => !sameProfile(profiles[key], savedState.dispatchProfiles[key]),
  );
  const promptsDirty = ROLE_PROMPT_ITEMS.some(
    ({ key }) => (prompts[key]?.trim() ?? '') !== (savedState.rolePrompts[key] ?? ''),
  );
  const dirty = profilesDirty || promptsDirty;

  async function handleSave() {
    if (!savedState || saving) return;
    setSaving(true);
    setError('');
    setSavedOk(false);
    try {
      const saved = await client.updateSettings({
        expectedSettings: savedState,
        dispatchProfiles: Object.fromEntries(
          ROLE_PROMPT_ITEMS.map(({ key }) => [key, profiles[key] ?? {}]),
        ),
        rolePrompts: Object.fromEntries(
          ROLE_PROMPT_ITEMS.map(({ key }) => [key, prompts[key]?.trim() ?? '']),
        ),
      });
      setSavedState(saved);
      setProfiles(saved.dispatchProfiles);
      setPrompts(saved.rolePrompts);
      setSavedOk(true);
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('保存失败', 'Save failed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="cr-roles-drawer" data-testid="cr-roles-drawer">
      <p className="cr-roles-intro">
        {t(
          '按 10 岗逐一微调模型与独立角色提示词；切换方案时提示词会保留。',
          'Fine-tune models and role prompts across all 10 roles. Prompts persist across recipe switches.',
        )}
      </p>
      <div className="cr-roles-list">
        {ROLE_PROMPT_ITEMS.map((item) => {
          const current = profiles[item.key];
          const val = prompts[item.key] ?? '';
          const builtIn = defaultPrompts[item.key];
          const isOpen = openPrompt === item.key;
          const label = isEn ? item.en : item.zh;
          return (
            <div key={item.key} className="cr-role-row" data-testid={`cr-role-row-${item.key}`}>
              <div className="cr-role-meta">
                <strong>
                  {label} <span>({item.key})</span>
                </strong>
                <small>{isEn ? item.descEn : item.descZh}</small>
              </div>
              <div className="cr-role-controls">
                {mountExecutionPicker ? (
                  <MountedQuickPicker
                    mountExecutionPicker={mountExecutionPicker}
                    options={{
                      value: current,
                      placeholder: t('自动路由', 'Automatic'),
                      clearLabel: t('重置', 'Reset'),
                      disabled: saving,
                      testId: `cr-role-picker-${item.key}`,
                      onChange: (nextVal) => {
                        setProfiles((prev) => ({
                          ...prev,
                          [item.key]: cleanPickerProfile(nextVal),
                        }));
                        setSavedOk(false);
                      },
                    }}
                  />
                ) : (
                  <span className="cr-muted">
                    {current?.agent
                      ? [current.agent, current.provider, current.model, current.effort]
                          .filter(Boolean)
                          .join(' · ')
                      : t('自动路由', 'Automatic')}
                  </span>
                )}
                <button
                  type="button"
                  className="cr-ghost-btn"
                  data-testid={`cr-role-prompt-toggle-${item.key}`}
                  aria-expanded={isOpen}
                  onClick={() => setOpenPrompt(isOpen ? undefined : item.key)}
                >
                  <span>
                    {val.trim() ? t('已自定义提示词', 'Custom prompt') : t('提示词', 'Prompt')}
                  </span>
                  <Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={13} />
                </button>
              </div>
              {isOpen && (
                <div className="cr-role-prompt-box">
                  <div className="cr-role-prompt-head">
                    <span>
                      {val.length} / {rolePromptMaxLength}
                    </span>
                    <button
                      type="button"
                      className="cr-link-btn"
                      disabled={saving || !builtIn}
                      onClick={() => {
                        setPrompts((prev) => ({
                          ...prev,
                          [item.key]: val.trim() ? '' : builtIn,
                        }));
                        setSavedOk(false);
                      }}
                    >
                      {val.trim()
                        ? t('恢复默认', 'Restore default')
                        : t('填入默认', 'Fill default')}
                    </button>
                  </div>
                  <textarea
                    rows={3}
                    maxLength={rolePromptMaxLength}
                    data-testid={`cr-role-prompt-input-${item.key}`}
                    placeholder={t('留空使用内置规范', 'Leave blank for built-in guidance')}
                    value={val}
                    disabled={saving}
                    onChange={(e) => {
                      setPrompts((prev) => ({ ...prev, [item.key]: e.target.value }));
                      setSavedOk(false);
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
      {error && (
        <div className="cr-error" role="alert">
          {error}
        </div>
      )}
      <div className="cr-roles-foot">
        <button
          type="button"
          className="cr-primary-btn"
          data-testid="cr-roles-save-btn"
          disabled={saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? t('保存中…', 'Saving…') : t('保存按岗细调', 'Save role adjustments')}
        </button>
        {savedOk && (
          <span className="cr-saved-note" role="status" data-testid="cr-roles-saved">
            {t('已保存', 'Saved')}
          </span>
        )}
      </div>
    </div>
  );
}
