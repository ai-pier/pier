import { createRoot } from 'react-dom/client';
import type {
  PierWebPluginHost,
  PierWebState,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import { CronView } from './CronView.tsx';

export function register(host: PierWebPluginHost) {
  const unregisterView = host.registerWorkspaceView({
    id: 'automations',
    title: { zh: '定时任务', en: 'Automations' },
    description: {
      zh: '定时与自动化任务调度',
      en: 'Scheduled cron & one-shot automations',
    },
    icon: 'sparkles',
    order: 40,
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier cron view render failed'),
      });
      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let currentState: PierWebState = host.getState();

      const render = () => {
        root.render(
          <CronView
            client={currentCtx.client}
            locale={currentCtx.locale}
            theme={currentCtx.theme}
            sessions={currentState.sessions}
            selectedSessionId={currentState.selectedSessionId}
            devices={currentState.devices}
            runtimes={currentState.runtimes}
            onSelectSession={(sessionId) => currentCtx.selectSession(sessionId)}
            onAssist={
              host.configureWithCoordinator
                ? (request) => host.configureWithCoordinator!(request)
                : undefined
            }
          />,
        );
      };

      const unsubscribe = host.subscribe(() => {
        currentState = host.getState();
        render();
      });

      render();

      return {
        update(nextCtx) {
          currentCtx = nextCtx;
          currentState = host.getState();
          render();
        },
        dispose() {
          unsubscribe();
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  const unregisterCommand = host.registerCommand({
    id: 'open-automations',
    title: 'Automations / 定时任务',
    subtitle: 'Open scheduled Cron & one-shot tasks',
    group: 'Plugins',
    run: () => host.openWorkspaceView('automations'),
  });

  return () => {
    unregisterCommand();
    unregisterView();
  };
}
