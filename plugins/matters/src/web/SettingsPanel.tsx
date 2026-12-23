import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  PierWebSlotContexts,
  PluginExecutionPickerHandle,
  PluginExecutionPickerOptions,
  PluginExecutionPickerValue,
} from '@ai-pier/core/plugin';
import type { MatterExperimentalSettings } from '../model.ts';
import type { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import {
  readParallelTreeEnabled,
  subscribeParallelTreeEnabled,
  writeParallelTreeEnabled,
} from './sidebar-storage.ts';

type MatterDispatchMode = 'work' | 'plan' | 'review';
type MatterRolePromptKey = 'coordinator' | 'work' | 'plan' | 'review';
type MatterDispatchProfile = NonNullable<MatterExperimentalSettings['dispatchProfiles']['work']>;

function defaultExperimentalSettings(): MatterExperimentalSettings {
  return {
    enabled: false,
    autoGroupEnabled: true,
    autoWorktreeEnabled: false,
    dispatchProfiles: {},
    rolePrompts: {},
  };
}

type SettingsResponse = MatterExperimentalSettings & {
  defaultRolePrompts?: Partial<Record<MatterRolePromptKey, string>>;
};

const DISPATCH_MODES: Array<{
  key: MatterDispatchMode;
  zh: string;
  en: string;
  descZh: string;
  descEn: string;
}> = [
  {
    key: 'work',
    zh: '执行干活 (work)',
    en: 'Execution (work)',
    descZh: '可写修改代码与验证的正式干活对话',
    descEn: 'Writable implementation and verification child sessions',
  },
  {
    key: 'review',
    zh: '只读审查 / 核查 (review)',
    en: 'Read-only review (review)',
    descZh: '只读审查改动、追查同类入口或核实论断清单',
    descEn: 'Read-only code review, regression check and fact checking',
  },
  {
    key: 'plan',
    zh: '独立盲出方案 (plan)',
    en: 'Independent plan (plan)',
    descZh: '只读独立推导方案，不喂主控草稿或倾向',
    descEn: 'Read-only blind design from raw requirements and code baseline',
  },
];

const ROLE_PROMPT_ITEMS: Array<{
  key: MatterRolePromptKey;
  zh: string;
  en: string;
  hintZh: string;
  hintEn: string;
}> = [
  {
    key: 'coordinator',
    zh: '主控 (coordinator)',
    en: 'Coordinator (lead)',
    hintZh: '统筹拆解、查重派活、方案剪枝与验收纪律',
    hintEn: 'Decomposition, delegation, design pruning and acceptance discipline',
  },
  {
    key: 'work',
    zh: '执行者 (work)',
    en: 'Executor (work)',
    hintZh: '按边界简洁实现、改完检索同类入口、高价值验证与本地提交纪律',
    hintEn: 'Focused implementation, sibling check, high-value tests and local commit rules',
  },
  {
    key: 'plan',
    zh: '盲出方案 (plan)',
    en: 'Independent plan (plan)',
    hintZh: '独立推导方案、附查证依据与轻量优先原则（只读硬边界始终由系统锁定）',
    hintEn:
      'Independent derivation, cited facts and minimal design (read-only lock always enforced)',
  },
  {
    key: 'review',
    zh: '只读审查 (review)',
    en: 'Read-only review (review)',
    hintZh: '审查维度、问题分级与事实核查回报格式（只读硬边界始终由系统锁定）',
    hintEn:
      'Review scope, severity criteria and fact-check format (read-only lock always enforced)',
  },
];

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
              ? 'Off by default (keeps the single-matter dropdown focus view). When enabled, active matters, sub-matters, and sessions expand in parallel cards inside the sidebar.'
              : '默认关闭（保持当前单事项下拉聚焦视图）。开启后在侧栏以树形卡片同屏展示多个并行推进中的事项、子事项与会话。'}
          </p>
          <p className="matter-settings-note">
            {isEn
              ? 'Saved locally in this browser — desktop and mobile can be configured independently and take effect immediately.'
              : '仅保存在当前浏览器，即时生效；桌面端与移动端可按屏幕习惯各自独立开关。'}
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
}: {
  client: MattersClient;
  context: PierWebSlotContexts['settings.plugin'];
  refreshWorkspaceNow(): Promise<void>;
  onPreferenceChange?: () => void;
}) {
  const { isEn, mountExecutionPicker } = context;
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [defaultRolePrompts, setDefaultRolePrompts] = useState<
    Partial<Record<MatterRolePromptKey, string>>
  >({});
  const [draft, setDraft] = useState<MatterExperimentalSettings>(() =>
    defaultExperimentalSettings(),
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoaded(false);
    setForbidden(false);
    setError('');
    client
      .getExperimentalSettings()
      .then((res) => {
        if (!active) return;
        const data = res as SettingsResponse;
        setDraft({
          enabled: Boolean(data.enabled),
          autoGroupEnabled: data.autoGroupEnabled !== false,
          autoWorktreeEnabled: Boolean(data.autoWorktreeEnabled),
          dispatchProfiles: { ...(data.dispatchProfiles ?? {}) },
          rolePrompts: { ...(data.rolePrompts ?? {}) },
        });
        if (data.defaultRolePrompts) {
          setDefaultRolePrompts(data.defaultRolePrompts);
        }
        setLoaded(true);
      })
      .catch((err) => {
        if (!active) return;
        setLoaded(false);
        if (isForbiddenError(err)) {
          setForbidden(true);
          return;
        }
        setError(
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to load Matters settings.'
              : '读取事项实验设置失败。',
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, isEn, reloadNonce]);

  async function save(next: MatterExperimentalSettings) {
    if (!loaded || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const cleanedPrompts: MatterExperimentalSettings['rolePrompts'] = {};
      for (const { key } of ROLE_PROMPT_ITEMS) {
        const value = next.rolePrompts[key]?.trim();
        if (value) cleanedPrompts[key] = value;
      }
      const saved = await client.updateExperimentalSettings({
        enabled: next.enabled,
        autoGroupEnabled: next.autoGroupEnabled,
        autoWorktreeEnabled: next.autoWorktreeEnabled,
        dispatchProfiles: {
          work: cleanProfile(next.dispatchProfiles.work) ?? {},
          review: cleanProfile(next.dispatchProfiles.review) ?? {},
          plan: cleanProfile(next.dispatchProfiles.plan) ?? {},
        },
        rolePrompts: {
          coordinator: cleanedPrompts.coordinator ?? '',
          work: cleanedPrompts.work ?? '',
          plan: cleanedPrompts.plan ?? '',
          review: cleanedPrompts.review ?? '',
        },
      });
      setDraft({
        enabled: Boolean(saved.enabled),
        autoGroupEnabled: saved.autoGroupEnabled !== false,
        autoWorktreeEnabled: Boolean(saved.autoWorktreeEnabled),
        dispatchProfiles: { ...(saved.dispatchProfiles ?? {}) },
        rolePrompts: { ...(saved.rolePrompts ?? {}) },
      });
      setNotice(isEn ? 'Settings saved.' : '设置已保存。');
      await refreshWorkspaceNow();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save settings.'
            : '保存设置失败，请重试。',
      );
    } finally {
      setSaving(false);
    }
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

  if (!loaded) {
    return (
      <div className="matter-settings" data-testid="matters-settings-panel">
        <SidebarDisplaySettingsCard isEn={isEn} onPreferenceChange={onPreferenceChange} />
        {!forbidden && (
          <section className="matter-settings-card">
            <div className="matter-settings-copy">
              <strong>
                {isEn ? 'Unable to load Matters settings' : '暂时无法加载事项实验设置'}
              </strong>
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

  const customPromptCount = ROLE_PROMPT_ITEMS.filter(({ key }) =>
    Boolean(draft.rolePrompts[key]?.trim()),
  ).length;

  return (
    <div className="matter-settings" data-testid="matters-settings-panel">
      <SidebarDisplaySettingsCard isEn={isEn} onPreferenceChange={onPreferenceChange} />
      <section className="matter-settings-card">
        <div className="matter-settings-switch-row">
          <div className="matter-settings-copy">
            <strong>{isEn ? 'Experimental enhancements' : '实验性增强开关'}</strong>
            <p>
              {isEn
                ? 'Off by default. Enables requirement-level auto-grouping across runtimes, mode dispatch presets, role prompts, and optional Git worktree isolation.'
                : '默认关闭。开启后可启用全运行时自动归组（按需求粒度）、分工派发预设、角色提示词与可选 Git 工作副本隔离。'}
            </p>
            <p className="matter-settings-note">
              {isEn
                ? 'Note: when auto-grouping is on, new local chats on MCP-capable runtimes receive standard lead collaboration access (same as manually enabling Cross-device MCP).'
                : '提示：开启自动归组后，支持 MCP 的本机新对话会默认启用跨设备协作能力，与手动新建主控权限一致。'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            className="settings-switch matter-settings-switch"
            data-testid="matters-exp-enabled"
            aria-checked={draft.enabled}
            aria-label={isEn ? 'Experimental enhancements' : '实验性增强开关'}
            disabled={saving}
            onClick={() => {
              setDraft({ ...draft, enabled: !draft.enabled });
              setNotice('');
            }}
          >
            <span
              className="settings-switch-thumb matter-settings-switch-thumb"
              aria-hidden="true"
            />
          </button>
        </div>
      </section>

      {draft.enabled && (
        <>
          <section className="matter-settings-card">
            <div className="matter-settings-switch-row">
              <div className="matter-settings-copy">
                <strong>{isEn ? 'Auto-group new chats' : '新对话自动归组'}</strong>
                <p>
                  {isEn
                    ? 'Pure Q&A stays standalone. Real tasks create a requirement matter (automatically nested under any manually bound parent project matter) and check for duplicate active work.'
                    : '纯问答保持独立；进入实际工作自动按需求建事项担任主控（若该仓库已手动绑定父项目事项则自动挂成子事项继承记忆），发现重复任务停手等你确认。'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                className="settings-switch matter-settings-switch"
                data-testid="matters-exp-autogroup"
                aria-checked={draft.autoGroupEnabled}
                aria-label={isEn ? 'Auto-group new chats' : '新对话自动归组'}
                disabled={saving}
                onClick={() => {
                  setDraft({ ...draft, autoGroupEnabled: !draft.autoGroupEnabled });
                  setNotice('');
                }}
              >
                <span
                  className="settings-switch-thumb matter-settings-switch-thumb"
                  aria-hidden="true"
                />
              </button>
            </div>

            <div className="matter-settings-divider" />

            <div className="matter-settings-switch-row">
              <div className="matter-settings-copy">
                <strong>
                  {isEn ? 'Auto Git worktree isolation' : '自动创建独立代码副本（Git Worktree）'}
                </strong>
                <p>
                  {isEn
                    ? 'Off by default. When enabled, local writable work dispatches automatically isolate into a dedicated Git worktree branch.'
                    : '默认关闭。开启后，主控在本机 Git 仓库派发可写干活子会话时自动创建独立分支与目录副本，避免多路并行改重文件。'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                className="settings-switch matter-settings-switch"
                data-testid="matters-exp-worktree"
                aria-checked={draft.autoWorktreeEnabled}
                aria-label={
                  isEn ? 'Auto Git worktree isolation' : '自动创建独立代码副本（Git Worktree）'
                }
                disabled={saving}
                onClick={() => {
                  setDraft({ ...draft, autoWorktreeEnabled: !draft.autoWorktreeEnabled });
                  setNotice('');
                }}
              >
                <span
                  className="settings-switch-thumb matter-settings-switch-thumb"
                  aria-hidden="true"
                />
              </button>
            </div>
          </section>

          <section className="matter-settings-card">
            <div className="matter-settings-copy">
              <strong>
                {isEn ? 'Dispatch runtime & model presets' : '子会话分工模式默认模型（可选）'}
              </strong>
              <p>
                {isEn
                  ? 'Pick a runtime, provider, model and effort for each dispatch mode using the same selector as the chat composer. Leave blank to inherit the lead session.'
                  : '按派发模式选择默认运行时、模型通道、模型与思考强度（与会话框选择器完全一致）；留空则继承当前主控配置。'}
              </p>
            </div>

            <div className="matter-settings-modes">
              {DISPATCH_MODES.map((item) => {
                const current = draft.dispatchProfiles[item.key];
                return (
                  <div
                    key={item.key}
                    className="matter-settings-mode-row"
                    data-testid={`matters-profile-${item.key}`}
                  >
                    <div className="matter-settings-mode-meta">
                      <strong>{isEn ? item.en : item.zh}</strong>
                      <small>{isEn ? item.descEn : item.descZh}</small>
                    </div>
                    {mountExecutionPicker ? (
                      <MountedExecutionPicker
                        mountExecutionPicker={mountExecutionPicker}
                        options={{
                          value: current,
                          placeholder: isEn ? 'Inherit lead (default)' : '跟随默认 / 继承主控',
                          clearLabel: isEn ? 'Reset' : '恢复默认',
                          disabled: saving,
                          testId: `matters-profile-picker-${item.key}`,
                          onChange: (nextVal) => {
                            setDraft((prev) => ({
                              ...prev,
                              dispatchProfiles: {
                                ...prev.dispatchProfiles,
                                [item.key]: cleanProfile(nextVal),
                              },
                            }));
                            setNotice('');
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
                            ? 'Inherit lead (default)'
                            : '跟随默认 / 继承主控'}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="matter-settings-card">
            <button
              type="button"
              className="matter-settings-collapse-trigger"
              data-testid="matters-role-prompts-toggle"
              aria-expanded={promptsOpen}
              onClick={() => setPromptsOpen((v) => !v)}
            >
              <span className="matter-settings-collapse-title">
                <Icon name={promptsOpen ? 'chevronDown' : 'chevronRight'} size={14} />
                <strong>{isEn ? 'Role prompts (optional)' : '角色提示词（可选）'}</strong>
                {customPromptCount > 0 && (
                  <span className="matter-settings-badge">
                    {isEn ? `${customPromptCount} customized` : `已自定义 ${customPromptCount} 项`}
                  </span>
                )}
              </span>
              <small>
                {isEn
                  ? 'Leave blank to use built-in collaboration prompts'
                  : '留空使用内置默认规范；只读硬边界与协议不可覆写'}
              </small>
            </button>

            {promptsOpen && (
              <div className="matter-settings-prompts" data-testid="matters-role-prompts-body">
                <p className="matter-settings-note">
                  {isEn
                    ? 'Custom text replaces only the behavioral guidelines for each role. System boundaries (matter identity, read-only locks, Git baselines) stay enforced. Keep repo-specific rules in matter shared memory.'
                    : '自定义文本仅替换各角色的行为纪律段，系统硬边界（事项身份、只读禁写锁、Git 基线与待审上下文）始终由插件保护。项目专属规则建议放事项共享记忆。'}
                </p>
                {ROLE_PROMPT_ITEMS.map((item) => {
                  const val = draft.rolePrompts[item.key] ?? '';
                  const builtIn = defaultRolePrompts[item.key] ?? '';
                  return (
                    <div key={item.key} className="matter-settings-prompt-field">
                      <div className="matter-settings-prompt-head">
                        <div>
                          <strong>{isEn ? item.en : item.zh}</strong>
                          <small>{isEn ? item.hintEn : item.hintZh}</small>
                        </div>
                        <div className="matter-settings-prompt-actions">
                          {builtIn && !val.trim() && (
                            <button
                              type="button"
                              className="matter-intake-btn"
                              data-testid={`matters-prompt-fill-${item.key}`}
                              disabled={saving}
                              onClick={() => {
                                setDraft((prev) => ({
                                  ...prev,
                                  rolePrompts: { ...prev.rolePrompts, [item.key]: builtIn },
                                }));
                                setNotice('');
                              }}
                            >
                              {isEn ? 'Fill default' : '填入内置默认'}
                            </button>
                          )}
                          {val.trim() && (
                            <button
                              type="button"
                              className="matter-intake-btn"
                              data-testid={`matters-prompt-reset-${item.key}`}
                              disabled={saving}
                              onClick={() => {
                                setDraft((prev) => ({
                                  ...prev,
                                  rolePrompts: { ...prev.rolePrompts, [item.key]: '' },
                                }));
                                setNotice('');
                              }}
                            >
                              {isEn ? 'Reset to default' : '恢复默认'}
                            </button>
                          )}
                        </div>
                      </div>
                      <textarea
                        rows={4}
                        maxLength={4000}
                        data-testid={`matters-prompt-input-${item.key}`}
                        placeholder={
                          isEn
                            ? 'Blank = use built-in role discipline prompt…'
                            : '留空即使用内置默认角色提示词…'
                        }
                        value={val}
                        disabled={saving}
                        onChange={(e) => {
                          setDraft((prev) => ({
                            ...prev,
                            rolePrompts: { ...prev.rolePrompts, [item.key]: e.target.value },
                          }));
                          setNotice('');
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      <div className="matter-settings-footer">
        <button
          type="button"
          className="btn primary"
          data-testid="matters-settings-save"
          disabled={saving}
          onClick={() => void save(draft)}
        >
          {saving ? (isEn ? 'Saving…' : '正在保存…') : isEn ? 'Save settings' : '保存设置'}
        </button>
        {notice && (
          <span
            className="matter-settings-saved"
            role="status"
            data-testid="matters-settings-saved"
          >
            {notice}
          </span>
        )}
        {error && (
          <span className="matter-intake-error" role="alert" data-testid="matters-settings-error">
            {error}
          </span>
        )}
      </div>
    </div>
  );
}
