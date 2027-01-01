import { useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PierAssistBar, type PierAssistPreset } from '@ai-pier/react';
import { usePierPluginHost } from '@ai-pier/react/shell';
import type { PierClient } from '@ai-pier/sdk';
import { AutoUpdateSettings } from './AutoUpdateSettings.tsx';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import type { ThemeMode, useEditorMarkdown, useSendMode } from './orchestration.ts';
import { useCoordinatorAssistBridge, type CoordinatorAssistHandler } from './plugin-host.ts';
import type { useWorkspacePermissionDefault } from './useWorkspacePermissionDefault.ts';

interface SettingChoice {
  value: string;
  label: string;
  select(): void;
}

type SettingItem =
  | {
      id: string;
      kind: 'radio';
      title: string;
      description: string;
      choices: readonly SettingChoice[];
      selected: string;
      keywords?: string;
    }
  | {
      id: string;
      kind: 'switch';
      title: string;
      description: string;
      checked: boolean;
      onToggle(): void;
      keywords?: string;
    }
  | {
      id: string;
      kind: 'custom';
      title: string;
      description: string;
      control: ReactNode;
      keywords?: string;
    };

interface SettingGroup {
  id: string;
  title: string;
  items: readonly SettingItem[];
}

interface SettingCategory {
  id: string;
  icon: 'settings' | 'sun';
  name: string;
  groups: readonly SettingGroup[];
}

