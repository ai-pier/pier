import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type {
  PierWebSlotContexts,
  PierWorkspaceViewContext,
  SidebarSessionPill,
  SidebarSessionRowHandle,
} from '@ai-pier/core/plugin';
import { PierAssistBar, type PierAssistPreset } from '@ai-pier/react';
import {
  getShowcaseCronJobs,
  getShowcaseUsageData,
  SHOWCASE_MATTER_LEAD_SESSION_ID,
  SHOWCASE_MATTER_SESSION_IDS,
  type ShowcaseCronJob,
} from './showcase-scenarios.ts';

export function ShowcaseCronView({ ctx }: { ctx: PierWorkspaceViewContext }) {
  const isEn = ctx.isEn;
  const [jobs, setJobs] = useState<ShowcaseCronJob[]>(() => getShowcaseCronJobs(ctx.locale));
  const [lastTriggeredId, setLastTriggeredId] = useState('');
  const [assistNotice, setAssistNotice] = useState('');

  useEffect(() => {
    setJobs(getShowcaseCronJobs(ctx.locale));
  }, [ctx.locale]);

  const assistPresets: readonly PierAssistPreset[] = useMemo(
    () => [
      {
        id: 'weekly-brief',
        label: isEn ? 'Weekday 09:00 Digest' : '每天早 9 点汇总事项进展',
        icon: 'clock',
        intent: isEn
          ? 'Schedule a weekday 09:00 digest summarizing all active matters without spamming chat.'
          : '帮我加一条工作日早 9 点定时任务，汇总所有活跃事项进展与阻塞。',
      },
      {
        id: 'quota-guard',
        label: isEn ? 'Check Shared Quota' : '每晚检查共享额度余量',
        icon: 'shield',
        intent: isEn
          ? 'Add an evening check to report remaining shared quota pools across devices.'
          : '每晚 20:00 自动检查同账号共享额度余量，低于 20% 提醒我。',
      },
    ],
    [isEn],
  );

  const handleSimulatedAssist = (request: { intent: string }) => {
    const newId = `cron-assist-${Date.now()}`;
    setJobs((prev) => [
      {
        id: newId,
        name: isEn ? 'AI-Assisted Schedule (Created in 1 Line)' : '主控代配定时任务（一句话创建）',
        kind: 'cron',
        schedule: '0 9 * * 1-5',
        timezone: 'Asia/Shanghai',
        targetDevice: isEn ? 'Center Hub' : '本机中控',
        targetAgent: 'Codex',
        prompt: request.intent,
        enabled: true,
        lastStatus: 'scheduled',
        lastRunAt: isEn ? 'Just created' : '刚由主控代配',
        nextRunAt: isEn ? 'Tomorrow 09:00' : '明天 09:00',
      },
      ...prev,
    ]);
    setAssistNotice(
      isEn
        ? 'Coordinator parsed your sentence and added the schedule without a form.'
        : '主控已根据你的大白话自动落盘定时任务，无需手填 Cron 表单。',
    );
    return {
      outcome: 'routed' as const,
      sessionId: SHOWCASE_MATTER_LEAD_SESSION_ID,
      message: isEn ? 'Schedule added by coordinator.' : '已由主控代配新增定时任务。',
    };
  };

  const toggleJob = (id: string) => {
    setJobs((prev) => prev.map((job) => (job.id === id ? { ...job, enabled: !job.enabled } : job)));
  };

  const runNow = (id: string) => {
    setLastTriggeredId(id);
    setJobs((prev) =>
      prev.map((job) =>
        job.id === id
          ? { ...job, lastStatus: 'succeeded', lastRunAt: isEn ? 'Just now' : '刚刚' }
          : job,
      ),
    );
  };

  return (
    <main
      className="workspace-page sc-plugin-page"
      aria-label={isEn ? 'Automations' : '定时任务'}
      data-testid="showcase-cron-view"
    >
      <div className="page-content sc-page-wide">
        <header className="sc-page-head">
          <div>
            <h1>{isEn ? 'Automations · Cron & One-Shot' : '定时任务 · 周期 Cron 与一次性触发'}</h1>
            <p className="sc-page-sub">
              {isEn
                ? 'Schedule 5-field cron expressions or one-shot wakeups to dispatch work across paired devices.'
                : '按 5 段 Cron 表达式或指定时间一次性触发，自动唤醒或派发跨设备会话任务。'}
            </p>
          </div>
          <code className="sc-cli-hint">pier cron add &quot;0 9 * * 1-5&quot; --session ...</code>
        </header>

        <PierAssistBar
          variant="compact"
          testId="showcase-cron-assist-bar"
          capability="cron"
          locale={ctx.locale}
          title={
            isEn
              ? 'Tell your coordinator what to schedule in plain language — zero form wall'
              : 'AI 原生主控代配：用一句话加定时巡检，告别 Cron 表单墙'
          }
          presets={assistPresets}
          placeholder={
            isEn
              ? 'e.g. Summarize active matters every weekday at 9am'
              : '例：每天早 9 点汇总所有事项进展并发给我'
          }
          submitLabel={isEn ? 'Ask Coordinator' : '交给主控代配'}
          onAssist={handleSimulatedAssist}
        />
        {assistNotice && (
          <div className="sc-preview-toast" role="status" data-testid="showcase-cron-assist-notice">
            {assistNotice}
          </div>
        )}

        <div className="sc-cron-list">
          {jobs.map((job) => (
            <article
              key={job.id}
              className={'sc-cron-card' + (!job.enabled ? ' is-paused' : '')}
              data-testid={'cron-job-' + job.id}
            >
              <div className="sc-cron-top">
                <div className="sc-cron-title-row">
                  <strong>{job.name}</strong>
                  <span className={'sc-pill ' + (job.kind === 'cron' ? 'is-cron' : 'is-once')}>
                    {job.kind === 'cron'
                      ? isEn
                        ? 'Recurring Cron'
                        : '周期 Cron'
                      : isEn
                        ? 'One-Shot Trigger'
                        : '一次性触发'}
                  </span>
                  <span className={'sc-pill ' + (job.enabled ? 'is-live' : 'is-muted')}>
                    {job.enabled ? (isEn ? 'Enabled' : '已启用') : isEn ? 'Paused' : '已暂停'}
                  </span>
                </div>
                <div className="sc-cron-actions">
                  <button
                    type="button"
                    className="btn sc-wb-mini-btn"
                    onClick={() => runNow(job.id)}
                  >
                    {lastTriggeredId === job.id
                      ? isEn
                        ? 'Dispatched'
                        : '已触发试跑'
                      : isEn
                        ? 'Run Now'
                        : '立即试跑'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost sc-wb-mini-btn"
                    onClick={() => toggleJob(job.id)}
                  >
                    {job.enabled ? (isEn ? 'Pause' : '暂停') : isEn ? 'Resume' : '恢复'}
                  </button>
                </div>
              </div>
              <p className="sc-cron-prompt">{job.prompt}</p>
              <div className="sc-cron-meta">
                <code>{job.schedule}</code>
                <span>{job.timezone}</span>
                <span>
                  {job.targetDevice} · {job.targetAgent}
                </span>
                <span>
                  {isEn ? 'Last: ' : '上次：'}
                  {job.lastRunAt}
                </span>
                <span>
                  {isEn ? 'Next: ' : '下次：'}
                  {job.nextRunAt}
                </span>
              </div>
            </article>
          ))}
        </div>
      </div>
    </main>
  );
}

export function ShowcaseUsageView({ ctx }: { ctx: PierWorkspaceViewContext }) {
  const isEn = ctx.isEn;
  const [range, setRange] = useState<'7d' | '30d'>('7d');
  const data = getShowcaseUsageData(ctx.locale, range);

  return (
    <main
      className="workspace-page sc-plugin-page"
      aria-label={isEn ? 'Token Usage Analytics' : 'Token 用量统计'}
      data-testid="showcase-usage-view"
    >
      <div className="page-content sc-page-wide">
        <header className="sc-page-head">
          <div>
            <h1>
              {isEn ? 'Token Usage · Cross-Device & Multi-Channel' : '跨设备多通道 Token 用量统计'}
            </h1>
            <p className="sc-page-sub">
              {isEn
                ? 'Aggregated token telemetry across Mac Workstation, Linux Devbox, and configured proxy gateways.'
                : '聚合 Mac 工作站、Linux 开发机、压测节点与各代理通道的 Token 消耗与缓存命中。'}
            </p>
          </div>
          <div className="sc-seg" role="group" aria-label={isEn ? 'Time range' : '统计周期'}>
            <button
              type="button"
              className={range === '7d' ? 'is-active' : ''}
              aria-pressed={range === '7d'}
              onClick={() => setRange('7d')}
            >
              {isEn ? 'Last 7d' : '近 7 天'}
            </button>
            <button
              type="button"
              className={range === '30d' ? 'is-active' : ''}
              aria-pressed={range === '30d'}
              onClick={() => setRange('30d')}
            >
              {isEn ? 'Last 30d' : '近 30 天'}
            </button>
          </div>
        </header>

        <section className="sc-usage-kpis">
          <div className="sc-kpi-card">
            <span>{isEn ? 'Total Tokens' : '总 Token 用量'}</span>
            <strong>{data.totalTokens}</strong>
          </div>
          <div className="sc-kpi-card">
            <span>{isEn ? 'Input / Output' : '输入 / 输出'}</span>
            <strong>
              {data.inputTokens} / {data.outputTokens}
            </strong>
          </div>
          <div className="sc-kpi-card">
            <span>{isEn ? 'Cache Read' : '缓存命中读取'}</span>
            <strong>{data.cacheReadTokens}</strong>
          </div>
          <div className="sc-kpi-card">
            <span>{isEn ? 'Estimated Spend' : '估算费用'}</span>
            <strong>{data.estimatedCost}</strong>
          </div>
        </section>

        <div className="sc-usage-grid">
          <section className="sc-usage-card">
            <h2>{isEn ? 'By Model Channel' : '按模型通道分布'}</h2>
            <ul className="sc-bar-list">
              {data.channels.map((ch) => (
                <li key={ch.name}>
                  <div className="sc-bar-head">
                    <strong>{ch.name}</strong>
                    <code>{ch.wireApi}</code>
                    <span>
                      {ch.tokens} · {ch.cost}
                    </span>
                  </div>
                  <div className="sc-bar-track">
                    <div className="sc-bar-fill" style={{ width: `${ch.sharePct}%` }} />
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section className="sc-usage-card">
            <h2>{isEn ? 'By Paired Device' : '按配对设备分布'}</h2>
            <ul className="sc-bar-list">
              {data.devices.map((dev) => (
                <li key={dev.name}>
                  <div className="sc-bar-head">
                    <strong>{dev.name}</strong>
                    <span>
                      {dev.sessions} {isEn ? 'sessions' : '会话'} · {dev.tokens}
                    </span>
                  </div>
                  <div className="sc-bar-track">
                    <div
                      className="sc-bar-fill is-secondary"
                      style={{ width: `${dev.sharePct}%` }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </main>
  );
}

function MountedShowcaseRow({
  session,
  mountSessionRow,
  isLead,
  isEn,
  needsDecision,
}: {
  session: Session;
  mountSessionRow: PierWebSlotContexts['sidebar.top']['mountSessionRow'];
  isLead: boolean;
  isEn: boolean;
  needsDecision: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<SidebarSessionRowHandle | undefined>(undefined);
  const pills = useMemo<SidebarSessionPill[]>(() => {
    const out: SidebarSessionPill[] = [];
    if (isLead) out.push({ label: isEn ? 'Lead' : '主控', tone: 'muted' });
    if (needsDecision) out.push({ label: isEn ? 'Decision' : '待拍板', tone: 'warning' });
    return out;
  }, [isLead, needsDecision, isEn]);

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const handle = mountSessionRow(node, { session, pills });
    handleRef.current = handle;
    return () => {
      handle.dispose();
      handleRef.current = undefined;
    };
  }, [mountSessionRow]);

  useEffect(() => {
    handleRef.current?.update({ session, pills });
  }, [session, pills]);

  return (
    <li className="sc-matter-row-wrap">
      <div ref={hostRef} />
    </li>
  );
}

export function ShowcaseMatterSidebar({
  ctx,
  resolvedDecision,
}: {
  ctx: PierWebSlotContexts['sidebar.top'];
  resolvedDecision: boolean;
}) {
  const { isEn, sessions, mountSessionRow } = ctx;
  const [supervisorOnly, setSupervisorOnly] = useState(false);

  const matterSessions = sessions.filter((s) => SHOWCASE_MATTER_SESSION_IDS.has(s.id));
  if (matterSessions.length === 0) return null;

  const visibleSessions = supervisorOnly
    ? matterSessions.filter((s) => s.id === SHOWCASE_MATTER_LEAD_SESSION_ID)
    : matterSessions;

  return (
    <section
      className="sc-matter-sidebar"
      aria-label={isEn ? 'Matters' : '事项分组'}
      data-testid="showcase-matter-sidebar"
    >
      <div className="sc-matter-sb-head">
        <div className="sc-matter-sb-title">
          <span className="sc-matter-kicker">{isEn ? 'Matter' : '事项'}</span>
          <strong>
            {isEn ? 'v0.16 Release & Gateway Reliability' : 'v0.16 发布与支付网关专项'}
          </strong>
        </div>
        <button
          type="button"
          className={'sc-chip-btn' + (supervisorOnly ? ' is-active' : '')}
          aria-pressed={supervisorOnly}
          data-testid="showcase-supervisor-toggle"
          onClick={() => setSupervisorOnly((v) => !v)}
        >
          {isEn ? 'Lead View' : '主控视角'}
        </button>
      </div>
      <div className="sc-matter-bootstrap-hint">
        <code>pier matter start &quot;{isEn ? 'v0.16 Release' : 'v0.16 发布专项'}&quot;</code>
      </div>
      <ul className="session-list sc-matter-list">
        {visibleSessions.map((session) => (
          <MountedShowcaseRow
            key={session.id}
            session={session}
            mountSessionRow={mountSessionRow}
            isLead={session.id === SHOWCASE_MATTER_LEAD_SESSION_ID}
            needsDecision={!resolvedDecision && session.id === SHOWCASE_MATTER_LEAD_SESSION_ID}
            isEn={isEn}
          />
        ))}
      </ul>
    </section>
  );
}

interface DecisionOption {
  letter: 'A' | 'B' | 'C';
  titleZh: string;
  titleEn: string;
  noteZh: string;
  noteEn: string;
}

const decisionOptions: readonly DecisionOption[] = [
  {
    letter: 'A',
    titleZh: '立即全量开启按块 flush（推荐）',
    titleEn: 'Roll out per-chunk flush to 100% now (Recommended)',
    noteZh: '压测已验证 P99 降至 42ms，零错误，收益最大。',
    noteEn: 'Load test verified P99 at 42ms with 0 errors.',
  },
  {
    letter: 'B',
    titleZh: '先按 25% 灰度观察 30 分钟后自动全量',
    titleEn: 'Canary at 25% for 30m, then promote via Cron',
    noteZh: '配合一次性 Cron 触发复核错误预算，风险最低。',
    noteEn: 'Pair with a one-shot Cron trigger to check error budget.',
  },
  {
    letter: 'C',
    titleZh: '暂缓发布，先补齐慢消费者背压压测',
    titleEn: 'Hold rollout until slow-consumer backpressure benchmark finishes',
    noteZh: '在 Linux 压测机补充 10KB/s 慢链路用例后再放行。',
    noteEn: 'Add 10KB/s slow-link tests on the load-test node first.',
  },
];

export function ShowcaseDecisionCard({
  ctx,
  decidedChoice,
  onDecide,
  onReset,
}: {
  ctx: PierWebSlotContexts['thread.top'];
  decidedChoice: string;
  onDecide(choice: string): void;
  onReset(): void;
}) {
  const { session, isEn, canReply, sendMessage } = ctx;
  const [showRationale, setShowRationale] = useState(false);
  const [busyLetter, setBusyLetter] = useState('');

  if (session.id !== SHOWCASE_MATTER_LEAD_SESSION_ID) return null;

  const choose = async (opt: DecisionOption) => {
    if (busyLetter || !canReply) return;
    const label = `${opt.letter}. ${isEn ? opt.titleEn : opt.titleZh}`;
    setBusyLetter(opt.letter);
    try {
      await sendMessage(isEn ? `Decision on release strategy: ${label}` : `人工拍板决定：${label}`);
      onDecide(label);
    } finally {
      setBusyLetter('');
    }
  };

  return (
    <section
      className="sc-decision-strip"
      data-testid="showcase-decision-card"
      aria-label={isEn ? 'Escalation awaiting decision' : '待拍板决策卡'}
    >
      <div className="sc-decision-card">
        <div className="sc-decision-head">
          <div className="sc-decision-badges">
            <span className={'sc-pill ' + (decidedChoice ? 'is-live' : 'is-warn')}>
              {decidedChoice ? (isEn ? 'Decided' : '已拍板') : isEn ? 'Needs Decision' : '待拍板'}
            </span>
            <span className="sc-pill is-muted">
              {isEn ? 'Supervisor View · Matter Lead' : '主控视角 · 事项主控'}
            </span>
          </div>
          <code className="sc-decision-cmd">
            pier matter start &quot;{isEn ? 'v0.16 Release & Gateway' : 'v0.16 发布与支付网关专项'}
            &quot;
          </code>
        </div>

        <h3 className="sc-decision-title">
          {isEn
            ? 'Streaming flush fix passed load tests — choose rollout strategy for production'
            : '流式按块 flush 修复已通过压测，请拍板生产发布策略'}
        </h3>

        <div className="sc-decision-rationale-wrap">
          <button
            type="button"
            className="quiet-link-btn"
            data-testid="decision-rationale-toggle"
            aria-expanded={showRationale}
            onClick={() => setShowRationale((v) => !v)}
          >
            {showRationale
              ? isEn
                ? 'Hide rationale ▴'
                : '收起详细理由 ▴'
              : isEn
                ? 'Show rationale ▾'
                : '展开详细理由 ▾'}
          </button>
          {showRationale && (
            <p className="sc-decision-rationale" data-testid="decision-rationale-body">
              {isEn
                ? 'Mac Codex fixed the 64KB chunk flush bottleneck found by Linux Agy App, cutting P99 TTFB from 74ms to 42ms across 1,005 sessions. Because disabling proxy buffering increases small-packet write frequency by ~18%, the coordinator escalated the rollout pace for your one-click sign-off.'
                : 'Mac Codex 已根据 Linux 开发机 Agy App 定位的 64KB 缓冲根因完成修复，1,005 并发会话 P99 首字节从 74ms 降至 42ms。由于关闭代理缓冲后小包写频率上升约 18%，主控会话将灰度节奏升级请你一键拍板，确认后自动通知成员会话继续执行。'}
            </p>
          )}
        </div>

        {decidedChoice ? (
          <div className="sc-decision-resolved" data-testid="decision-resolved-banner">
            <span>
              {isEn ? 'Submitted decision: ' : '已提交拍板意见：'}
              <strong>{decidedChoice}</strong>
            </span>
            <button type="button" className="btn sc-wb-mini-btn" onClick={onReset}>
              {isEn ? 'Reset Demo Card' : '重置决策卡'}
            </button>
          </div>
        ) : (
          <div className="sc-decision-options">
            {decisionOptions.map((opt) => (
              <button
                key={opt.letter}
                type="button"
                className="sc-decision-opt"
                data-testid={'decision-option-' + opt.letter}
                disabled={Boolean(busyLetter) || !canReply}
                onClick={() => void choose(opt)}
              >
                <span className="sc-decision-letter">{opt.letter}</span>
                <span className="sc-decision-opt-copy">
                  <strong>{isEn ? opt.titleEn : opt.titleZh}</strong>
                  <small>{isEn ? opt.noteEn : opt.noteZh}</small>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
