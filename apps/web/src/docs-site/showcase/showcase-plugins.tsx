import { createRoot } from 'react-dom/client';
import type {
  PierSidePaneContext,
  PierWebSlotContexts,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { UiLocale } from '../../i18n.tsx';
import type { BuiltinWebPlugin } from '../../plugin-host.ts';
import type { DocsOverlayManifest } from '../docs-overlay-sanitize.ts';
import {
  getLiveMatter,
  type LiveMemoryItem,
  type LiveRuleOption,
  type MatterKey,
} from '../live-workbench-data.ts';
import { ShowcaseChannelView } from './ShowcaseChannelView.tsx';
import { ShowcaseLiveMatterStrip, ShowcaseMatterSidebar } from './ShowcaseLiveMatterStrip.tsx';
import {
  createShowcaseOverviewPlugin,
  type ShowcaseOverviewController,
} from './ShowcaseOverviewPlugin.tsx';
import {
  ShowcaseCronView,
  ShowcaseDecisionCard,
  ShowcaseUsageView,
} from './ShowcasePluginViews.tsx';
import {
  createShowcaseRetroWallPlugin,
  type ShowcaseRetroHotSwapController,
} from './ShowcaseRetroWallPlugin.tsx';
import {
  SHOWCASE_MATTER_A_LEAD_ID,
  SHOWCASE_MATTER_B_LEAD_ID,
  SHOWCASE_MATTER_SESSION_IDS,
} from './showcase-scenarios.ts';
import {
  ShowcaseFilesPane,
  ShowcaseGitPane,
  ShowcasePreviewPane,
  ShowcaseScreenPane,
  ShowcaseTerminalPane,
} from './ShowcaseWorkbenchPane.tsx';

function mountReact<Ctx>(
  container: HTMLElement,
  renderNode: (ctx: Ctx) => React.ReactNode,
  initialCtx: Ctx,
) {
  const root = createRoot(container);
  let current = initialCtx;
  const draw = () => root.render(renderNode(current));
  draw();
  return {
    update(next: Ctx) {
      current = next;
      draw();
    },
    dispose() {
      queueMicrotask(() => root.unmount());
    },
  };
}

export interface ShowcasePluginsOptions {
  readonly overlay?: DocsOverlayManifest | null;
  readonly onInjectInboundContext?: (sessionId: string, text: string) => void;
  readonly onRetroControllerReady?: (controller: ShowcaseRetroHotSwapController) => void;
  readonly onOverviewControllerReady?: (controller: ShowcaseOverviewController) => void;
}

export function createShowcasePlugins(
  locale: UiLocale,
  options: ShowcasePluginsOptions = {},
): readonly BuiltinWebPlugin[] {
  const isEn = locale === 'en';
  const overlay = options.overlay ?? null;

  const mattersPlugin: BuiltinWebPlugin = {
    id: 'matters',
    register(host) {
      let decidedChoice = '';
      const matterMemories: Record<MatterKey, LiveMemoryItem[]> = {
        matter_a: [...getLiveMatter('matter_a').initialMemories],
        matter_b: [...getLiveMatter('matter_b').initialMemories],
      };
      const appliedRuleByMatter: Record<MatterKey, string> = {
        matter_a: '',
        matter_b: '',
      };

      const rerenders = new Set<() => void>();
      const notify = () => {
        for (const fn of rerenders) fn();
        host.invalidate();
      };

      const applyLiveRule = (matterId: MatterKey, rule: LiveRuleOption) => {
        const base = getLiveMatter(matterId).initialMemories;
        matterMemories[matterId] = [
          ...base,
          {
            id: `demo-mem-${matterId}-${rule.id}`,
            tag: { zh: 'NEW', en: 'NEW' },
            title: rule.memoryTitle,
            detail: rule.memoryDetail,
            isNew: true,
          },
        ];
        appliedRuleByMatter[matterId] = rule.id;
        notify();
      };

      const offPartition = host.registerSidebarPartitioner((sessions, ctx) => {
        if (ctx?.hasActiveFilter) {
          return { hiddenSessionIds: [], hasGroups: false };
        }
        const hiddenSessionIds = sessions
          .filter((s) => SHOWCASE_MATTER_SESSION_IDS.has(s.id))
          .map((s) => s.id);
        return {
          hiddenSessionIds,
          attentionSessionIds: decidedChoice ? [] : [SHOWCASE_MATTER_A_LEAD_ID],
          hasGroups: hiddenSessionIds.length > 0,
        };
      });

      const offSidebar = host.registerSlot('sidebar.top', (container, initialCtx) => {
        const root = createRoot(container);
        let latestCtx: PierWebSlotContexts['sidebar.top'] = initialCtx;
        const draw = () =>
          root.render(
            <ShowcaseMatterSidebar
              ctx={latestCtx}
              resolvedDecision={Boolean(decidedChoice)}
              matterMemories={matterMemories}
            />,
          );
        rerenders.add(draw);
        draw();
        return {
          update(nextCtx) {
            latestCtx = nextCtx;
            draw();
          },
          dispose() {
            rerenders.delete(draw);
            queueMicrotask(() => root.unmount());
          },
        };
      });

      const offThreadTop = host.registerSlot('thread.top', (container, initialCtx) => {
        const root = createRoot(container);
        let latestCtx: PierWebSlotContexts['thread.top'] = initialCtx;
        const draw = () => {
          const sid = latestCtx.session.id;
          const liveMatterId: MatterKey | null =
            sid === SHOWCASE_MATTER_A_LEAD_ID
              ? 'matter_a'
              : sid === SHOWCASE_MATTER_B_LEAD_ID
                ? 'matter_b'
                : null;
          root.render(
            <>
              <ShowcaseDecisionCard
                ctx={latestCtx}
                decidedChoice={decidedChoice}
                onDecide={(choice) => {
                  decidedChoice = choice;
                  notify();
                }}
                onReset={() => {
                  decidedChoice = '';
                  notify();
                }}
              />
              {liveMatterId && (
                <ShowcaseLiveMatterStrip
                  ctx={latestCtx}
                  matterId={liveMatterId}
                  overlay={overlay}
                  memories={matterMemories[liveMatterId]}
                  appliedRuleId={appliedRuleByMatter[liveMatterId]}
                  onApplyRule={applyLiveRule}
                />
              )}
            </>,
          );
        };
        rerenders.add(draw);
        draw();
        return {
          update(nextCtx) {
            latestCtx = nextCtx;
            draw();
          },
          dispose() {
            rerenders.delete(draw);
            queueMicrotask(() => root.unmount());
          },
        };
      });

      return () => {
        offThreadTop();
        offSidebar();
        offPartition();
      };
    },
  };

  const cronPlugin: BuiltinWebPlugin = {
    id: 'cron',
    register(host) {
      const offView = host.registerWorkspaceView({
        id: 'automations',
        title: { zh: '定时任务', en: 'Cron' },
        description: {
          zh: '定时任务 · 周期 Cron 与一次性触发',
          en: 'Cron · Recurring & one-shot triggers',
        },
        icon: 'sparkles',
        order: 20,
        mount: (el, ctx) =>
          mountReact<PierWorkspaceViewContext>(el, (c) => <ShowcaseCronView ctx={c} />, ctx),
      });
      const offCmd = host.registerCommand({
        id: 'open-automations',
        title: isEn ? 'Open Cron Schedules' : '打开定时任务调度',
        subtitle: isEn ? 'Recurring 5-field cron & one-shot jobs' : '周期 Cron 与一次性触发任务',
        group: isEn ? 'Plugins' : '插件',
        run: () => host.openWorkspaceView('automations'),
      });
      return () => {
        offCmd();
        offView();
      };
    },
  };

  const usagePlugin: BuiltinWebPlugin = {
    id: 'usage',
    register(host) {
      const offView = host.registerWorkspaceView({
        id: 'dashboard',
        title: { zh: '用量', en: 'Usage' },
        description: {
          zh: '用量 · 跨设备多通道 Token 用量统计',
          en: 'Usage · Cross-device multi-channel token usage',
        },
        icon: 'barChart',
        order: 30,
        placement: 'secondary',
        mount: (el, ctx) =>
          mountReact<PierWorkspaceViewContext>(el, (c) => <ShowcaseUsageView ctx={c} />, ctx),
      });
      const offCmd = host.registerCommand({
        id: 'open-usage',
        title: isEn ? 'Open Token Usage Dashboard' : '打开 Token 用量统计',
        subtitle: isEn ? 'Cross-device & gateway breakdown' : '按设备与模型通道查看用量',
        group: isEn ? 'Plugins' : '插件',
        run: () => host.openWorkspaceView('dashboard'),
      });
      return () => {
        offCmd();
        offView();
      };
    },
  };

  const filesPlugin: BuiltinWebPlugin = {
    id: 'files',
    register(host) {
      const offTab = host.registerSidePaneTab({
        id: 'files',
        title: isEn ? 'Files' : '文件',
        icon: 'file',
        order: 15,
        keepMounted: true,
        isVisible: (ctx) => Boolean(ctx.sessionId || ctx.cwd),
        mount: (el, ctx) =>
          mountReact<PierSidePaneContext>(el, (c) => <ShowcaseFilesPane ctx={c} />, ctx),
      });
      const offCmd = host.registerCommand({
        id: 'open-files',
        title: isEn ? 'Open Workspace Files' : '打开工作区文件',
        group: isEn ? 'Workbench' : '工作台',
        when: () => Boolean(host.getState().selectedSessionId),
        run: () => host.openSidePaneTab('files'),
      });
      return () => {
        offCmd();
        offTab();
      };
    },
  };

  const gitPlugin: BuiltinWebPlugin = {
    id: 'git',
    register(host) {
      const repoCache = new Map<string, boolean>();
      const probeKey = (deviceId?: string, cwd?: string) =>
        cwd?.trim() ? `${deviceId || 'local'}\0${cwd.trim()}` : '';

      const offTab = host.registerSidePaneTab({
        id: 'git',
        title: 'Git',
        icon: 'code',
        order: 25,
        keepMounted: true,
        isVisible(ctx) {
          const key = probeKey(ctx.deviceId, ctx.cwd);
          return key ? repoCache.get(key) === true : false;
        },
        watchVisibility(ctx, notify) {
          const sessionId = ctx.sessionId?.trim();
          const key = probeKey(ctx.deviceId, ctx.cwd);
          if (!sessionId || !key || repoCache.has(key)) return;
          const controller = new AbortController();
          void host
            .request<{ isGitRepo: boolean }>(
              `/api/plugins/git/status?sessionId=${encodeURIComponent(sessionId)}`,
              { signal: controller.signal },
            )
            .then((res) => {
              if (controller.signal.aborted) return;
              const isRepo = Boolean(res?.isGitRepo);
              const prev = repoCache.get(key);
              repoCache.set(key, isRepo);
              if (prev !== isRepo) notify();
            })
            .catch(() => {});
          return () => controller.abort();
        },
        mount: (el, ctx) =>
          mountReact<PierSidePaneContext>(el, (c) => <ShowcaseGitPane ctx={c} />, ctx),
      });
      const offCmd = host.registerCommand({
        id: 'open-git-review',
        title: isEn ? 'Open Git Diff Review' : '打开 Git Diff 评审',
        group: 'Git',
        when: () => {
          const state = host.getState();
          const cur = state.sessions.find((s) => s.id === state.selectedSessionId);
          return cur ? repoCache.get(probeKey(cur.device?.id, cur.cwd)) === true : false;
        },
        run: () => host.openSidePaneTab('git'),
      });
      return () => {
        repoCache.clear();
        offCmd();
        offTab();
      };
    },
  };

  const terminalPlugin: BuiltinWebPlugin = {
    id: 'terminal',
    register(host) {
      const offTab = host.registerSidePaneTab({
        id: 'terminal',
        title: isEn ? 'Terminal' : '终端',
        icon: 'terminal',
        order: 20,
        keepMounted: true,
        isVisible: (ctx) => Boolean(ctx.sessionId || ctx.cwd),
        mount: (el, ctx) =>
          mountReact<PierSidePaneContext>(el, (c) => <ShowcaseTerminalPane ctx={c} />, ctx),
      });
      return () => offTab();
    },
  };

  const previewPlugin: BuiltinWebPlugin = {
    id: 'preview',
    register(host) {
      const offTab = host.registerSidePaneTab({
        id: 'preview',
        title: isEn ? 'Preview' : '预览',
        icon: 'browser',
        order: 27,
        keepMounted: true,
        isVisible: (ctx) => Boolean(ctx.sessionId || ctx.cwd),
        mount: (el, ctx) =>
          mountReact<PierSidePaneContext>(el, (c) => <ShowcasePreviewPane ctx={c} />, ctx),
      });
      return () => offTab();
    },
  };

  const screenPlugin: BuiltinWebPlugin = {
    id: 'screen',
    register(host) {
      const offTab = host.registerSidePaneTab({
        id: 'screen',
        title: isEn ? 'Screen' : '屏幕',
        icon: 'preview',
        order: 28,
        keepMounted: true,
        isVisible: (ctx) => Boolean(ctx.sessionId),
        mount: (el, ctx) =>
          mountReact<PierSidePaneContext>(el, (c) => <ShowcaseScreenPane ctx={c} />, ctx),
      });
      return () => offTab();
    },
  };

  const retroWallPlugin = createShowcaseRetroWallPlugin(locale, options.onRetroControllerReady);
  // Registered first so its on-demand hint sits at the very top of the sidebar.
  const overviewPlugin = createShowcaseOverviewPlugin(options.onOverviewControllerReady);

  const basePlugins: BuiltinWebPlugin[] = [
    overviewPlugin,
    mattersPlugin,
    cronPlugin,
    usagePlugin,
    filesPlugin,
    terminalPlugin,
    gitPlugin,
    previewPlugin,
    screenPlugin,
    retroWallPlugin,
  ];

  const channelTab = overlay?.demoChannelTab;
  if (channelTab) {
    basePlugins.push({
      id: channelTab.id,
      register(host) {
        const offView = host.registerWorkspaceView({
          id: 'bridge',
          title: channelTab.tabLabel,
          description: {
            zh: `${channelTab.tabLabel.zh} · ${channelTab.pageTitle.zh}`,
            en: `${channelTab.tabLabel.en} · ${channelTab.pageTitle.en}`,
          },
          icon: 'bell',
          order: 15,
          mount: (el, ctx) =>
            mountReact<PierWorkspaceViewContext>(
              el,
              (c) => (
                <ShowcaseChannelView
                  ctx={c}
                  tab={channelTab}
                  onJumpSession={(sessionId, inboundContext) => {
                    if (inboundContext) {
                      options.onInjectInboundContext?.(sessionId, inboundContext);
                    }
                    host.selectSession(sessionId);
                  }}
                />
              ),
              ctx,
            ),
        });
        return () => offView();
      },
    });
  }

  return basePlugins;
}
