import { createRoot } from 'react-dom/client';
import type { PierSidePaneContext, PierWebSlotContexts } from '@ai-pier/core/plugin';
import { Icon } from '../../Icon.tsx';
import type { UiLocale } from '../../i18n.tsx';
import type { BuiltinWebPlugin } from '../../plugin-host.ts';
import {
  buildRetroItemFromMessage,
  createInitialRetroWallItems,
  RETRO_PLUGIN_ID,
  transformRetroBubble,
  type RetroWallItem,
} from './retro-wall-source.ts';
import {
  RetroPinIcon,
  ShowcaseRetroSourceDrawer,
  ShowcaseRetroWallPanel,
} from './ShowcaseRetroWallPanel.tsx';

export interface ShowcaseRetroHotSwapController {
  readonly activateStep: () => void;
  readonly deactivateStep: () => void;
}

function isNarrowViewport(): boolean {
  return typeof window !== 'undefined' && window.innerWidth <= 760;
}

function ShowcaseDemoHotSwapBar({
  locale,
  isEn,
  enabled,
  itemCount,
  statusMessage,
  sourceOpen,
  onToggle,
  onOpenWall,
  onOpenSource,
  onCloseSource,
}: {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly enabled: boolean;
  readonly itemCount: number;
  readonly statusMessage: string;
  readonly sourceOpen: boolean;
  readonly onToggle: () => void;
  readonly onOpenWall: () => void;
  readonly onOpenSource: () => void;
  readonly onCloseSource: () => void;
}) {
  return (
    <>
      <div
        className={'rw-hotswap-bar is-demo-strip' + (enabled ? ' is-active' : '')}
        data-testid="demo-retro-hotswap-bar"
        data-retro-enabled={enabled ? 'true' : 'false'}
      >
        <div className="rw-hotswap-info">
          <span className="rw-hotswap-badge">{RETRO_PLUGIN_ID}</span>
          <span className="rw-hotswap-desc">
            {statusMessage ||
              (enabled
                ? isEn
                  ? 'Hot-swapped via registerBubbleTransformer · registerMessageActionProvider · registerSidePaneTab'
                  : '已实时挂载：气泡胶囊 + 消息按钮 + 右侧复盘墙（关闭瞬间还原且保留收藏）'
                : isEn
                  ? 'Custom plugin hot-swap demo · toggle to modify theme, actions & side pane'
                  : '自写插件热插拔演示 · 一键启用改样式、改交互、改功能')}
          </span>
        </div>
        <div className="rw-hotswap-actions">
          <button
            type="button"
            className={'rw-toggle-btn' + (enabled ? ' is-enabled' : '')}
            data-testid="demo-retro-toggle-btn"
            aria-pressed={enabled}
            onClick={onToggle}
          >
            {enabled
              ? isEn
                ? 'Disable Plugin (Restore Pure UI)'
                : '关闭插件（恢复纯净原貌）'
              : isEn
                ? `Enable Custom Plugin (${RETRO_PLUGIN_ID})`
                : `启用自写插件（${RETRO_PLUGIN_ID}）`}
          </button>
          {enabled && (
            <button
              type="button"
              className="rw-mini-btn"
              data-testid="demo-retro-open-wall-btn"
              onClick={onOpenWall}
            >
              <RetroPinIcon size={12} />
              <span>{isEn ? `Retro Wall (${itemCount})` : `复盘收藏墙 (${itemCount})`}</span>
            </button>
          )}
          <button
            type="button"
            className="rw-mini-btn"
            data-testid="demo-retro-source-btn"
            onClick={onOpenSource}
          >
            <Icon name="code" size={12} />
            <span>{isEn ? 'View Plugin Source (~25 lines)' : '查看插件源码（~25 行）'}</span>
          </button>
        </div>
      </div>
      {sourceOpen && (
        <ShowcaseRetroSourceDrawer locale={locale} isEn={isEn} onClose={onCloseSource} />
      )}
    </>
  );
}

