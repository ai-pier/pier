import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { DocsOverlayManifest } from './docs-overlay-sanitize.ts';
import {
  BASELINE_MEMORY,
  resolveLiveRuleOptions,
  ROUND_1_PROMPT,
  VERIFIED_METRICS,
  type LiveMemoryItem,
  type LiveRuleOption,
  type LiveSimMessage,
  type LiveSimStage,
  type LiveTreeNode,
} from './live-workbench-data.ts';
import {
  buildRound2Plan,
  createInitialNodes,
  createRound1DoneMessages,
  createRound1DoneNodes,
  createRound1RunningNodes,
  ROUND_1_DISPATCH_MSG,
  ROUND_1_DONE_MSG,
  ROUND_1_RELAY_MSG,
} from './live-workbench-engine.ts';
import { LiveWorkbenchFeed } from './LiveWorkbenchFeed.tsx';

export interface LiveWorkbenchProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly overlay: DocsOverlayManifest | null;
  readonly onJumpQuickStart: () => void;
}

export function LiveWorkbench({ locale, isEn, overlay, onJumpQuickStart }: LiveWorkbenchProps) {
  const ruleOptions = useMemo(() => resolveLiveRuleOptions(overlay), [overlay]);
  const [stage, setStage] = useState<LiveSimStage>('ready_round_1');
  const [nodes, setNodes] = useState<LiveTreeNode[]>(createInitialNodes);
  const [memories, setMemories] = useState<LiveMemoryItem[]>([BASELINE_MEMORY]);
  const [memoryFlash, setMemoryFlash] = useState(false);
  const [messages, setMessages] = useState<LiveSimMessage[]>([]);
  const [selectedRuleId, setSelectedRuleId] = useState<string>(ruleOptions[0].id);
  const [draftText, setDraftText] = useState<string>('');
  const [viewportMode, setViewportMode] = useState<'desktop' | 'mobile'>('desktop');
  const [pdfPreviewOpen, setPdfPreviewOpen] = useState(false);
  const [activeMetricId, setActiveMetricId] = useState<string | null>(null);
  const [rulePending, setRulePending] = useState(false);

  const timersRef = useRef<number[]>([]);
  const rulePendingRef = useRef(false);
  const feedRef = useRef<HTMLDivElement | null>(null);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  }, []);

  const schedule = useCallback((fn: () => void, delayMs: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, delayMs);
    timersRef.current.push(id);
  }, []);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    if (!pdfPreviewOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPdfPreviewOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pdfPreviewOpen]);

  const activeRule: LiveRuleOption =
    ruleOptions.find((r) => r.id === selectedRuleId) ?? ruleOptions[0];

  useEffect(() => {
    const el = feedRef.current;
    if (!el || messages.length === 0) return;
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  const prefilledPrompt = useMemo(() => {
    if (stage === 'ready_round_1') return ROUND_1_PROMPT[locale];
    if (stage === 'done_round_1') return activeRule.userPrompt[locale];
    if (stage === 'memory_saved') return activeRule.round2Prompt[locale];
    return '';
  }, [stage, locale, activeRule]);

  const composerValue = draftText || prefilledPrompt;

  const resetAll = useCallback(() => {
    clearTimers();
    rulePendingRef.current = false;
    setRulePending(false);
    setStage('ready_round_1');
    setNodes(createInitialNodes());
    setMemories([BASELINE_MEMORY]);
    setMemoryFlash(false);
    setMessages([]);
    setSelectedRuleId(ruleOptions[0].id);
    setDraftText('');
    setPdfPreviewOpen(false);
  }, [clearTimers, ruleOptions]);

  const retryAnotherRule = useCallback(() => {
    clearTimers();
    rulePendingRef.current = false;
    setRulePending(false);
    setStage('done_round_1');
    setNodes(createRound1DoneNodes());
    setMemories([BASELINE_MEMORY]);
    setMemoryFlash(false);
    setMessages(createRound1DoneMessages());
    const nextIdx = (ruleOptions.findIndex((r) => r.id === activeRule.id) + 1) % ruleOptions.length;
    setSelectedRuleId(ruleOptions[nextIdx].id);
    setDraftText('');
    setPdfPreviewOpen(false);
  }, [clearTimers, ruleOptions, activeRule.id]);

  const runRound1 = useCallback(() => {
    clearTimers();
    rulePendingRef.current = false;
    setRulePending(false);
    setStage('running_round_1');
    setDraftText('');
    setPdfPreviewOpen(false);
    setMessages([{ id: 'r1-user', role: 'user', text: ROUND_1_PROMPT }]);
    setNodes(createRound1RunningNodes('start'));

    schedule(() => {
      setNodes(createRound1RunningNodes('dispatch'));
      setMessages((prev) => [...prev, ROUND_1_DISPATCH_MSG]);
    }, 260);

    schedule(() => {
      setNodes(createRound1RunningNodes('partial'));
      setMessages((prev) =>
        prev.map((m) =>
          m.id === 'r1-dispatch' && m.dispatchChips
            ? {
                ...m,
                dispatchChips: m.dispatchChips.map((c) =>
                  c.id === 'r1-core' || c.id === 'r1-metrics' ? { ...c, status: 'done' } : c,
                ),
              }
            : m,
        ),
      );
    }, 950);

    schedule(() => {
      setNodes(createRound1RunningNodes('relay'));
      setMessages((prev) => [
        ...prev.map((m) =>
          m.id === 'r1-dispatch' && m.dispatchChips
            ? {
                ...m,
                dispatchChips: m.dispatchChips.map((c) => ({ ...c, status: 'done' as const })),
              }
            : m,
        ),
        ROUND_1_RELAY_MSG,
      ]);
    }, 1650);

    schedule(() => {
      setNodes(createRound1DoneNodes());
      setMessages((prev) => [...prev, ROUND_1_DONE_MSG]);
      setStage('done_round_1');
    }, 2350);
  }, [clearTimers, schedule]);

  const applyRuleSteer = useCallback(
    (rule: LiveRuleOption, midRun: boolean) => {
      if (rulePendingRef.current) return;
      rulePendingRef.current = true;
      setRulePending(true);
      clearTimers();
      setSelectedRuleId(rule.id);
      setDraftText('');
      setMessages((prev) => [
        ...prev,
        {
          id: `r2-rule-${rule.id}`,
          role: 'user',
          text: rule.userPrompt,
          ...(midRun
            ? { badges: [{ zh: '运行中随时插话', en: 'Mid-run steer', tone: 'info' as const }] }
            : {}),
        },
      ]);

      schedule(() => {
        rulePendingRef.current = false;
        setRulePending(false);
        setNodes(createRound1DoneNodes());
        setMemories([
          BASELINE_MEMORY,
          {
            id: `mem-rule-${rule.id}`,
            tag: { zh: 'NEW', en: 'NEW' },
            title: rule.memoryTitle,
            detail: rule.memoryDetail,
            isNew: true,
          },
        ]);
        setMemoryFlash(true);
        schedule(() => setMemoryFlash(false), 1200);
        setMessages((prev) => [
          ...prev,
          {
            id: `r2-ack-${rule.id}`,
            role: 'coordinator',
            text: rule.coordinatorAck,
            badges: [
              { zh: '已写入共享记忆 preferences', en: 'Saved to shared memory', tone: 'good' },
            ],
          },
        ]);
        setStage('memory_saved');
      }, 240);
    },
    [clearTimers, schedule],
  );

  const runRound2 = useCallback(
    (rule: LiveRuleOption) => {
      clearTimers();
      setMemoryFlash(false);
      const plan = buildRound2Plan(rule);
      setStage('running_round_2');
      setDraftText('');
      setMessages((prev) => [
        ...prev,
        { id: `r3-user-${rule.id}`, role: 'user', text: rule.round2Prompt },
      ]);

      schedule(() => {
        setNodes(plan.dispatchNodes);
        setMessages((prev) => [...prev, plan.dispatchMsg]);
      }, 260);

      schedule(() => {
        setNodes(plan.doneNodes);
        setMessages((prev) => [
          ...prev.map((m) => {
            if (plan.patchInboundAckRevoked && m.id === plan.patchInboundAckRevoked.msgId) {
              return {
                ...m,
                inboundAckState: 'revoked' as const,
                inboundAckText: plan.patchInboundAckRevoked.ackText,
              };
            }
            if (m.id === plan.dispatchMsg.id && m.dispatchChips) {
              return {
                ...m,
                dispatchChips: m.dispatchChips.map((c) => ({ ...c, status: 'done' as const })),
              };
            }
            return m;
          }),
          plan.doneMsg,
        ]);
        setStage('done_round_2');
      }, 1450);
    },
    [clearTimers, schedule],
  );

  const handleSend = useCallback(() => {
    if (stage === 'ready_round_1') runRound1();
    else if (stage === 'done_round_1') applyRuleSteer(activeRule, false);
    else if (stage === 'memory_saved') runRound2(activeRule);
  }, [stage, runRound1, applyRuleSteer, activeRule, runRound2]);

  const canSend =
    !rulePending &&
    (stage === 'ready_round_1' || stage === 'done_round_1' || stage === 'memory_saved');
  const showRuleChips = stage === 'running_round_1' || stage === 'done_round_1';
  const activeMetric = VERIFIED_METRICS.find((m) => m.id === activeMetricId) ?? null;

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
        data-stage={stage}
        data-viewport={viewportMode}
      >
        <div className="lw-topbar" data-testid="lw-topbar">
          <div className="lw-topbar-left">
            <span className="lw-topbar-matter">
              <Icon name="folder" size={14} />
              <strong>
                {isEn ? 'Matter: v0.16 Launch & Positioning' : '事项：v0.16 产品发布与推广'}
              </strong>
            </span>
            <span className="lw-nongit-pill" data-testid="lw-nongit-pill">
              <span className="lw-status-dot is-running" aria-hidden="true" />
              <span>{isEn ? 'Git hidden in non-code dir' : '非代码目录已隐 Git'}</span>
            </span>
          </div>
          <div className="lw-topbar-right">
            <button
              type="button"
              className={
                'lw-top-btn lw-viewport-btn' + (viewportMode === 'mobile' ? ' is-active' : '')
              }
              data-testid="lw-viewport-toggle"
              aria-pressed={viewportMode === 'mobile'}
              onClick={() => setViewportMode((v) => (v === 'desktop' ? 'mobile' : 'desktop'))}
            >
              <Icon name="device" size={13} />
              <span>
                {viewportMode === 'mobile'
                  ? isEn
                    ? 'Desktop'
                    : '桌面视图'
                  : isEn
                    ? 'Mobile'
                    : '手机视图'}
              </span>
            </button>
            <button
              type="button"
              className="lw-top-btn"
              data-testid="lw-reset-btn"
              onClick={resetAll}
            >
              <Icon name="refresh" size={12} />
              <span>{isEn ? 'Reset' : '重来'}</span>
            </button>
          </div>
        </div>

        <div className="lw-body">
          <aside className="lw-rail" data-testid="lw-rail">
            <div className="lw-rail-block">
              <div className="lw-rail-heading">
                <span>{isEn ? 'Matter Sessions' : '事项会话'}</span>
                <span className="lw-rail-count">{nodes.length}</span>
              </div>
              <ul className="lw-tree" data-testid="lw-tree">
                {nodes.map((node) => (
                  <li
                    key={node.id}
                    className={
                      'lw-node' + (node.isCoordinator ? ' is-coord' : '') + ` is-${node.status}`
                    }
                    data-testid={`lw-node-${node.id}`}
                  >
                    <div className="lw-node-main">
                      <span className={`lw-status-dot is-${node.status}`} aria-hidden="true" />
                      <span className="lw-node-title">{node.title[locale]}</span>
                      {node.meta && <span className="lw-node-meta">{node.meta[locale]}</span>}
                    </div>
                    <div className="lw-node-tags">
                      {node.memoryTag && (
                        <span className="lw-pill is-memory" data-testid="lw-node-memory-pill">
                          {isEn ? 'Memory applied' : '已读新记忆'}
                        </span>
                      )}
                      {node.badge && (
                        <span className={`lw-pill is-${node.badgeTone ?? node.status}`}>
                          {node.badge[locale]}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>

            <div
              className={'lw-rail-block lw-memory-block' + (memoryFlash ? ' is-flashing' : '')}
              data-testid="lw-memory-panel"
            >
              <div className="lw-rail-heading">
                <span>{isEn ? 'Shared Memory' : '事项共享记忆'}</span>
                <span className="lw-rail-count">{memories.length}</span>
              </div>
              <div className="lw-memory-list">
                {memories.map((mem) => (
                  <div
                    key={mem.id}
                    className={'lw-memory-item' + (mem.isNew ? ' is-new' : '')}
                    data-testid={mem.isNew ? 'lw-memory-new' : 'lw-memory-base'}
                  >
                    <div className="lw-memory-head">
                      <span className={'lw-mem-tag' + (mem.isNew ? ' is-new' : '')}>
                        {mem.tag[locale]}
                      </span>
                      <strong>{mem.title[locale]}</strong>
                    </div>
                    <p>{mem.detail[locale]}</p>
                  </div>
                ))}
              </div>
            </div>
          </aside>

          <div className="lw-chat-pane" data-testid="lw-chat-pane">
            <LiveWorkbenchFeed
              locale={locale}
              isEn={isEn}
              messages={messages}
              pdfPreviewOpen={pdfPreviewOpen}
              onTogglePdfPreview={() => setPdfPreviewOpen((v) => !v)}
              onClosePdfPreview={() => setPdfPreviewOpen(false)}
              feedRef={feedRef}
            />

            <div className="lw-composer-dock" data-testid="lw-composer-dock">
              {showRuleChips && (
                <div className="lw-preset-bar" data-testid="lw-rule-chips">
                  <span className="lw-preset-label">
                    {stage === 'running_round_1'
                      ? isEn
                        ? 'Steer mid-run (non-blocking):'
                        : '运行中也可随时插话改规矩：'
                      : isEn
                        ? 'Try steering — set a live rule:'
                        : '试试插话立规矩（点即发送）：'}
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
                        onClick={() => applyRuleSteer(rule, stage === 'running_round_1')}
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

              {stage === 'memory_saved' && (
                <div className="lw-preset-bar" data-testid="lw-round2-hint">
                  <span className="lw-preset-label">
                    {isEn
                      ? 'New memory is live in the left rail — send Act 3 to watch behavior change:'
                      : '新记忆已亮入左栏 — 点击发送第 3 幕，亲眼见证行为变化：'}
                  </span>
                </div>
              )}

              {stage === 'done_round_2' ? (
                <div className="lw-finish-bar" data-testid="lw-finish-bar">
                  <span className="lw-finish-copy">
                    {isEn
                      ? 'Done? Every session stays native — close Pier anytime and continue in your original CLI or app.'
                      : '体验完了？所有会话直连原生运行时，用了 Pier 依然随时回原生终端/客户端无缝接着聊'}
                  </span>
                  <div className="lw-finish-actions">
                    <button
                      type="button"
                      className="btn btn-primary lw-finish-btn"
                      data-testid="lw-finish-install"
                      onClick={onJumpQuickStart}
                    >
                      {isEn ? '1-Minute Local Install ↓' : '1 分钟复制到本机安装 ↓'}
                    </button>
                    <button
                      type="button"
                      className="btn lw-finish-btn"
                      data-testid="lw-try-another-rule"
                      onClick={retryAnotherRule}
                    >
                      {isEn ? 'Try another rule ↺' : '再试另一条规矩 ↺'}
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  className="lw-input-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (canSend) handleSend();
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
                    onChange={(e) => setDraftText(e.target.value)}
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
        </div>
      </div>

      <div className="lw-metrics-strip" data-testid="lw-metrics-strip">
        <div className="lw-metrics-row" role="list">
          {VERIFIED_METRICS.map((item) => {
            const isActive = activeMetricId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={'lw-metric-cell' + (isActive ? ' is-active' : '')}
                data-testid={`lw-metric-${item.id}`}
                aria-expanded={isActive}
                onClick={() => setActiveMetricId((cur) => (cur === item.id ? null : item.id))}
              >
                <span className="lw-metric-label">{item.label[locale]}</span>
                <strong className="lw-metric-val">{item.value[locale]}</strong>
              </button>
            );
          })}
        </div>
        {activeMetric && (
          <div className="lw-metric-evidence" data-testid="lw-metric-evidence">
            <span>{activeMetric.evidence[locale]}</span>
          </div>
        )}
      </div>
    </section>
  );
}
