import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import type { ThemeMode, useSendMode } from './orchestration.ts';

export function SettingsPage({
  sendMode,
  theme,
  onToggleTheme,
  onBack,
  onOpenPlugins,
}: {
  sendMode: ReturnType<typeof useSendMode>;
  theme: ThemeMode;
  onToggleTheme(): void;
  onBack(): void;
  onOpenPlugins?: () => void;
}) {
  const { pick } = useLocale();
  const [section, setSection] = useState('general');
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(query);
  const categories = [
    {
      id: 'general',
      icon: 'settings',
      name: pick('常规', 'General'),
      group: pick('编辑器', 'Editor'),
      title: pick('后续消息处理方式', 'Follow-up messages'),
      description: pick(
        '任务运行时，将后续消息排到下一轮，或立即发送以引导当前任务。',
        'While a task is running, queue follow-ups for the next turn or send them immediately to steer the current task.',
      ),
      choices: [
        { value: 'queue', label: pick('排队', 'Queue'), select: () => sendMode.change('queue') },
        { value: 'steer', label: pick('引导', 'Steer'), select: () => sendMode.change('steer') },
      ],
      selected: sendMode.mode,
    },
    {
      id: 'appearance',
      icon: 'sun',
      name: pick('外观', 'Appearance'),
      group: pick('主题', 'Theme'),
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
  ] as const;
  const visible = categories.filter((item) =>
    [item.name, item.group, item.title, item.description, ...item.choices.map((c) => c.label)].some(
      matches,
    ),
  );
  const current = visible.find((item) => item.id === section) ?? visible[0];
  const plugins = pick('插件', 'Plugins');
  const showPlugins =
    onOpenPlugins && matches(pick('集成 插件管理', 'Integrations Manage plugins'));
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
              <h2>{current.group}</h2>
              <div className="settings-row">
                <div>
                  <strong id="setting-title">{current.title}</strong>
                  <p id="setting-description">{current.description}</p>
                </div>
                <div
                  className="settings-options"
                  role="radiogroup"
                  aria-labelledby="setting-title"
                  aria-describedby="setting-description"
                >
                  {current.choices.map((option) => (
                    <label key={option.value}>
                      <input
                        type="radio"
                        name={current.id}
                        value={option.value}
                        checked={current.selected === option.value}
                        onChange={option.select}
                      />
                      {option.label}
                    </label>
                  ))}
                </div>
              </div>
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
