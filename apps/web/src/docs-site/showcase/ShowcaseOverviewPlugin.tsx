import { createRoot, type Root } from 'react-dom/client';
import type {
  PierWebSlot,
  PierWebSlotContexts,
  PierWorkspaceViewContext,
} from '@ai-pier/core/plugin';
import type { UiLocale } from '../../i18n.tsx';
import type { BuiltinWebPlugin } from '../../plugin-host.ts';
import {
  OVERVIEW_COPY,
  OVERVIEW_EMPTY_DECISIONS,
  pendingOverviewCount,
  type OverviewDecisions,
} from '../live-workbench-overview-data.ts';
import { OverviewDecisionBoard, OverviewHint } from './OverviewDecisionBoard.tsx';
import {
  SHOWCASE_OVERVIEW_PLUGIN_ID,
  SHOWCASE_OVERVIEW_VIEW_ID,
  SHOWCASE_PRIMARY_SESSION_ID,
} from './showcase-scenarios.ts';

export interface ShowcaseOverviewController {
  readonly activateStep: () => void;
  readonly deactivateStep: () => void;
}

type HintSlot = Extract<PierWebSlot, 'sidebar.top' | 'thread.top'>;

/**
 * Demo Step 05 "Overview". It never registers a workspace view up front, so
 * steps 01–04 show no Overview entry at all. Entering Step 05 surfaces one
 * light hint; "Open Overview" registers the view on demand and opens it.
 * Leaving the step (or "Restore hidden state") unregisters it again.
 */
export function createShowcaseOverviewPlugin(
  onControllerReady?: (controller: ShowcaseOverviewController) => void,
): BuiltinWebPlugin {
  return {
    id: SHOWCASE_OVERVIEW_PLUGIN_ID,
    register(host) {
      let stepActive = false;
      let decisions: OverviewDecisions = OVERVIEW_EMPTY_DECISIONS;
      let offView: (() => void) | null = null;
      const rerenders = new Set<() => void>();

      const notify = () => {
        for (const fn of rerenders) fn();
        host.invalidate();
      };

      const setDecisions = (next: OverviewDecisions) => {
        decisions = next;
        notify();
      };

      const unregisterView = () => {
        if (!offView) return false;
        offView();
        offView = null;
        return true;
      };

      const restoreHidden = (returnToConsole: boolean) => {
        decisions = OVERVIEW_EMPTY_DECISIONS;
        if (returnToConsole) host.selectSession(SHOWCASE_PRIMARY_SESSION_ID);
        unregisterView();
        notify();
      };

      const openOverview = () => {
        offView ??= host.registerWorkspaceView({
          id: SHOWCASE_OVERVIEW_VIEW_ID,
          title: OVERVIEW_COPY.title,
          description: {
            zh: '总览 · 多个事项的待拍板一起处理',
            en: 'Overview · handle pending decisions across Matters together',
          },
          icon: 'layers',
          order: 5,
          getBadgeCount: () => pendingOverviewCount(decisions) || undefined,
          mount(container, initialCtx) {
            const root = createRoot(container);
            let latestCtx: PierWorkspaceViewContext = initialCtx;
            const draw = () =>
              root.render(
                <div className="sc-ov-view" data-testid="demo-ov-view">
                  <OverviewDecisionBoard
                    locale={latestCtx.locale}
                    decisions={decisions}
                    onDecisionsChange={setDecisions}
                    onReplay={() => setDecisions(OVERVIEW_EMPTY_DECISIONS)}
                    onRestore={() => restoreHidden(true)}
                  />
                </div>,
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
          },
        });
        notify();
        host.openWorkspaceView(SHOWCASE_OVERVIEW_VIEW_ID);
      };

      onControllerReady?.({
        activateStep() {
          stepActive = true;
          notify();
        },
        deactivateStep() {
          stepActive = false;
          restoreHidden(false);
        },
      });

      const registerHint = <K extends HintSlot>(slot: K, placement: string) =>
        host.registerSlot(slot, (container, initialCtx) => {
          const root: Root = createRoot(container);
          let latestCtx: PierWebSlotContexts[K] = initialCtx;
          const draw = () => {
            if (!stepActive || offView) {
              root.render(null);
              return;
            }
            const locale: UiLocale = latestCtx.isEn ? 'en' : 'zh';
            root.render(
              <OverviewHint
                locale={locale}
                pending={pendingOverviewCount(decisions)}
                placement={placement}
                onOpen={openOverview}
              />,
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

      const offSidebar = registerHint('sidebar.top', 'sidebar');
      const offThread = registerHint('thread.top', 'thread');

      return () => {
        unregisterView();
        offThread();
        offSidebar();
      };
    },
  };
}
