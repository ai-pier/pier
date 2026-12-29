import { useEffect, useMemo, useState } from 'react';
import type { PierWebSlotContexts, PierWorkspaceViewContext } from '@ai-pier/core/plugin';
import { PierAssistBar, type PierAssistPreset } from '@ai-pier/react';
import {
  getShowcaseCronJobs,
  getShowcaseUsageData,
  SHOWCASE_MATTER_A_LEAD_ID,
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
        name: isEn
          ? 'AI-Assisted Schedule (Created in 1 Line)'
          : 'Agent 辅助定时任务（一句话创建）',
        kind: 'cron',
        schedule: '0 9 * * 1-5',
        timezone: 'Asia/Shanghai',
        targetDevice: isEn ? 'Center Hub' : '本机中控',
        targetAgent: 'Codex',
        prompt: request.intent,
        enabled: true,
        lastStatus: 'scheduled',
        lastRunAt: isEn ? 'Just created' : '刚由 Agent 创建',
        nextRunAt: isEn ? 'Tomorrow 09:00' : '明天 09:00',
      },
      ...prev,
    ]);
    setAssistNotice(
      isEn
        ? 'Agent parsed your sentence and added the schedule without a form.'
        : 'Agent 已根据你的大白话自动落盘定时任务，无需手填 Cron 表单。',
    );
    return {
      outcome: 'routed' as const,
      sessionId: SHOWCASE_MATTER_A_LEAD_ID,
      message: isEn ? 'Schedule added by Agent.' : '已由 Agent 新增定时任务。',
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
              ? 'Describe what to schedule in plain language — configure with a new Agent session'
              : '用独立会话让 Agent 帮你加定时任务，告别复杂 Cron 表单'
          }
          presets={assistPresets}
          placeholder={
            isEn
              ? 'e.g. Summarize active matters every weekday at 9am'
              : '例：每天早 9 点汇总所有事项进展并发给我'
          }
          submitLabel={isEn ? 'Ask Agent' : '让 Agent 帮我配'}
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
    titleZh: '立即全量上线新发布页（推荐）',
    titleEn: 'Launch the updated page to 100% now (Recommended)',
    noteZh: '跨模型复核与弱网测试全部通过，首屏等待已减半。',
    noteEn: 'Cross-review and slow-link checks passed with faster first paint.',
  },
  {
    letter: 'B',
    titleZh: '先按 25% 灰度观察 30 分钟后自动全量',
    titleEn: 'Canary at 25% for 30m, then promote via Cron',
    noteZh: '配合一次性定时复核检查错误率，节奏更稳妥。',
    noteEn: 'Pair with a one-shot schedule to confirm error budget.',
  },
  {
    letter: 'C',
    titleZh: '暂缓上线，先补充海外弱网实测',
    titleEn: 'Hold launch until extra slow-network checks complete',
    noteZh: '先在压测节点补跑弱网场景再放行发布。',
    noteEn: 'Run one more slow-link pass before shipping.',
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

  if (session.id !== SHOWCASE_MATTER_A_LEAD_ID) return null;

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
            pier matter start &quot;{isEn ? 'Starlight Gateway v2.0' : '星海网关 · v2.0 迭代'}
            &quot;
          </code>
        </div>

        <h3 className="sc-decision-title">
          {isEn
            ? 'Starlight v2.0 cross-review passed — choose your rollout pace'
            : '星海网关 v2.0 交叉复核已通过，请拍板上线节奏'}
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
                ? 'Mac finished the streaming fix traced on Linux, cutting slow-network first-paint wait in half with P99 holding at 42ms. Because disabling upstream buffering sends smaller chunks more often, the coordinator escalated the rollout pace for your one-click sign-off.'
                : 'Mac 会话已承接 Linux 开发机的排查根因完成修复，弱网首屏等待减半、P99 稳定 42ms。由于按块输出会略微增加小包发送频次，主控将上线节奏升级请你一键拍板，确认后自动通知各条子线收尾。'}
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