export function SettingsPage({
  client,
  sendMode,
  editorMarkdown,
  theme,
  onToggleTheme,
  onBack,
  onOpenPlugins,
  onOpenPluginSettings,
  workspacePermission,
  isAdmin = true,
  showAutoUpdate = true,
  onAssist,
}: {
  client?: PierClient;
  sendMode: ReturnType<typeof useSendMode>;
  editorMarkdown: ReturnType<typeof useEditorMarkdown>;
  theme: ThemeMode;
  onToggleTheme(): void;
  onBack(): void;
  onOpenPlugins?: () => void;
  onOpenPluginSettings?: (pluginId: string) => void;
  workspacePermission?: ReturnType<typeof useWorkspacePermissionDefault>;
  isAdmin?: boolean;
  showAutoUpdate?: boolean;
  onAssist?: CoordinatorAssistHandler;
}) {
  const { locale, isEn, pick } = useLocale();
  const pluginHost = usePierPluginHost(true);
  const pluginSnapshotVersion = pluginHost?.getSnapshot().version;
  const bridgeAssist = useCoordinatorAssistBridge();
  const handleAssist = onAssist ?? bridgeAssist;
  const [section, setSection] = useState('general');
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const matches = (text: string) => !query || text.toLowerCase().includes(query);
  const settingsSlotPluginIds = useMemo(
    () =>
      pluginHost
        ? [
            ...new Set(
              pluginHost.slots
                .filter((slot) => slot.name === 'settings.plugin')
                .map((slot) => slot.id),
            ),
          ]
        : [],
    [pluginHost, pluginSnapshotVersion],
  );
  const pluginsInventoryQuery = useQuery({
    queryKey: ['plugins'],
    queryFn: ({ signal }) => client!.plugins({ signal }),
    enabled: Boolean(client && onOpenPluginSettings && settingsSlotPluginIds.length > 0),
    staleTime: 60_000,
    retry: false,
  });
  const pluginShortcuts = useMemo(() => {
    if (!onOpenPluginSettings || settingsSlotPluginIds.length === 0) return [];
    const byId = new Map((pluginsInventoryQuery.data ?? []).map((p) => [p.id, p.name]));
    return settingsSlotPluginIds
      .map((id) => ({ id, name: byId.get(id) ?? id }))
      .filter((item) => matches(`${item.id} ${item.name} 插件 配置 settings plugin`));
  }, [onOpenPluginSettings, settingsSlotPluginIds, pluginsInventoryQuery.data, query]);

  const categories: readonly SettingCategory[] = [
    {
      id: 'general',
      icon: 'settings',
      name: pick('常规', 'General'),
      groups: [
        {
          id: 'editor',
          title: pick('编辑器', 'Editor'),
          items: [
            {
              id: 'follow-up-mode',
              kind: 'radio',
              title: pick('后续消息处理方式', 'Follow-up messages'),
              description: pick(
                '排队：等当前轮次结束后按序发送；引导（直接插入）：不排队，直接插进正在运行的轮次。',
                'Queue: send in order after the current turn finishes; Steer (Insert): inject directly into the active turn without queuing.',
              ),
              choices: [
                {
                  value: 'queue',
                  label: pick('排队', 'Queue'),
                  select: () => sendMode.change('queue'),
                },
                {
                  value: 'steer',
                  label: pick('引导（直接插入）', 'Steer (Insert)'),
                  select: () => sendMode.change('steer'),
                },
              ],
              selected: sendMode.mode,
            },
            {
              id: 'editor-markdown',
              kind: 'switch',
              title: pick('Markdown 排版', 'Markdown formatting'),
              description: pick(
                '输入时实时呈现标题、加粗、列表与代码块排版，光标落入对应区域时展开原始语法；同步美化已发送的用户消息气泡。',
                'Live-preview headings, bold text, lists, and code blocks while typing, revealing raw syntax at the cursor; also formats sent user bubbles.',
              ),
              keywords: 'markdown 排版 即时渲染 格式 live preview formatting',
              checked: editorMarkdown.enabled,
              onToggle: editorMarkdown.toggle,
            },
          ],
        },
        ...(client
          ? [
              {
                id: 'diagnostics',
                title: pick('故障排查与诊断', 'Diagnostics & Troubleshooting'),
                items: [
                  {
                    id: 'diagnostic-bundle',
                    kind: 'custom' as const,
                    title: pick(
                      '一键复制排查线索 / 导出脱敏诊断包',
                      'Copy diagnostic clues / export redacted bundle',
                    ),
                    description: pick(
                      '遇到报错、卡死或连接异常时可一键生成排查线索或 .json 诊断包发给开发者。已自动脱敏，不含对话正文与密钥。',
                      'Generate structured diagnostic clues or download a .json bundle when reporting issues. Automatically redacted — excludes conversation text and secrets.',
                    ),
                    keywords:
                      '诊断 排查 日志 导出 复制 报错 卡死 帮助 diagnostic bundle log report export copy help',
                    control: (
                      <DiagnosticCopyButton
                        client={client}
                        variant="card"
                        showDownload
                        testId="settings-diagnostic-copy"
                      />
                    ),
                  },
                ],
              },
            ]
          : []),
      ],
    },
    ...(workspacePermission && isAdmin
      ? [
          {
            id: 'workspace',
            icon: 'settings' as const,
            name: pick('工作区', 'Workspace'),
            groups: [
              {
                id: 'permission-default',
                title: pick('默认派发权限', 'Default dispatch permission'),
                items: [
                  {
                    id: 'workspace-permission-default',
                    kind: 'radio' as const,
                    title: pick('工作区默认权限档位', 'Workspace default permission tier'),
                    description: pick(
                      '强烈推荐开启「完全访问」，让新建会话与多 Agent 协作自动推进、发挥最大收益；选择「跟随运行时默认」则沿用各运行时原有默认（执行命令可能停在待审批）。当会话与插件策略均未显式指定权限时生效，按目标运行时能力对称映射、不会越权。',
                      'Strongly recommended: Full access unlocks hands-free multi-agent orchestration for maximum value; Runtime default preserves each runtime’s original default (commands may pause for approval). Applied when neither the session nor a plugin policy specifies a tier, mapped cleanly without escalation.',
                    ),
                    keywords: 'permission 权限 档位 默认 派发 full-access auto ask read-only 只读',
                    choices: [
                      {
                        value: '',
                        label: pick('跟随运行时默认', 'Runtime default'),
                        select: () => {
                          void workspacePermission.select('');
                        },
                      },
                      {
                        value: 'full-access',
                        label: pick('完全访问（强烈推荐）', 'Full access (Recommended)'),
                        select: () => {
                          void workspacePermission.select('full-access');
                        },
                      },
                      {
                        value: 'auto',
                        label: pick('自动模式', 'Auto'),
                        select: () => {
                          void workspacePermission.select('auto');
                        },
                      },
                      {
                        value: 'ask',
                        label: pick('请求批准', 'Ask approval'),
                        select: () => {
                          void workspacePermission.select('ask');
                        },
                      },
                      {
                        value: 'read-only',
                        label: pick('只读', 'Read only'),
                        select: () => {
                          void workspacePermission.select('read-only');
                        },
                      },
                    ],
                    selected: workspacePermission.mode ?? '',
                  },
                ],
              },
            ],
          },
        ]
      : []),
    {
      id: 'appearance',
      icon: 'sun',
      name: pick('外观', 'Appearance'),
      groups: [
        {
          id: 'theme',
          title: pick('主题', 'Theme'),
          items: [
            {
              id: 'color-scheme',
              kind: 'radio',
              title: pick('配色方案', 'Color scheme'),
              description: pick(
                '选择此浏览器中的工作台外观。',
                'Choose how the workspace looks in this browser.',
              ),
              choices: [
                { value: 'light', label: pick('浅色', 'Light'), select: onToggleTheme },
                { value: 'dark', label: pick('深色', 'Dark'), select: onToggleTheme },
              ],
              selected: theme,
            },
          ],
        },
      ],
    },
  ];

  const matchesItem = (item: SettingItem) =>
    [
      item.title,
      item.description,
      item.keywords ?? '',
      ...(item.kind === 'radio' ? item.choices.map((c) => c.label) : []),
    ].some(matches);

  const autoUpdateEnabled = Boolean(client && isAdmin && showAutoUpdate);
  const autoUpdateMatches =
    autoUpdateEnabled &&
    matches(
      '自动更新 闲时自动更新 倒计时 暂缓 跳过 升级 重启 版本 回滚 auto-update countdown snooze skip update upgrade restart',
    );
  const visible: SettingCategory[] = categories
    .map((category) => {
      if (!query || matches(category.name)) return category;
      const groups = category.groups
        .map((group) => {
          if (matches(group.title)) return group;
          const items = group.items.filter(matchesItem);
          return items.length ? { ...group, items } : null;
        })
        .filter((group): group is SettingGroup => group !== null);
      if (groups.length) return { ...category, groups };
      if (category.id === 'general' && autoUpdateMatches) return { ...category, groups: [] };
      return null;
    })
    .filter((category): category is SettingCategory => category !== null);

  const current = visible.find((item) => item.id === section) ?? visible[0];
  const plugins = pick('插件', 'Plugins');
  const showPlugins =
    onOpenPlugins &&
    matches(pick('集成 插件管理 插件配置', 'Integrations Manage plugins Plugin settings'));

  const permissionLabelMap: Record<string, string> = {
    '': pick('跟随运行时默认', 'Runtime default'),
    'full-access': pick('完全访问', 'Full access'),
    auto: pick('自动模式', 'Auto'),
    ask: pick('请求批准', 'Ask approval'),
    'read-only': pick('只读', 'Read only'),
  };
  const assistStatusSummary = [
    theme === 'dark' ? pick('深色主题', 'Dark theme') : pick('浅色主题', 'Light theme'),
    sendMode.mode === 'steer'
      ? pick('后续消息：引导', 'Follow-ups: Steer')
      : pick('后续消息：排队', 'Follow-ups: Queue'),
    ...(workspacePermission
      ? [
          pick('默认权限：', 'Default permission: ') +
            (permissionLabelMap[workspacePermission.mode ?? ''] ?? workspacePermission.mode),
        ]
      : []),
  ].join(' · ');

  const assistPresets: readonly PierAssistPreset[] = [
    {
      id: 'manage-plugins',
      label: pick('帮我安装或管理插件', 'Install or manage plugins'),
      icon: 'sliders',
      delivery: 'draft',
      intent: isEn
        ? 'Help me review installed and available AI Pier plugins, recommend useful extensions, and install or toggle them.'
        : '帮我查看已安装与可安装的 AI Pier 插件，按我的场景推荐并帮我安装或启停插件',
    },
    {
      id: 'check-providers',
      label: pick('检查模型通道连通性与可用模型', 'Check provider health & models'),
      icon: 'compass',
      delivery: 'send-if-ready',
      intent: isEn
        ? 'Use pier provider list, probe, and models to check my configured model gateways, default providers per wire API, and available models, and highlight any connectivity issues.'
        : '帮我用 pier provider list / probe / models 检查当前已配置的模型通道连通性、默认网关与可用模型，指出任何异常或可优化项',
    },
    {
      id: 'adjust-permissions',
      label: pick('调整默认派发权限策略', 'Adjust default permissions'),
      icon: 'shield',
      delivery: 'draft',
      intent: isEn
        ? 'Use pier settings get/set to inspect and adjust the workspace default dispatch permission tier (auto, ask, read-only, or full-access).'
        : '帮我用 pier settings get/set 检查并调整工作区默认派发权限档位（如 auto / ask / read-only / full-access）',
    },
  ];

  return (
    <main className="workspace-page settings-page" aria-label={pick('设置', 'Settings')}>
      <nav className="settings-nav" aria-label={pick('设置分类', 'Settings categories')}>
        <button type="button" className="settings-back" onClick={onBack}>
          <Icon name="arrowLeft" size={17} />
          {pick('返回应用', 'Back to app')}
        </button>
        <label className="settings-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={pick('搜索设置', 'Search settings')}
            placeholder={pick('搜索', 'Search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="settings-categories">
          {visible.length > 0 && <span>{pick('应用', 'App')}</span>}
          {visible.map((item) => (
            <button
              type="button"
              key={item.id}
              aria-current={item === current ? 'page' : undefined}
              onClick={() => setSection(item.id)}
            >
              <Icon name={item.icon} />
              {item.name}
            </button>
          ))}
          {(showPlugins || pluginShortcuts.length > 0) && (
            <>
              <span>{pick('集成', 'Integrations')}</span>
              {showPlugins && (
                <button type="button" onClick={onOpenPlugins}>
                  <Icon name="plugins" />
                  {plugins}
                </button>
              )}
              {pluginShortcuts.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`settings-plugin-shortcut-${item.id}`}
                  onClick={() => onOpenPluginSettings?.(item.id)}
                >
                  <Icon name="sliders" />
                  {item.name}
                </button>
              ))}
            </>
          )}
        </div>
      </nav>
      <div className="settings-body">
        <div className="page-content">
          {current ? (
            <>
              <h1>{current.name}</h1>
              {handleAssist && isAdmin && !query && (
                <div className="settings-assist-wrap">
                  <PierAssistBar
                    variant="compact"
                    testId="settings-assist-bar"
                    capability="workspace.settings"
                    targetScope="hub-local"
                    skillHint="ai-pier"
                    locale={locale}
                    theme={theme === 'dark' ? 'dark' : undefined}
                    title={pick(
                      '用独立会话让 Agent 帮你管理插件、通道或默认权限',
                      'Configure plugins, gateways, or permissions with a new Agent session',
                    )}
                    statusSummary={assistStatusSummary}
                    presets={assistPresets}
                    placeholder={pick(
                      '例：将默认权限设为请求批准',
                      'e.g. Set default permission to Ask',
                    )}
                    submitLabel={pick('让 Agent 帮我配', 'Ask Agent')}
                    inputDelivery="send-if-ready"
                    onAssist={handleAssist}
                  />
                </div>
              )}
              {current.groups.map((group) => (
                <section className="settings-group" key={group.id}>
                  <h2>{group.title}</h2>
                  {group.items.map((item) => {
                    const titleId = `setting-${item.id}-title`;
                    const descId = `setting-${item.id}-description`;
                    return (
                      <div className="settings-row" key={item.id}>
                        <div className="settings-row-copy">
                          <strong id={titleId}>{item.title}</strong>
                          <p id={descId}>{item.description}</p>
                        </div>
                        {item.kind === 'custom' ? (
                          item.control
                        ) : item.kind === 'radio' ? (
                          <div
                            className="settings-options"
                            role="radiogroup"
                            aria-labelledby={titleId}
                            aria-describedby={descId}
                          >
                            {item.choices.map((option) => (
                              <label key={option.value}>
                                <input
                                  type="radio"
                                  name={item.id}
                                  value={option.value}
                                  checked={item.selected === option.value}
                                  onChange={option.select}
                                />
                                {option.label}
                              </label>
                            ))}
                          </div>
                        ) : (
                          <button
                            type="button"
                            role="switch"
                            className="settings-switch"
                            aria-checked={item.checked}
                            aria-labelledby={titleId}
                            aria-describedby={descId}
                            data-testid={`setting-${item.id}`}
                            onClick={item.onToggle}
                          >
                            <span className="settings-switch-thumb" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </section>
              ))}
              {current.id === 'general' && autoUpdateMatches && client && (
                <AutoUpdateSettings api={client} />
              )}
            </>
          ) : showPlugins ? (
            <button type="button" className="btn" onClick={onOpenPlugins}>
              {pick('打开插件管理', 'Manage plugins')}
            </button>
          ) : (
            <p role="status">{pick('没有找到匹配的设置', 'No matching settings')}</p>
          )}
        </div>
      </div>
    </main>
  );
}
