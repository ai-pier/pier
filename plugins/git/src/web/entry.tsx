import { createRoot } from 'react-dom/client';
import type { PierSidePaneContext, PierWebPluginHost } from '@ai-pier/core/plugin';
import { GitPane } from './GitPane.tsx';

function detectInitialLocale(): 'zh' | 'en' {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang || '';
    if (/^en\b/i.test(lang)) return 'en';
    if (/^zh\b/i.test(lang)) return 'zh';
  }
  return 'zh';
}

export function register(host: PierWebPluginHost) {
  const initialLocale = detectInitialLocale();
  const isEn = initialLocale === 'en';

  const offCommand = host.registerCommand({
    id: 'open-git-review',
    title: isEn ? 'Open Git Diff Review' : '打开 Git Diff 评审面板',
    subtitle: isEn
      ? 'Inspect branch status, unified diffs, line comments, and local commits'
      : '查看分支状态、Unified Diff、行级评审批注与本地提交',
    shortcut: 'Alt+Shift+G',
    group: 'Git',
    when: () => Boolean(host.getState().selectedSessionId),
    run: () => {
      host.openSidePaneTab('git');
    },
  });

  const offTab = host.registerSidePaneTab({
    id: 'git',
    title: 'Git',
    icon: 'code',
    order: 25,
    keepMounted: true,
    isVisible(ctx) {
      return Boolean(ctx.sessionId);
    },
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier git plugin render failed'),
      });
      const render = (nextCtx: PierSidePaneContext) => {
        root.render(<GitPane ctx={nextCtx} />);
      };
      render(initialCtx);
      return {
        update(nextCtx) {
          render(nextCtx);
        },
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  return () => {
    offTab();
    offCommand();
  };
}
