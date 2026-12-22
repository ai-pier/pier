import { useEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { DocsOverlayManifest } from './docs-overlay-sanitize.ts';
import { STAGE1_THREAD_TITLE } from './live-workbench-data.ts';
import { LiveWorkbenchComposer } from './LiveWorkbenchComposer.tsx';
import { LiveWorkbenchFeed } from './LiveWorkbenchFeed.tsx';
import {
  LiveWorkbenchMetrics,
  LiveWorkbenchMobileDrawer,
  LiveWorkbenchRail,
} from './LiveWorkbenchRail.tsx';
import { useLiveWorkbenchSim } from './useLiveWorkbenchSim.ts';

export interface LiveWorkbenchProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly overlay: DocsOverlayManifest | null;
  readonly onJumpQuickStart: () => void;
}

function PhoneIcon() {
  return (
    <svg
      aria-hidden="true"
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="6" y="2.5" width="12" height="19" rx="2.5" />
      <path d="M11 18h2" />
    </svg>
  );
}

export function LiveWorkbench({ locale, isEn, overlay, onJumpQuickStart }: LiveWorkbenchProps) {
  const sim = useLiveWorkbenchSim(locale, overlay);
  const {
    onboardingStage,
    stageSteps,
    hasMatterA,
    hasMatterB,
    devicesOnline,
    activeMatterId,
    activeMatter,
    visibleMatters,
    current,
    activeRule,
    stage4OverlayOptions,
    actionPending,
  } = sim;

  const [viewportMode, setViewportMode] = useState<'desktop' | 'mobile'>('desktop');
  const [mobileDrawer, setMobileDrawer] = useState<'none' | 'matters' | 'memory'>('none');
  const [activeMetricId, setActiveMetricId] = useState<string | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!current.pdfPreviewOpen && mobileDrawer === 'none') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (mobileDrawer !== 'none') setMobileDrawer('none');
      else if (current.pdfPreviewOpen) {
        sim.updateMatter(activeMatterId, (prev) => ({ ...prev, pdfPreviewOpen: false }));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeMatterId, current.pdfPreviewOpen, mobileDrawer, sim]);

  useEffect(() => {
    if (current.messages.length === 0) return;
    const rafId = window.requestAnimationFrame(() => {
      const el = feedRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [current.messages, activeMatterId, viewportMode, mobileDrawer, onboardingStage]);

  const toggleMobileDrawer = (target: 'matters' | 'memory') => {
    setMobileDrawer((cur) => {
      const next = cur === target ? 'none' : target;
      if (next === 'memory') {
        sim.updateMatter(activeMatterId, (prev) => ({ ...prev, memoryUnread: false }));
      }
      return next;
    });
  };

  const isStage1Plain = onboardingStage === 1 || !hasMatterA;
  const composerValue = current.draftText || sim.prefilledPrompt;
  const showMobileNewMem = current.memoryFlash || current.memoryUnread;

  const statusPillText =
    devicesOnline === 2
      ? isEn
        ? '2 devices online · Federated'
        : '2 台设备在线 · 跨机联邦'
      : isStage1Plain
        ? isEn
          ? '1 device online · Native direct'
          : '1 台设备在线 · 原生直连'
        : hasMatterB
          ? isEn
            ? '2 Isolated Matters'
            : '多事项独立记忆'
          : isEn
            ? '1 device online · Matter Active'
            : '1 台设备在线 · 事项已启用';

  return (
    <section
      className="lw-stage-wrap"
      id="live-workbench"
      data-testid="live-workbench"
      aria-label={isEn ? 'Interactive AI Pier Live Workbench' : 'AI Pier 实时活工作台'}
    >
      <div
        className="lw-frame"
        data-testid="lw-frame"
        data-onboarding-stage={onboardingStage}
        data-stage={current.stage}
        data-matter={activeMatterId}
        data-viewport={viewportMode}
      >
        <div className="lw-topbar" data-testid="lw-topbar">
          <div className="lw-topbar-left">
            <span className="lw-topbar-matter">
              <Icon name={isStage1Plain ? 'terminal' : 'folder'} size={14} />
              <strong>
                {isStage1Plain ? STAGE1_THREAD_TITLE[locale] : activeMatter.title[locale]}
              </strong>
            </span>
            <span className="lw-scope-pill" data-testid="lw-scope-pill">
              <span className="lw-status-dot is-running" aria-hidden="true" />
              <span>{statusPillText}</span>
            </span>
          </div>
          <div className="lw-topbar-right">
            <button
              type="button"
              className="lw-vp-switch"
              data-testid="lw-viewport-toggle"
              aria-pressed={viewportMode === 'mobile'}
              aria-label={
                viewportMode === 'mobile'
                  ? isEn
                    ? 'Switch to desktop view'
                    : '切换到桌面视图'
                  : isEn
                    ? 'Switch to mobile view'
                    : '切换到手机视图'
              }
              title={
                viewportMode === 'mobile'
                  ? isEn
                    ? 'Switch to desktop view'
                    : '切换到桌面视图'
                  : isEn
                    ? 'Switch to mobile view'
                    : '切换到手机视图'
              }
              onClick={() => {
                setMobileDrawer('none');
                setViewportMode((v) => (v === 'desktop' ? 'mobile' : 'desktop'));
              }}
            >
              <span className={'lw-vp-seg' + (viewportMode === 'desktop' ? ' is-active' : '')}>
                <Icon name="device" size={13} />
              </span>
              <span className={'lw-vp-seg' + (viewportMode === 'mobile' ? ' is-active' : '')}>
                <PhoneIcon />
              </span>
            </button>
            <button
              type="button"
              className="lw-top-btn"
              data-testid="lw-reset-btn"
              onClick={() => {
                setMobileDrawer('none');
                sim.resetAll();
              }}
            >
              <Icon name="refresh" size={12} />
              <span>{isEn ? 'Reset' : '重来'}</span>
            </button>
          </div>
        </div>

        <nav
          className="lw-stage-bar"
          data-testid="lw-stage-bar"
          aria-label={isEn ? '4-Stage Progressive Onboarding' : '四阶渐进式上手进度'}
        >
          {stageSteps.map((step, idx) => {
            const isCurrent = step.id === onboardingStage;
            const isPast = step.id < onboardingStage;
            return (
              <div key={step.id} className="lw-stage-step-wrap">
                <button
                  type="button"
                  className={
                    'lw-stage-pill' + (isCurrent ? ' is-active' : '') + (isPast ? ' is-done' : '')
                  }
                  data-testid={`lw-stage-pill-${step.id}`}
                  aria-current={isCurrent ? 'step' : undefined}
                  onClick={() => {
                    setMobileDrawer('none');
                    sim.jumpToStage(step.id);
                  }}
                >
                  <span className="lw-stage-num">{step.numeral}</span>
                  <span>{step.label[locale]}</span>
                </button>
                {idx < stageSteps.length - 1 && (
                  <span className="lw-stage-sep" aria-hidden="true">
                    →
                  </span>
                )}
              </div>
            );
          })}
        </nav>

        <div className="lw-mobile-bar" data-testid="lw-mobile-bar">
          <button
            type="button"
            className={'lw-mobile-pill' + (mobileDrawer === 'matters' ? ' is-active' : '')}
            data-testid="lw-mobile-matters-trigger"
            aria-expanded={mobileDrawer === 'matters'}
            onClick={() => toggleMobileDrawer('matters')}
          >
            <Icon name={isStage1Plain ? 'terminal' : 'folder'} size={13} />
            <span>
              {isStage1Plain
                ? isEn
                  ? 'Mac · Native Thread ▾'
                  : 'Mac · 普通会话 ▾'
                : isEn
                  ? `Matters (${visibleMatters.length}) ▾`
                  : `切换事项 (${visibleMatters.length}) ▾`}
            </span>
          </button>
          {!isStage1Plain && (
            <button
              type="button"
              className={
                'lw-mobile-pill' +
                (mobileDrawer === 'memory' ? ' is-active' : '') +
                (current.memoryFlash ? ' is-flashing' : '')
              }
              data-testid="lw-mobile-memory-trigger"
              aria-expanded={mobileDrawer === 'memory'}
              onClick={() => toggleMobileDrawer('memory')}
            >
              <Icon name="layers" size={13} />
              <span>
                {isEn
                  ? `Memory (${current.memories.length}) ▾`
                  : `记忆 (${current.memories.length}) ▾`}
              </span>
              {showMobileNewMem && (
                <span className="lw-tab-badge-new" data-testid="lw-mobile-memory-new">
                  NEW
                </span>
              )}
            </button>
          )}
        </div>

        <div className="lw-body">
          <LiveWorkbenchRail
            locale={locale}
            isEn={isEn}
            onboardingStage={onboardingStage}
            hasMatterA={hasMatterA}
            hasMatterB={hasMatterB}
            devicesOnline={devicesOnline}
            visibleMatters={visibleMatters}
            activeMatterId={activeMatterId}
            matterSummaries={sim.matterSummaries}
            onSelectMatter={sim.setActiveMatterId}
            onAddSecondMatter={() => sim.jumpToStage(3)}
            nodes={current.nodes}
            memories={current.memories}
            memoryFlash={current.memoryFlash}
          />

          <div className="lw-chat-pane" data-testid="lw-chat-pane">
            <LiveWorkbenchFeed
              locale={locale}
              isEn={isEn}
              onboardingStage={onboardingStage}
              activeMatterId={activeMatterId}
              messages={current.messages}
              pdfArtifact={activeMatter.pdfArtifact}
              pdfPreviewOpen={current.pdfPreviewOpen}
              onTogglePdfPreview={() =>
                sim.updateMatter(activeMatterId, (prev) => ({
                  ...prev,
                  pdfPreviewOpen: !prev.pdfPreviewOpen,
                }))
              }
              onClosePdfPreview={() =>
                sim.updateMatter(activeMatterId, (prev) => ({ ...prev, pdfPreviewOpen: false }))
              }
              onSwitchMobilePreview={() => {
                setMobileDrawer('none');
                setViewportMode('mobile');
              }}
              feedRef={feedRef}
            />

            <LiveWorkbenchComposer
              locale={locale}
              isEn={isEn}
              onboardingStage={onboardingStage}
              activeMatterId={activeMatterId}
              stage={current.stage}
              hasMatterB={hasMatterB}
              activeRule={activeRule}
              stage4Step={stageSteps[3]}
              stage4OverlayOptions={stage4OverlayOptions}
              composerValue={composerValue}
              actionPending={actionPending}
              onDraftChange={(draftText) =>
                sim.updateMatter(activeMatterId, (prev) => ({ ...prev, draftText }))
              }
              onSend={sim.handleSend}
              onApplyRuleSteer={sim.applyRuleSteer}
              onJumpStage={sim.jumpToStage}
              onRetryAnotherRule={sim.retryAnotherRule}
              onRunStage4Overlay={sim.runStage4Overlay}
              onJumpQuickStart={onJumpQuickStart}
              onResetAll={sim.resetAll}
            />
          </div>

          {mobileDrawer !== 'none' && (
            <LiveWorkbenchMobileDrawer
              drawer={mobileDrawer}
              locale={locale}
              isEn={isEn}
              hasMatterA={hasMatterA}
              hasMatterB={hasMatterB}
              devicesOnline={devicesOnline}
              visibleMatters={visibleMatters}
              activeMatterId={activeMatterId}
              matterSummaries={sim.matterSummaries}
              onSelectMatter={sim.setActiveMatterId}
              onAddSecondMatter={() => sim.jumpToStage(3)}
              nodes={current.nodes}
              memories={current.memories}
              onClose={() => setMobileDrawer('none')}
            />
          )}
        </div>
      </div>

      <LiveWorkbenchMetrics
        locale={locale}
        activeMetricId={activeMetricId}
        onSelectMetric={setActiveMetricId}
      />
    </section>
  );
}
