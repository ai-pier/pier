import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import type { ThemeMode, useEditorMarkdown, useSendMode } from './orchestration.ts';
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
  sendMode,
  editorMarkdown,
  theme,
  onToggleTheme,
  onBack,
  onOpenPlugins,
  workspacePermission,
}: {
  sendMode: ReturnType<typeof useSendMode>;
  editorMarkdown: ReturnType<typeof useEditorMarkdown>;
  theme: ThemeMode;
  onToggleTheme(): void;
  onBack(): void;
  onOpenPlugins?: () => void;
  workspacePermission?: ReturnType<typeof useWorkspacePermissionDefault>;
}) {
  const { pick } = useLocale();
  const [section, setSection] = useState('general');
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const matches = (text: string) => !query || text.toLowerCase().includes(query);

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
                '任务运行时，将后续消息排到下一轮，或立即发送以引导当前任务。',
                'While a task is running, queue follow-ups for the next turn or send them immediately to steer the current task.',
              ),
              choices: [
                {
                  value: 'queue',
                  label: pick('排队', 'Queue'),
                  select: () => sendMode.change('queue'),
                },
                {
                  value: 'steer',
                  label: pick('引导', 'Steer'),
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
      ],
    },
    ...(workspacePermission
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
                      '新建会话未显式指定权限、且调用会话与通用插件策略均未给出档位时使用；会按目标运行时能力对称映射，不会越权。',
                      'Used when a new session has no explicit mode and neither the caller session nor a plugin policy supplies one; mapped to the target runtime without escalation.',
                    ),
                    keywords: 'permission 权限 档位 默认 派发 full-access auto ask read-only 只读',
                    choices: [
                      {
                        value: '',
                        label: pick('跟随运行时默认', 'Runtime default'),
                        select: () => workspacePermission.select(''),
                      },
                      {
                        value: 'full-access',
                        label: pick('完全访问', 'Full access'),
                        select: () => workspacePermission.select('full-access'),
                      },
                      {
                        value: 'auto',
                        label: pick('自动模式', 'Auto'),
                        select: () => workspacePermission.select('auto'),
                      },
                      {
                        value: 'ask',
                        label: pick('请求批准', 'Ask approval'),
                        select: () => workspacePermission.select('ask'),
                      },
                      {
                        value: 'read-only',
                        label: pick('只读', 'Read only'),
                        select: () => workspacePermission.select('read-only'),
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
      return groups.length ? { ...category, groups } : null;
    })
    .filter((category): category is SettingCategory => category !== null);

  const current = visible.find((item) => item.id === section) ?? visible[0];
  const plugins = pick('插件', 'Plugins');
  const showPlugins =
    onOpenPlugins &&
    matches(pick('集成 插件管理 插件配置', 'Integrations Manage plugins Plugin settings'));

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
          {showPlugins && (
            <>
              <span>{pick('集成', 'Integrations')}</span>
              <button type="button" onClick={onOpenPlugins}>
                <Icon name="plugins" />
                {plugins}
              </button>
            </>
          )}
        </div>
      </nav>
      <div className="settings-body">
        <div className="page-content">
          {current ? (
            <>
              <h1>{current.name}</h1>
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
                        {item.kind === 'radio' ? (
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
