import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  PierWebSlotContexts,
  PluginExecutionPickerHandle,
  PluginExecutionPickerOptions,
  PluginExecutionPickerValue,
} from '@ai-pier/core/plugin';
import type { DispatchMode, MatterExperimentalSettings } from '../model.ts';
import type { MattersClient } from '../client.ts';
import { DEFAULT_PILOT_BEHAVIOR } from '../intake.ts';
import { Icon } from './Icon.tsx';
import {
  readParallelTreeEnabled,
  subscribeParallelTreeEnabled,
  writeParallelTreeEnabled,
} from './sidebar-storage.ts';

type MatterRolePromptKey = 'coordinator' | DispatchMode;
type MatterDispatchProfile = NonNullable<MatterExperimentalSettings['dispatchProfiles']['work']>;

function defaultExperimentalSettings(): MatterExperimentalSettings {
  return {
    enabled: false,
    autoGroupEnabled: false,
    dispatchProfiles: {},
    rolePrompts: {},
  };
}

type SettingsResponse = MatterExperimentalSettings & {
  defaultRolePrompts?: Partial<Record<MatterRolePromptKey, string>>;
};

const modeLabels = {
  work: {
    zh: '开发',
    en: 'Implementation',
    descZh: '修改代码并验证结果',
    descEn: 'Implement and verify changes',
  },
  debug: {
    zh: '故障排查',
    en: 'Diagnosis',
    descZh: '只读分析日志与代码，定位根因并提出修复建议',
    descEn: 'Trace failures and recommend fixes without making changes',
  },
  plan: {
    zh: '独立方案',
    en: 'Planning',
    descZh: '只读分析原始需求，独立提出方案',
    descEn: 'Propose an independent plan from the original request, read-only',
  },
  architecture: {
    zh: '架构设计',
    en: 'Architecture',
    descZh: '只读评估依赖、方案取舍和迁移风险',
    descEn: 'Assess dependencies, trade-offs and migration risks, read-only',
  },
  review: {
    zh: '审查核实',
    en: 'Review',
    descZh: '只读审查改动、方案或分析报告',
    descEn: 'Review changes, proposals or reports, read-only',
  },
  triage: {
    zh: '问题分诊',
    en: 'Triage',
    descZh: '只读收集事实，判断范围和优先级',
    descEn: 'Collect facts and prioritize issues, read-only',
  },
  visual: {
    zh: '视觉分析',
    en: 'Visual analysis',
    descZh: '只读检查截图和界面，需要支持图片的模型',
    descEn: 'Inspect screenshots with an image-capable model, read-only',
  },
  fast: {
    zh: '快速处理',
    en: 'Quick tasks',
    descZh: '范围明确的简单操作，按授权执行',
    descEn: 'Run small, well-defined tasks within granted permissions',
  },
  general: {
    zh: '通用任务',
    en: 'General tasks',
    descZh: '按授权处理其他任务',
    descEn: 'Handle other tasks within granted permissions',
  },
} satisfies Record<DispatchMode, { zh: string; en: string; descZh: string; descEn: string }>;

const DISPATCH_MODES = (Object.keys(modeLabels) as DispatchMode[]).map((key) => ({
  key,
  ...modeLabels[key],
}));
const ROLE_PROMPT_ITEMS = [
  {
    key: 'coordinator' as const,
    zh: '主控',
    en: 'Coordinator',
    descZh: '沟通习惯、决策原则与验收要求。领航主控从首轮起遵循，协作细则按需读取。',
    descEn:
      'Communication, decisions and acceptance. Pilot leads get these from the first turn and read the workflow on demand.',
  },
  ...DISPATCH_MODES,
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
          autoGroupEnabled: data.autoGroupEnabled === true,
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
      const saved = await client.updateExperimentalSettings({
        enabled: next.enabled,
        autoGroupEnabled: next.autoGroupEnabled,
        dispatchProfiles: Object.fromEntries(
          DISPATCH_MODES.map(({ key }) => [key, cleanProfile(next.dispatchProfiles[key]) ?? {}]),
        ),
        rolePrompts: Object.fromEntries(
          ROLE_PROMPT_ITEMS.map(({ key }) => [key, next.rolePrompts[key]?.trim() ?? '']),
        ),
      });
      setDraft({
        enabled: Boolean(saved.enabled),
        autoGroupEnabled: saved.autoGroupEnabled === true,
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
                ? 'Off by default. Enable to configure Pilot Mode, dispatch presets and role prompts.'
                : '默认关闭。开启后可分别配置领航模式、子会话派发预设和角色提示词。'}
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
                <strong>{isEn ? 'Pilot Mode' : '领航模式'}</strong>
                <p>
                  {isEn
                    ? 'New local chats in Pier act as leads. They answer questions directly and coordinate tasks through review. Local coding tasks dispatched by a Pilot lead use Git worktree isolation by default. Existing standalone chats stay independent.'
                    : '通过 Pier 新建的本机普通对话默认担任主控。问答直接处理，独立需求按需归组、派发和验收。领航主控派发本机可写任务时，默认使用 Git Worktree 隔离。已有独立会话保持原样。'}
                </p>
                <p className="matter-settings-note">
                  {isEn
                    ? 'On supported runtimes, starting a Pilot Mode chat in the web app enables read-write Pier MCP access for cross-device collaboration by default.'
                    : '在网页端新建领航会话时，支持 Pier MCP 的运行时默认开启跨设备协作读写权限。'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                className="settings-switch matter-settings-switch"
                data-testid="matters-exp-autogroup"
                aria-checked={draft.autoGroupEnabled}
                aria-label={isEn ? 'Pilot Mode' : '领航模式'}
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
          </section>

          <section className="matter-settings-card">
            <div className="matter-settings-copy">
              <strong>
                {isEn ? 'Dispatch runtime & model presets' : '子会话分工模式默认模型（可选）'}
              </strong>
              <p>
                {isEn
                  ? 'Choose a runtime, provider, model and effort per mode. Leave a mode blank for automatic routing on delegated tasks. Explicit selections take priority.'
                  : '按分工设置运行时、通道、模型和思考强度。留空时主控托管任务走智能路由，派发时指定的选项优先。'}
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
                      <strong>
                        {isEn ? item.en : item.zh} ({item.key})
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
                            ? 'Automatic routing'
                            : '智能路由'}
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
                  const builtIn =
                    item.key === 'coordinator' && draft.autoGroupEnabled
                      ? DEFAULT_PILOT_BEHAVIOR
                      : (defaultRolePrompts[item.key] ?? '');
                  return (
                    <div key={item.key} className="matter-settings-prompt-field">
                      <div className="matter-settings-prompt-head">
                        <div>
                          <strong>
                            {isEn ? item.en : item.zh} ({item.key})
                          </strong>
                          <small>{isEn ? item.descEn : item.descZh}</small>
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
