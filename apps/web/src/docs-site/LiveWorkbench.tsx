import { useEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { DocsOverlayManifest } from './docs-overlay-sanitize.ts';
import { LIVE_MATTERS } from './live-workbench-data.ts';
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
  const { activeMatterId, activeMatter, current, ruleOptions, activeRule, rulePending } = sim;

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
  }, [current.messages, activeMatterId, viewportMode, mobileDrawer]);

  const toggleMobileDrawer = (target: 'matters' | 'memory') => {
    setMobileDrawer((cur) => {
      const next = cur === target ? 'none' : target;
      if (next === 'memory') {
        sim.updateMatter(activeMatterId, (prev) => ({ ...prev, memoryUnread: false }));
      }
      return next;
    });
  };

  const composerValue = current.draftText || sim.prefilledPrompt;
  const canSend =
    !rulePending &&
    (current.stage === 'ready_round_1' ||
      current.stage === 'done_round_1' ||
      current.stage === 'memory_saved');
  const showRuleChips = current.stage === 'running_round_1' || current.stage === 'done_round_1';
  const showMobileNewMem = current.memoryFlash || current.memoryUnread;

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
        data-stage={current.stage}
        data-matter={activeMatterId}
        data-viewport={viewportMode}
      >
        <div className="lw-topbar" data-testid="lw-topbar">
          <div className="lw-topbar-left">
            <span className="lw-topbar-matter">
              <Icon name="folder" size={14} />
              <strong>{activeMatter.title[locale]}</strong>
            </span>
            <span className="lw-scope-pill" data-testid="lw-scope-pill">
              <span className="lw-status-dot is-running" aria-hidden="true" />
              <span>{isEn ? '2 Isolated Matters' : '双事项独立记忆'}</span>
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

        <div className="lw-mobile-bar" data-testid="lw-mobile-bar">
          <button
            type="button"
            className={'lw-mobile-pill' + (mobileDrawer === 'matters' ? ' is-active' : '')}
            data-testid="lw-mobile-matters-trigger"
            aria-expanded={mobileDrawer === 'matters'}
            onClick={() => toggleMobileDrawer('matters')}
          >
            <Icon name="folder" size={13} />
            <span>
              {isEn ? `Matters (${LIVE_MATTERS.length}) ▾` : `切换事项 (${LIVE_MATTERS.length}) ▾`}
            </span>
          </button>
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
        </div>

        <div className="lw-body">
          <LiveWorkbenchRail
            locale={locale}
            isEn={isEn}
            activeMatterId={activeMatterId}
            matterSummaries={sim.matterSummaries}
            onSelectMatter={sim.setActiveMatterId}
            nodes={current.nodes}
            memories={current.memories}
            memoryFlash={current.memoryFlash}
          />

          <div className="lw-chat-pane" data-testid="lw-chat-pane">
            <LiveWorkbenchFeed
              locale={locale}
              isEn={isEn}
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
              feedRef={feedRef}
            />

            <div className="lw-composer-dock" data-testid="lw-composer-dock">
              {showRuleChips && (
                <div className="lw-preset-bar" data-testid="lw-rule-chips">
                  <span className="lw-preset-label">
                    {current.stage === 'running_round_1'
                      ? isEn
                        ? 'Steer mid-run (non-blocking):'
                        : '运行中也可随时插话改规矩：'
                      : isEn
                        ? 'Try steering — write a rule to this Matter only:'
                        : '试试插话立规矩（仅写入当前事项记忆）：'}
                  </span>
                  <div className="lw-chip-list">
                    {ruleOptions.map((rule) => (
                      <button
                        key={rule.id}
                        type="button"
                        className={
                          'lw-rule-chip' +
                          (rule.id === activeRule.id ? ' is-selected' : '') +
                          (rule.kind === 'overlay' ? ' is-overlay' : '')
                        }
                        data-testid={`lw-rule-chip-${rule.id}`}
                        disabled={rulePending}
                        onClick={() =>
                          sim.applyRuleSteer(rule, current.stage === 'running_round_1')
                        }
                      >
                        {rule.chipHint && (
                          <span className="lw-rule-hint">{rule.chipHint[locale]}</span>
                        )}
                        <span>{rule.chipLabel[locale]}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {current.stage === 'memory_saved' && (
                <div className="lw-preset-bar" data-testid="lw-round2-hint">
                  <span className="lw-preset-label">
                    {isEn
                      ? 'Saved to this Matter — switch Matters to verify isolation, or send Act 3:'
                      : '已写入当前事项记忆 — 可切到另一事项看独立隔离，或点发送见证第 3 幕生效：'}
                  </span>
                </div>
              )}

              {current.stage === 'done_round_2' ? (
                <div className="lw-finish-bar" data-testid="lw-finish-bar">
                  <span className="lw-finish-copy">
                    {isEn
                      ? '100% native — continue in your original CLI anytime.'
                      : '原生运行零绑定，随时回原终端接着聊'}
                  </span>
                  <div className="lw-finish-actions">
                    <button
                      type="button"
                      className="btn btn-primary lw-finish-btn"
                      data-testid="lw-finish-install"
                      onClick={onJumpQuickStart}
                    >
                      {isEn ? '1-Min Install ↓' : '1 分钟本机安装 ↓'}
                    </button>
                    <button
                      type="button"
                      className="btn lw-finish-btn"
                      data-testid="lw-try-another-rule"
                      onClick={sim.retryAnotherRule}
                    >
                      {isEn ? 'Try another ↺' : '再试另一条规矩 ↺'}
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  className="lw-input-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (canSend) sim.handleSend();
                  }}
                >
                  <input
                    type="text"
                    className="lw-input"
                    data-testid="lw-composer-input"
                    aria-label={isEn ? 'Message coordinator' : '给主控发消息'}
                    value={composerValue}
                    readOnly={!canSend}
                    placeholder={
                      isEn ? 'Coordinator is running…' : '主控正在并发推进中，可直接点上方芯片插话…'
                    }
                    onChange={(e) =>
                      sim.updateMatter(activeMatterId, (prev) => ({
                        ...prev,
                        draftText: e.target.value,
                      }))
                    }
                  />
                  <button
                    type="submit"
                    className={'lw-send-btn' + (canSend ? ' is-ready' : '')}
                    data-testid="lw-send-btn"
                    disabled={!canSend}
                  >
                    <span>{isEn ? 'Send ↵' : '发送 ↵'}</span>
                  </button>
                </form>
              )}
            </div>
          </div>

          {mobileDrawer !== 'none' && (
            <LiveWorkbenchMobileDrawer
              drawer={mobileDrawer}
              locale={locale}
              isEn={isEn}
              activeMatterId={activeMatterId}
              matterSummaries={sim.matterSummaries}
              onSelectMatter={sim.setActiveMatterId}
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
