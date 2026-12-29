import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import {
  docBySlug,
  mergeTopologyFlowHops,
  mergeTopologyNodes,
  type DocNavItem,
  type DocSlug,
  type DocsOverlayManifest,
} from './catalog.ts';
import { archLayers, archViews } from './arch-data-layers.ts';
import { topologyFlowHops, topologyNodes } from './arch-data-topology.ts';
import { engineeringInvariants, intrusionModes } from './arch-data-deep.ts';
import type {
  ArchViewId,
  IntrusionModeId,
  IntrusionStageId,
  LayerId,
  TopologyNodeId,
} from './arch-types.ts';
import {
  LayerInspector,
  LayersCanvas,
  TopologyCanvas,
  TopologyInspector,
} from './arch-views/LayersAndTopologyView.tsx';
import {
  IntrusionCanvas,
  IntrusionInspector,
  InvariantInspector,
  InvariantsCanvas,
} from './arch-views/IntrusionAndInvariantsView.tsx';

export function isArchViewId(value: string | undefined): value is ArchViewId {
  return (
    value === 'layers' || value === 'topology' || value === 'intrusion' || value === 'invariants'
  );
}

export function ArchitectureInteractive({
  locale,
  activeView,
  overlay,
  visibleDocBySlug,
  onSelectView,
  onNavigateHome,
  onNavigateDoc,
}: {
  locale: UiLocale;
  activeView: ArchViewId;
  overlay?: DocsOverlayManifest | null;
  visibleDocBySlug?: ReadonlyMap<DocSlug, DocNavItem>;
  onSelectView: (view: ArchViewId) => void;
  onNavigateHome: () => void;
  onNavigateDoc: (slug: DocSlug) => void;
}) {
  const isEn = locale === 'en';
  const [selectedLayerId, setSelectedLayerId] = useState<LayerId>('presentation');
  const [selectedPackageId, setSelectedPackageId] = useState<string | null>(null);
  const [selectedTopoNodeId, setSelectedTopoNodeId] = useState<TopologyNodeId>('hub');
  const [intrusionModeId, setIntrusionModeId] = useState<IntrusionModeId>('standalone');
  const [intrusionStageId, setIntrusionStageId] = useState<IntrusionStageId>('prompt');
  const [selectedInvariantId, setSelectedInvariantId] = useState<string>(
    engineeringInvariants[0]!.id,
  );
  const tabRefs = useRef<Partial<Record<ArchViewId, HTMLButtonElement | null>>>({});

  const viewIndex = archViews.findIndex((item) => item.id === activeView);
  const currentView = archViews[viewIndex >= 0 ? viewIndex : 0]!;

  useEffect(() => {
    const activeTabEl = tabRefs.current[currentView.id];
    const rail = activeTabEl?.parentElement;
    if (rail && rail.scrollWidth > rail.clientWidth) {
      activeTabEl.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' });
    }
  }, [currentView.id]);

  const stepView = useCallback(
    (delta: -1 | 1) => {
      const nextIndex = (viewIndex + delta + archViews.length) % archViews.length;
      const target = archViews[nextIndex];
      if (target) onSelectView(target.id);
    },
    [viewIndex, onSelectView],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepView(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepView(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [stepView]);

  const visibleTopologyNodes = useMemo(() => mergeTopologyNodes(topologyNodes, overlay), [overlay]);
  const visibleTopologyFlowHops = useMemo(
    () => mergeTopologyFlowHops(topologyFlowHops, overlay),
    [overlay],
  );

  const activeLayer = archLayers.find((item) => item.id === selectedLayerId) ?? archLayers[0]!;
  const activeTopoNode =
    visibleTopologyNodes.find((item) => item.id === selectedTopoNodeId) ?? visibleTopologyNodes[0]!;
  const activeIntrusionMode =
    intrusionModes.find((item) => item.id === intrusionModeId) ?? intrusionModes[0]!;
  const activeIntrusionStage =
    activeIntrusionMode.stages.find((item) => item.id === intrusionStageId) ??
    activeIntrusionMode.stages[0]!;
  const activeInvariant =
    engineeringInvariants.find((item) => item.id === selectedInvariantId) ??
    engineeringInvariants[0]!;

  return (
    <main className="arch-shell" data-testid="arch-interactive-root">
      <div className="arch-topbar">
        <button type="button" className="quiet-link-btn" onClick={onNavigateHome}>
          {isEn ? '← Back to Overview' : '← 返回首页概览'}
        </button>
        <div className="arch-topbar-actions">
          <span className="arch-kbd-hint" aria-hidden="true">
            <kbd>←</kbd>
            <kbd>→</kbd>
            <span>{isEn ? 'Switch views' : '切换章节'}</span>
          </span>
          {!visibleDocBySlug || visibleDocBySlug.has('architecture') ? (
            <button
              type="button"
              className="quiet-link-btn"
              data-testid="arch-full-doc-link"
              onClick={() => onNavigateDoc('architecture')}
            >
              {isEn ? 'Full Architecture Docs →' : '完整架构与嵌入文档 →'}
            </button>
          ) : docBySlug.get('architecture')?.githubPath?.[locale] ? (
            <a
              className="quiet-link-btn"
              data-testid="arch-full-doc-link"
              href={`https://github.com/ai-pier/pier/blob/main/${docBySlug.get('architecture')!.githubPath![locale]}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {isEn ? 'Full Architecture Docs ↗' : '完整架构与嵌入文档 ↗'}
            </a>
          ) : null}
        </div>
      </div>

      <header className="arch-hero">
        <div className="arch-hero-eyebrow">
          <span>{isEn ? 'Interactive Architecture Explorer' : 'AI Pier 交互式架构总览'}</span>
          <span>·</span>
          <span>{isEn ? '100% Grounded in Real Codebase' : '忠于真实代码与协议边界'}</span>
        </div>
        <h1>{currentView.headline[locale]}</h1>
        <p>{currentView.subtitle[locale]}</p>
      </header>

      <div
        className="arch-tabs-rail"
        role="tablist"
        aria-label={isEn ? 'Architecture views' : '架构视图切换'}
      >
        {archViews.map((view) => {
          const isActive = view.id === currentView.id;
          return (
            <button
              key={view.id}
              ref={(el) => {
                tabRefs.current[view.id] = el;
              }}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-testid={`arch-tab-${view.id}`}
              className={'arch-tab-btn' + (isActive ? ' is-active' : '')}
              onClick={() => onSelectView(view.id)}
            >
              <span className="arch-tab-idx">{view.index}</span>
              <Icon name={view.icon} size={14} />
              <span className="arch-tab-label">{view.label[locale]}</span>
            </button>
          );
        })}
      </div>

      <section className="arch-stage" aria-live="polite">
        <div className="arch-canvas-col">
          {currentView.id === 'layers' && (
            <LayersCanvas
              locale={locale}
              selectedLayerId={selectedLayerId}
              selectedPackageId={selectedPackageId}
              onSelectLayer={(layerId, pkgId) => {
                setSelectedLayerId(layerId);
                setSelectedPackageId(pkgId ?? null);
              }}
            />
          )}
          {currentView.id === 'topology' && (
            <TopologyCanvas
              locale={locale}
              nodes={visibleTopologyNodes}
              flowHops={visibleTopologyFlowHops}
              selectedNodeId={selectedTopoNodeId}
              onSelectNode={setSelectedTopoNodeId}
            />
          )}
          {currentView.id === 'intrusion' && (
            <IntrusionCanvas
              locale={locale}
              modeId={intrusionModeId}
              stageId={intrusionStageId}
              onChangeMode={setIntrusionModeId}
              onSelectStage={setIntrusionStageId}
            />
          )}
          {currentView.id === 'invariants' && (
            <InvariantsCanvas
              locale={locale}
              selectedId={selectedInvariantId}
              onSelectInvariant={setSelectedInvariantId}
            />
          )}
        </div>

        <aside
          className="arch-inspector-col"
          aria-label={isEn ? 'Architecture details inspector' : '架构节点详情面板'}
          data-testid="arch-inspector"
        >
          {currentView.id === 'layers' && (
            <LayerInspector
              locale={locale}
              layer={activeLayer}
              selectedPackageId={selectedPackageId}
              visibleDocBySlug={visibleDocBySlug}
              onNavigateDoc={onNavigateDoc}
            />
          )}
          {currentView.id === 'topology' && (
            <TopologyInspector
              locale={locale}
              node={activeTopoNode}
              visibleDocBySlug={visibleDocBySlug}
              onNavigateDoc={onNavigateDoc}
            />
          )}
          {currentView.id === 'intrusion' && (
            <IntrusionInspector
              locale={locale}
              mode={activeIntrusionMode}
              stage={activeIntrusionStage}
              onToggleMode={() =>
                setIntrusionModeId((prev) => (prev === 'standalone' ? 'matters' : 'standalone'))
              }
              onNavigateDoc={onNavigateDoc}
            />
          )}
          {currentView.id === 'invariants' && (
            <InvariantInspector
              locale={locale}
              invariant={activeInvariant}
              onJumpToLayer={(layerId) => {
                setSelectedLayerId(layerId);
                setSelectedPackageId(null);
                onSelectView('layers');
              }}
              onNavigateDoc={onNavigateDoc}
            />
          )}
        </aside>
      </section>

      <footer className="arch-stepper-bar">
        <button
          type="button"
          className="btn arch-step-btn"
          data-testid="arch-step-prev"
          onClick={() => stepView(-1)}
        >
          <Icon name="arrowLeft" size={13} />
          <span>{isEn ? 'Previous View' : '上一视图'}</span>
        </button>

        <div className="arch-step-indicator" aria-label={isEn ? 'View progress' : '视图进度'}>
          <span className="arch-step-count">
            {currentView.index} / 0{archViews.length}
          </span>
          <div className="arch-step-dots">
            {archViews.map((view) => (
              <button
                key={view.id}
                type="button"
                className={'arch-step-dot' + (view.id === currentView.id ? ' is-active' : '')}
                aria-label={view.label[locale]}
                onClick={() => onSelectView(view.id)}
              />
            ))}
          </div>
        </div>

        <button
          type="button"
          className="btn btn-primary arch-step-btn"
          data-testid="arch-step-next"
          onClick={() => stepView(1)}
        >
          <span>{isEn ? 'Next View' : '下一视图'}</span>
          <Icon name="arrowRight" size={13} />
        </button>
      </footer>
    </main>
  );
}
