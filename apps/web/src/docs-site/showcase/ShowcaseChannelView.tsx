import { useEffect, useRef, useState } from 'react';
import type { PierWorkspaceViewContext } from '@ai-pier/core/plugin';
import type {
  OverlayDemoChannelActivity,
  OverlayDemoChannelRule,
  OverlayDemoChannelTab,
} from '../docs-overlay-sanitize.ts';
import { getLiveMatter } from '../live-workbench-data.ts';

type SubTabKey = 'todos' | 'rules' | 'activity';

interface SimRunState {
  readonly rule: OverlayDemoChannelRule;
  readonly resolved: boolean;
}

export function ShowcaseChannelView({
  ctx,
  tab,
  onJumpSession,
}: {
  readonly ctx: PierWorkspaceViewContext;
  readonly tab: OverlayDemoChannelTab;
  readonly onJumpSession: (sessionId: string, inboundContext?: string) => void;
}) {
  const { locale, isEn } = ctx;
  const [subTab, setSubTab] = useState<SubTabKey>('rules');
  const [simRun, setSimRun] = useState<SimRunState | null>(null);
  const [activities, setActivities] = useState<OverlayDemoChannelActivity[]>(() => [
    ...tab.activities,
  ]);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setActivities([...tab.activities]);
  }, [tab.activities]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const resolveTargetSessionId = (rule: OverlayDemoChannelRule): string => {
    if (rule.targetSessionId) return rule.targetSessionId;
    if (rule.targetMatterId) return getLiveMatter(rule.targetMatterId).demoLeadSessionId;
    return getLiveMatter('matter_a').demoLeadSessionId;
  };

  const triggerRule = (rule: OverlayDemoChannelRule) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setSimRun({ rule, resolved: false });
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setSimRun((cur) => (cur && cur.rule.id === rule.id ? { ...cur, resolved: true } : cur));
      setActivities((prev) => [
        {
          id: `sim-${rule.id}-${Date.now()}`,
          time: { zh: '刚刚', en: 'Just now' },
          title: rule.simulatedEvent.title,
          detail: rule.simulatedEvent.coordinatorContext,
          badge: rule.simulatedEvent.resolvedBadge,
        },
        ...prev,
      ]);
    }, 420);
  };

  return (
    <main
      className="workspace-page sc-plugin-page"
      aria-label={tab.tabLabel[locale]}
      data-testid="showcase-channel-view"
    >
      <div className="page-content sc-page-wide">
        <header className="sc-page-head">
          <div>
            <h1>{tab.pageTitle[locale]}</h1>
            <p className="sc-page-sub">{tab.pageSubtitle[locale]}</p>
          </div>
          <div className="sc-seg" role="tablist" aria-label={tab.tabLabel[locale]}>
            {(['todos', 'rules', 'activity'] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                className={subTab === key ? 'is-active' : ''}
                aria-selected={subTab === key}
                data-testid={`sc-channel-subtab-${key}`}
                onClick={() => setSubTab(key)}
              >
                {tab.subTabLabels[key][locale]}
              </button>
            ))}
          </div>
        </header>

        {tab.safetyBanner && (
          <div className="sc-channel-safety" data-testid="sc-channel-safety">
            {tab.safetyBanner[locale]}
          </div>
        )}

        {simRun && (
          <section className="sc-channel-sim-card" data-testid="sc-channel-sim-result">
            <div className="sc-cron-top">
              <div className="sc-cron-title-row">
                <strong>{simRun.rule.simulatedEvent.title[locale]}</strong>
                <span className={'sc-pill ' + (simRun.resolved ? 'is-live' : 'is-warn')}>
                  {simRun.resolved
                    ? simRun.rule.simulatedEvent.resolvedBadge[locale]
                    : simRun.rule.simulatedEvent.statusBadge[locale]}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-primary sc-wb-mini-btn"
                data-testid="sc-channel-jump-btn"
                onClick={() =>
                  onJumpSession(
                    resolveTargetSessionId(simRun.rule),
                    simRun.rule.simulatedEvent.coordinatorContext[locale],
                  )
                }
              >
                {simRun.rule.simulatedEvent.jumpLabel?.[locale] ??
                  (isEn ? 'Open Coordinator Thread →' : '进入对应事项主控查看 →')}
              </button>
            </div>
            <p className="sc-cron-prompt">{simRun.rule.simulatedEvent.detail[locale]}</p>
            <div className="sc-channel-sim-context">
              {simRun.rule.simulatedEvent.coordinatorContext[locale]}
            </div>
          </section>
        )}

        {subTab === 'todos' && (
          <div className="sc-cron-list" data-testid="sc-channel-todos">
            {tab.todos.map((item) => (
              <article key={item.id} className="sc-cron-card">
                <div className="sc-cron-top">
                  <div className="sc-cron-title-row">
                    <strong>{item.title[locale]}</strong>
                    <span className="sc-pill is-muted">{item.source[locale]}</span>
                    <span
                      className={
                        'sc-pill ' +
                        (item.statusTone === 'warn'
                          ? 'is-warn'
                          : item.statusTone === 'good'
                            ? 'is-live'
                            : 'is-once')
                      }
                    >
                      {item.statusBadge[locale]}
                    </span>
                  </div>
                  {item.targetSessionId && (
                    <button
                      type="button"
                      className="btn sc-wb-mini-btn"
                      onClick={() => onJumpSession(item.targetSessionId!)}
                    >
                      {item.actionLabel?.[locale] ?? (isEn ? 'Open Thread →' : '进入会话 →')}
                    </button>
                  )}
                </div>
                <p className="sc-cron-prompt">{item.detail[locale]}</p>
              </article>
            ))}
          </div>
        )}

        {subTab === 'rules' && (
          <div className="sc-cron-list" data-testid="sc-channel-rules">
            {tab.rules.map((rule) => (
              <article
                key={rule.id}
                className="sc-cron-card"
                data-testid={`sc-channel-rule-${rule.id}`}
              >
                <div className="sc-cron-top">
                  <div className="sc-cron-title-row">
                    <strong>{rule.title[locale]}</strong>
                    <span className="sc-pill is-once">{rule.modeBadge[locale]}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary sc-wb-mini-btn"
                    data-testid={`sc-channel-trigger-${rule.id}`}
                    onClick={() => triggerRule(rule)}
                  >
                    {rule.triggerLabel[locale]}
                  </button>
                </div>
                <p className="sc-cron-prompt">{rule.summary[locale]}</p>
              </article>
            ))}
          </div>
        )}

        {subTab === 'activity' && (
          <div className="sc-cron-list" data-testid="sc-channel-activity">
            {activities.map((entry) => (
              <article key={entry.id} className="sc-cron-card">
                <div className="sc-cron-top">
                  <div className="sc-cron-title-row">
                    <strong>{entry.title[locale]}</strong>
                    {entry.badge && <span className="sc-pill is-live">{entry.badge[locale]}</span>}
                  </div>
                  <span className="sc-wb-meta">{entry.time[locale]}</span>
                </div>
                <p className="sc-cron-prompt">{entry.detail[locale]}</p>
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
