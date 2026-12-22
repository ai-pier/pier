import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { DocsOverlayManifest, QuickStartTab } from './catalog.ts';
import {
  resolveSimulatorScenarios,
  type SimulatorActiveNode,
  type SimulatorScenarioId,
  type SimulatorStep,
} from './matter-simulator-data.ts';
import { MatterSimulatorExtras } from './MatterSimulatorExtras.tsx';

export interface MatterSimulatorProps {
  locale: UiLocale;
  isEn: boolean;
  overlay: DocsOverlayManifest | null;
  quickStartTabs: readonly QuickStartTab[];
  demoHref: (view?: 'console' | 'mesh') => string;
  onJumpQuickStart: () => void;
}

const AUTOPLAY_STEP_MS = 3800;

function statusLabel(status: SimulatorActiveNode['status'], isEn: boolean): string {
  switch (status) {
    case 'running':
      return isEn ? 'Running' : '运行中';
    case 'needs_decision':
      return isEn ? 'Needs Input' : '待拍板';
    case 'done':
      return isEn ? 'Done' : '已完成';
    case 'blocked_guard':
      return isEn ? 'Guarded' : '已拦截';
    default:
      return isEn ? 'Queued' : '待命';
  }
}

export function MatterSimulator({
  locale,
  isEn,
  overlay,
  quickStartTabs,
  demoHref,
  onJumpQuickStart,
}: MatterSimulatorProps) {
  const scenarios = useMemo(() => resolveSimulatorScenarios(overlay), [overlay]);
  const [scenarioId, setScenarioId] = useState<SimulatorScenarioId>('general_matter');
  const [stepIndex, setStepIndex] = useState(0);
  const [viewportMode, setViewportMode] = useState<'desktop' | 'mobile'>('desktop');
  const [autoPlaying, setAutoPlaying] = useState(false);
  const [completedCtas, setCompletedCtas] = useState<Record<string, boolean>>({});
  const [handoverTriggered, setHandoverTriggered] = useState(false);
  const [showRoutingProof, setShowRoutingProof] = useState(false);
  const [showMentionDrawer, setShowMentionDrawer] = useState(false);
  const [showArtifactPreview, setShowArtifactPreview] = useState(false);

  const timerRef = useRef<number | null>(null);

  const scenario = scenarios.find((s) => s.id === scenarioId) ?? scenarios[0];
  const step: SimulatorStep = scenario.steps[stepIndex] ?? scenario.steps[0];
  const ctaKey = `${scenario.id}:${step.id}`;
  const ctaDone = Boolean(completedCtas[ctaKey]);

  const clearScheduledAutoPlay = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  // Controlled interruptible setTimeout loop (clears immediately on unmount or interaction)
  useEffect(() => {
    clearScheduledAutoPlay();
    if (!autoPlaying) return;
    timerRef.current = window.setTimeout(() => {
      setStepIndex((prev) => {
        const next = prev + 1;
        if (next >= scenario.steps.length) {
          setAutoPlaying(false);
          return prev;
        }
        return next;
      });
    }, AUTOPLAY_STEP_MS);
    return clearScheduledAutoPlay;
  }, [autoPlaying, stepIndex, scenario.steps.length]);

  const stopAutoPlay = () => {
    clearScheduledAutoPlay();
    setAutoPlaying(false);
  };

  const handleSelectScenario = (nextId: SimulatorScenarioId) => {
    stopAutoPlay();
    const target = scenarios.find((s) => s.id === nextId) ?? scenarios[0];
    setScenarioId(nextId);
    setStepIndex(0);
    setViewportMode(target.defaultViewport);
    setShowMentionDrawer(false);
    setShowArtifactPreview(false);
    setShowRoutingProof(false);
    setHandoverTriggered(false);
  };

  const handleSelectStep = (idx: number) => {
    stopAutoPlay();
    setStepIndex(idx);
    setShowMentionDrawer(false);
    setShowArtifactPreview(false);
  };

  const handleToggleAutoPlay = () => {
    if (autoPlaying) {
      stopAutoPlay();
      return;
    }
    if (stepIndex >= scenario.steps.length - 1) {
      setStepIndex(0);
    }
    setAutoPlaying(true);
  };

  const handleStepCta = () => {
    stopAutoPlay();
    if (!step.cta) return;
    setCompletedCtas((prev) => ({ ...prev, [ctaKey]: true }));

    if (step.cta.kind === 'next') {
      if (stepIndex < scenario.steps.length - 1) {
        setStepIndex(stepIndex + 1);
      }
      return;
    }
    if (step.cta.kind === 'open_mention') {
      setShowMentionDrawer(true);
      return;
    }
    if (step.cta.kind === 'preview_artifact') {
      setShowArtifactPreview(true);
      return;
    }
    if (step.cta.kind === 'trigger_handover') {
      setHandoverTriggered(true);
      return;
    }
  };

  const activeNodes = useMemo(() => {
    if (scenario.id === 'general_matter' && step.id === 'gm-handover' && handoverTriggered) {
      return [
        {
          id: 'gm-parent-new',
          title: {
            zh: 'v0.16 发布总事项 · 新主控（已原子接管）',
            en: 'v0.16 Release · New Lead (Rebound)',
          },
          badge: { zh: 'Handover 2.0', en: 'Handover 2.0' },
          status: 'done' as const,
        },
        {
          id: 'gm-parent-old',
          title: {
            zh: '旧主控会话（误派已被物理拦截）',
            en: 'Old Coordinator (Dispatch Blocked)',
          },
          badge: { zh: 'handed_over', en: 'handed_over' },
          status: 'blocked_guard' as const,
        },
        ...step.activeNodes.slice(1),
      ];
    }
    if (scenario.id === 'ai_native_observe' && step.id === 'ao-ack' && ctaDone) {
      return step.activeNodes.map((node) =>
        node.id === 'ao-channel'
          ? {
              ...node,
              badge: { zh: '回执已撤回', en: 'Ack Revoked' },
              status: 'done' as const,
            }
          : node,
      );
    }
    return step.activeNodes;
  }, [scenario.id, step.id, step.activeNodes, handoverTriggered, ctaDone]);

  return (
    <section
      className="landing-section msim-section"
      id="matter-simulator"
      data-testid="matter-simulator"
      aria-label={isEn ? '60-second Matter Simulator' : '60 秒可玩事项运转模拟器'}
    >
      <div className="msim-section-head">
        <div>
          <span className="msim-kicker">
            <Icon name="sparkles" size={13} />
            <span>
              {isEn
                ? 'Zero-Install Interactive Simulator · 0 Tokens Spent'
                : '零安装 · 零登录 · 60 秒亲手点完一次事项运转'}
            </span>
          </span>
          <h2>
            {isEn
              ? 'Play a Live Matter Workflow Before Installing'
              : '不用先装——直接点开看多 Agent 事项怎么替你省心运转'}
          </h2>
        </div>

        <div className="msim-toolbar">
          <div
            className="msim-viewport-toggle"
            role="group"
            aria-label={isEn ? 'Simulator viewport' : '模拟器视口切换'}
          >
            <button
              type="button"
              className={viewportMode === 'desktop' ? 'is-active' : ''}
              aria-pressed={viewportMode === 'desktop'}
              data-testid="msim-vp-desktop"
              onClick={() => {
                stopAutoPlay();
                setViewportMode('desktop');
              }}
            >
              <Icon name="device" size={13} />
              <span>{isEn ? 'Desktop' : '桌面视图'}</span>
            </button>
            <button
              type="button"
              className={viewportMode === 'mobile' ? 'is-active' : ''}
              aria-pressed={viewportMode === 'mobile'}
              data-testid="msim-vp-mobile"
              onClick={() => {
                stopAutoPlay();
                setViewportMode('mobile');
              }}
            >
              <Icon name="activity" size={13} />
              <span>{isEn ? 'Phone 390px' : '手机视口'}</span>
            </button>
          </div>

          <button
            type="button"
            className={'btn msim-play-btn' + (autoPlaying ? ' is-playing' : '')}
            data-testid="msim-autoplay-btn"
            aria-pressed={autoPlaying}
            onClick={handleToggleAutoPlay}
          >
            <Icon name={autoPlaying ? 'stop' : 'sparkles'} size={13} />
            <span>
              {autoPlaying
                ? isEn
                  ? 'Pause Auto-Play'
                  : '暂停自动演示'
                : isEn
                  ? 'Auto-Play Demo'
                  : '自动播放演示'}
            </span>
          </button>
        </div>
      </div>

      {/* Scenario switcher tabs */}
      <div
        className="msim-scenario-tabs"
        role="tablist"
        aria-label={isEn ? 'Simulator scenarios' : '切换模拟器剧本'}
      >
        {scenarios.map((item) => {
          const active = item.id === scenario.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`msim-scenario-${item.id}`}
              className={'msim-scenario-tab' + (active ? ' is-active' : '')}
              onClick={() => handleSelectScenario(item.id)}
            >
              <span className="msim-scenario-tab-title">{item.tabLabel[locale]}</span>
              <span className="msim-scenario-tab-badge">{item.badge[locale]}</span>
            </button>
          );
        })}
      </div>

      {/* Main simulator shell */}
      <div
        className={'msim-stage-frame' + (viewportMode === 'mobile' ? ' is-mobile-viewport' : '')}
        data-testid="msim-stage-frame"
        data-viewport={viewportMode}
      >
        {viewportMode === 'mobile' && (
          <div className="msim-phone-chrome" aria-hidden="true">
            <span>09:41</span>
            <span className="msim-phone-pill">AI Pier · Mobile 390px · 2 KB Shell</span>
            <span>5G</span>
          </div>
        )}

        <div className="msim-stage-header">
          <div className="msim-stage-title-wrap">
            <strong>{scenario.title[locale]}</strong>
            <p>{scenario.subtitle[locale]}</p>
          </div>
          <span className="msim-stage-badge">{scenario.badge[locale]}</span>
        </div>

        {/* Stepper */}
        <ol className="msim-stepper" aria-label={isEn ? 'Simulation steps' : '模拟步骤'}>
          {scenario.steps.map((item, idx) => {
            const active = idx === stepIndex;
            const passed = idx < stepIndex;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className={
                    'msim-step-btn' + (active ? ' is-active' : '') + (passed ? ' is-passed' : '')
                  }
                  aria-current={active ? 'step' : undefined}
                  data-testid={`msim-step-${idx + 1}`}
                  onClick={() => handleSelectStep(idx)}
                >
                  <span className="msim-step-num">0{idx + 1}</span>
                  <span className="msim-step-label">{item.label[locale]}</span>
                </button>
              </li>
            );
          })}
        </ol>

        {/* Split workspace canvas */}
        <div className="msim-workspace">
          {/* Left Matter Tree */}
          <aside
            className="msim-tree"
            aria-label={isEn ? 'Matter tree' : '事项树'}
            data-testid="msim-tree"
          >
            <div className="msim-tree-head">
              <span>{isEn ? 'Active Matter Tree' : '实时事项树'}</span>
              <span className="msim-tree-count">
                {activeNodes.length} {isEn ? 'nodes' : '条线'}
              </span>
            </div>
            <ul className="msim-node-list">
              {activeNodes.map((node) => (
                <li key={node.id} className={`msim-node is-${node.status}`}>
                  <span className={`msim-dot is-${node.status}`} aria-hidden="true" />
                  <div className="msim-node-copy">
                    <strong>{node.title[locale]}</strong>
                    <span className="msim-node-status">{statusLabel(node.status, isEn)}</span>
                  </div>
                  <span className="msim-node-badge">{node.badge[locale]}</span>
                </li>
              ))}
            </ul>
            {scenario.nonGitHiddenNote && (
              <div className="msim-tree-note" data-testid="msim-nongit-note">
                <Icon name="eyeOff" size={13} />
                <span>{scenario.nonGitHiddenNote[locale]}</span>
              </div>
            )}
            {scenario.observeNote && (
              <div className="msim-tree-note" data-testid="msim-observe-note">
                <Icon name="shield" size={13} />
                <span>{scenario.observeNote[locale]}</span>
              </div>
            )}
          </aside>

          {/* Right Event / Coordinator Canvas */}
          <div className="msim-canvas" data-testid="msim-canvas">
            <div className="msim-step-card">
              <div className="msim-step-card-meta">
                <span className="msim-step-tag">
                  Step {stepIndex + 1} / {scenario.steps.length}
                </span>
                <span>{step.label[locale]}</span>
              </div>
              <h3 data-testid="msim-step-headline">{step.headline[locale]}</h3>
              <p>{step.detail[locale]}</p>

              {/* Scenario 3 assist bar preview */}
              {scenario.id === 'ai_native_observe' &&
                step.id === 'ao-assist' &&
                scenario.assistPrompt && (
                  <div className="msim-assist-mock" data-testid="msim-assist-mock">
                    <div className="msim-assist-label">
                      <Icon name="sparkles" size={13} />
                      <span>&lt;PierAssistBar /&gt;</span>
                    </div>
                    <blockquote>{scenario.assistPrompt[locale]}</blockquote>
                  </div>
                )}

              {/* Scenario 2 routing guard evidence box */}
              {scenario.id === 'mobile_parallel_dev' && step.id === 'mp-routing' && (
                <div className="msim-guard-box" data-testid="msim-routing-guard">
                  <div className="msim-guard-head">
                    <strong>
                      {isEn
                        ? 'route_recommend: Blocked 3× xhigh Inheritance'
                        : '智能路由护盘：已阻断 3 条子任务隐式继承 xhigh'}
                    </strong>
                    <button
                      type="button"
                      className="quiet-link-btn"
                      data-testid="msim-routing-proof-toggle"
                      aria-expanded={showRoutingProof}
                      onClick={() => setShowRoutingProof((v) => !v)}
                    >
                      {showRoutingProof
                        ? isEn
                          ? 'Hide benchmark ▴'
                          : '收起实测依据 ▴'
                        : isEn
                          ? 'View benchmark basis ▾'
                          : '查看 66,364 条实测依据 ▾'}
                    </button>
                  </div>
                  <div className="msim-guard-chips">
                    <span>parent: xhigh</span>
                    <span>→ child-1: high</span>
                    <span>→ child-2: medium</span>
                    <span>→ child-3: medium</span>
                  </div>
                  {showRoutingProof && (
                    <p className="msim-guard-proof" data-testid="msim-routing-proof">
                      {isEn
                        ? 'Measured on 66,364 native Codex calls: xhigh turns take 2.83× longer and spend 6.4× more reasoning output than medium.'
                        : '实测依据（66,364 条本机 Codex 原生调用）：xhigh 单轮完成耗时为 medium 的 2.83×、推理输出量为 6.4×。'}
                    </p>
                  )}
                </div>
              )}

              {/* Interactive CTA Row */}
              <div className="msim-action-row">
                {step.cta && (
                  <button
                    type="button"
                    className="btn btn-primary msim-cta-btn"
                    data-testid={`msim-cta-${step.cta.kind}`}
                    onClick={handleStepCta}
                  >
                    <Icon name="sparkles" size={13} />
                    <span>{step.cta.label[locale]}</span>
                  </button>
                )}

                <div className="msim-nav-btns">
                  <button
                    type="button"
                    className="btn msim-nav-btn"
                    disabled={stepIndex === 0}
                    data-testid="msim-prev-btn"
                    onClick={() => handleSelectStep(Math.max(0, stepIndex - 1))}
                  >
                    {isEn ? '← Prev' : '← 上一步'}
                  </button>
                  <button
                    type="button"
                    className="btn msim-nav-btn"
                    disabled={stepIndex >= scenario.steps.length - 1}
                    data-testid="msim-next-btn"
                    onClick={() =>
                      handleSelectStep(Math.min(scenario.steps.length - 1, stepIndex + 1))
                    }
                  >
                    {isEn ? 'Next →' : '下一步 →'}
                  </button>
                </div>
              </div>

              {/* Interactive feedback / drawers */}
              {ctaDone && step.cta && (
                <div className="msim-feedback" role="status" data-testid="msim-cta-feedback">
                  <Icon name="check" size={14} />
                  <span>{step.cta.feedback[locale]}</span>
                </div>
              )}

              {showMentionDrawer && (
                <div className="msim-preview-card" data-testid="msim-mention-preview">
                  <div className="msim-preview-card-head">
                    <code>@v0.16-benchmark · Mac Workstation</code>
                    <span>{isEn ? 'Zero Copy-Paste Pull' : '穿透预览'}</span>
                  </div>
                  <p>
                    {isEn
                      ? 'Verified baselines: Mobile sync JS 1,278.3 KB → 581.9 KB (-54.5%), Prompt cache hit 95.1%–96.7% (182,196 calls), Node idle CPU single-digit / 0 dropped events.'
                      : '实测基线：移动端首屏 JS 1,278.3 KB → 581.9 KB（-54.5%）、Prompt 缓存命中 95.1%–96.7%（182,196 条）、空载 CPU 个位数 / 丢事件 0。'}
                  </p>
                </div>
              )}

              {showArtifactPreview && (
                <div className="msim-preview-card" data-testid="msim-artifact-preview">
                  <div className="msim-preview-card-head">
                    <code>v0.16-strategy-a-positioning.pdf</code>
                    <span>{isEn ? 'Sandboxed Preview' : '安全产物预览'}</span>
                  </div>
                  <p>
                    {isEn
                      ? 'Section 1: Matter-first orchestration beyond code-only ADEs · Revision sent to coordinator.'
                      : '第 1 节：不止写代码——通用事项 × 继承记忆 × 零入侵底座 · 修订意见已一键回填主控。'}
                  </p>
                </div>
              )}

              {handoverTriggered && step.id === 'gm-handover' && (
                <div className="msim-preview-card is-guard" data-testid="msim-handover-card">
                  <div className="msim-preview-card-head">
                    <code>Handover 2.0 · Atomic Transaction</code>
                    <code>coordinator_handed_over</code>
                  </div>
                  <p>
                    {isEn
                      ? 'Delegation leases rebound atomically to the new coordinator. Old lead dispatch rejected with HTTP 409 coordinator_handed_over — zero split-brain.'
                      : '在途托管单已单事务原子改绑至新主控；旧主控随后尝试补发指令被服务端物理拦截（coordinator_handed_over），彻底杜绝双主控撞车。'}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Live comparison metrics + verified benchmarks + 3-question setup recommender */}
      <MatterSimulatorExtras
        locale={locale}
        isEn={isEn}
        metrics={step.metrics}
        overlay={overlay}
        quickStartTabs={quickStartTabs}
        demoHref={demoHref}
        onJumpQuickStart={onJumpQuickStart}
      />
    </section>
  );
}