export function createShowcaseRetroWallPlugin(
  locale: UiLocale,
  onControllerReady?: (controller: ShowcaseRetroHotSwapController) => void,
): BuiltinWebPlugin {
  const isEn = locale === 'en';
  return {
    id: RETRO_PLUGIN_ID,
    register(host) {
      let stepVisible = false;
      let enabled = false;
      let sourceOpen = false;
      let statusMessage = '';
      let statusTimer: number | null = null;
      let items: RetroWallItem[] = createInitialRetroWallItems();
      let activePaneClose: (() => void) | null = null;

      const rerenders = new Set<() => void>();
      const visibilityNotifiers = new Set<() => void>();

      const notifyAll = () => {
        for (const fn of rerenders) fn();
        host.invalidate();
      };

      const notifyVisibility = () => {
        for (const fn of visibilityNotifiers) fn();
        host.invalidateSidePaneTabs();
      };

      const flashStatus = (msg: string) => {
        statusMessage = msg;
        if (statusTimer !== null) window.clearTimeout(statusTimer);
        statusTimer = window.setTimeout(() => {
          statusMessage = '';
          statusTimer = null;
          notifyAll();
        }, 3200);
      };

      const syncThemeAttr = () => {
        if (typeof document === 'undefined') return;
        if (enabled) document.documentElement.dataset.retroPlugin = 'active';
        else delete document.documentElement.dataset.retroPlugin;
      };

      const setPluginEnabled = (next: boolean) => {
        if (enabled === next) return;
        enabled = next;
        if (!next) {
          sourceOpen = false;
          activePaneClose?.();
          activePaneClose = null;
          flashStatus(
            isEn
              ? `Disabled ${RETRO_PLUGIN_ID} — pure UI restored (saved cards retained)`
              : `已关闭 ${RETRO_PLUGIN_ID}，工作台已恢复纯净原貌（已收藏卡片保留）`,
          );
        } else {
          flashStatus(
            isEn
              ? `Mounted ${RETRO_PLUGIN_ID} — theme, bubble pills, actions & Retro Wall live`
              : `已热挂载 ${RETRO_PLUGIN_ID}：主题、气泡胶囊、消息按钮与复盘墙实时生效`,
          );
        }
        syncThemeAttr();
        notifyVisibility();
        notifyAll();
        if (next && !isNarrowViewport()) {
          host.openSidePaneTab('retro-wall');
        }
      };

      const saveItem = (retroId: string, text: string, sessionTitle: string) => {
        if (items.some((item) => item.id === retroId)) {
          flashStatus(
            isEn ? 'Already in Retro Wall (deduped)' : '该条结论已在复盘收藏墙中（自动去重）',
          );
          notifyAll();
          return;
        }
        const created = buildRetroItemFromMessage(
          retroId,
          text,
          { zh: sessionTitle || '当前会话', en: sessionTitle || 'Active Thread' },
          { zh: '复盘结论', en: 'Retro Takeaway' },
        );
        items = [created, ...items];
        flashStatus(isEn ? 'Saved to Retro Wall' : '已收入右侧复盘收藏墙');
        notifyAll();
      };

      const removeItem = (id: string) => {
        items = items.filter((item) => item.id !== id);
        flashStatus(isEn ? 'Removed from Retro Wall' : '已从复盘收藏墙移出');
        notifyAll();
      };

      onControllerReady?.({
        activateStep() {
          stepVisible = true;
          notifyAll();
        },
        deactivateStep() {
          stepVisible = false;
          notifyAll();
        },
      });

      const offBubble = host.registerBubbleTransformer((text) =>
        enabled ? transformRetroBubble(text, locale) : { text },
      );

      const offActions = host.registerMessageActionProvider((ctx) => {
        if (!enabled) return undefined;
        const first = ctx.excerpts[0];
        if (!first || first.role !== 'assistant') return undefined;
        const retroId = `retro-${first.messageIds[0] ?? 'msg'}`;
        const saved = items.some((item) => item.id === retroId);
        return [
          {
            id: 'save-retro-wall',
            icon: 'bookmark',
            label: saved
              ? isEn
                ? 'Saved to Retro Wall'
                : '已收进复盘墙'
              : isEn
                ? 'Save to Retro Wall'
                : '收进复盘墙',
            tone: 'primary',
            title: isEn
              ? 'Save conclusion to Retro Wall via registerMessageActionProvider'
              : '通过 registerMessageActionProvider 收进复盘收藏墙',
            onSelect: () => {
              saveItem(retroId, first.text, ctx.session.title);
              if (!isNarrowViewport()) {
                host.openSidePaneTab('retro-wall');
              }
            },
          },
        ];
      });

      const offPane = host.registerSidePaneTab({
        id: 'retro-wall',
        title: isEn ? 'Retro Wall' : '复盘收藏墙',
        icon: 'sparkles',
        order: 5,
        keepMounted: true,
        isVisible: () => enabled,
        watchVisibility(_ctx, notify) {
          visibilityNotifiers.add(notify);
          return () => visibilityNotifiers.delete(notify);
        },
        mount(container, initialCtx) {
          const root = createRoot(container);
          let latestCtx: PierSidePaneContext = initialCtx;
          activePaneClose = () => latestCtx.close();
          const draw = () => {
            root.render(
              <ShowcaseRetroWallPanel
                locale={latestCtx.locale}
                isEn={latestCtx.locale === 'en'}
                items={items}
                statusMessage={statusMessage}
                onRemoveItem={removeItem}
                onOpenSource={() => {
                  sourceOpen = true;
                  notifyAll();
                }}
                compact
              />,
            );
          };
          rerenders.add(draw);
          draw();
          return {
            update(nextCtx) {
              latestCtx = nextCtx;
              activePaneClose = () => latestCtx.close();
              draw();
            },
            dispose() {
              rerenders.delete(draw);
              activePaneClose = null;
              queueMicrotask(() => root.unmount());
            },
          };
        },
      });

      const offThreadTop = host.registerSlot('thread.top', (container, initialCtx) => {
        const root = createRoot(container);
        let latestCtx: PierWebSlotContexts['thread.top'] = initialCtx;
        const draw = () => {
          if (!stepVisible && !enabled) {
            root.render(null);
            return;
          }
          root.render(
            <ShowcaseDemoHotSwapBar
              locale={latestCtx.locale}
              isEn={latestCtx.isEn}
              enabled={enabled}
              itemCount={items.length}
              statusMessage={statusMessage}
              sourceOpen={sourceOpen}
              onToggle={() => setPluginEnabled(!enabled)}
              onOpenWall={() => host.openSidePaneTab('retro-wall')}
              onOpenSource={() => {
                sourceOpen = true;
                notifyAll();
              }}
              onCloseSource={() => {
                sourceOpen = false;
                notifyAll();
              }}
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

      return () => {
        if (statusTimer !== null) window.clearTimeout(statusTimer);
        enabled = false;
        syncThemeAttr();
        offThreadTop();
        offPane();
        offActions();
        offBubble();
      };
    },
  };
}
