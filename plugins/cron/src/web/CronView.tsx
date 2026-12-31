import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierSidePaneClient, PierWebPluginHost } from '@ai-pier/core/plugin';
import { CronAssistHeader } from './CronAssistHeader.tsx';
import type {
  CronHistoryResponse,
  CronJob,
  CronJobResponse,
  CronJobsListResponse,
  CronRun,
  CronRunResponse,
} from '../model.ts';
import { getDefaultTimezone } from '../schedule.ts';
import { CronEditor } from './CronEditor.tsx';
import { CronJobCard } from './CronJobCard.tsx';
import {
  editorPatch,
  editorPayload,
  toDatetimeLocalValue,
  type EditorFormState,
} from './editor-form.ts';
import { extractErrorMessage, formatCountdown } from './format.ts';

export interface CronViewProps {
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  sessions: readonly Session[];
  selectedSessionId?: string;
  devices: readonly { id: string; name: string; online: boolean }[];
  runtimes: readonly RuntimeSource[];
  onSelectSession(sessionId: string): void;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
}

type StatusFilter = 'all' | 'enabled' | 'paused';

export function CronView({
  client,
  locale,
  theme,
  sessions,
  selectedSessionId,
  devices,
  runtimes,
  onSelectSession,
  onAssist,
}: CronViewProps) {
  const isEn = locale === 'en';
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [defaultTz, setDefaultTz] = useState<string>(() => getDefaultTimezone());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [busyJobIds, setBusyJobIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [expandedHistoryIds, setExpandedHistoryIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [historyByJob, setHistoryByJob] = useState<Record<string, CronRun[]>>({});
  const [historyLoadingIds, setHistoryLoadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [historyErrorByJob, setHistoryErrorByJob] = useState<Record<string, string>>({});

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorForm, setEditorForm] = useState<EditorFormState | null>(null);
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);

  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const creatableRuntimes = useMemo(() => runtimes.filter((r) => r.canCreate), [runtimes]);

  const loadJobs = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await client.request<CronJobsListResponse>('/api/plugins/cron/jobs');
        setJobs(res.jobs);
        if (res.defaultTimezone) setDefaultTz(res.defaultTimezone);
      } catch (err) {
        setError(extractErrorMessage(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [client],
  );

  useEffect(() => {
    void loadJobs(false);
  }, [loadJobs]);

  // Lightweight countdown tick (every 15 seconds) so next-run badges stay fresh.
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  // Close modal on Escape key.
  useEffect(() => {
    if (!editorOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !editorSaving) {
        setEditorOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editorOpen, editorSaving]);

  const fetchHistory = useCallback(
    async (jobId: string) => {
      setHistoryLoadingIds((prev) => new Set(prev).add(jobId));
      setHistoryErrorByJob((prev) => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
      try {
        const res = await client.request<CronHistoryResponse>(
          `/api/plugins/cron/jobs/${encodeURIComponent(jobId)}/runs?limit=20`,
        );
        setHistoryByJob((prev) => ({ ...prev, [jobId]: res.runs }));
      } catch (err) {
        setHistoryErrorByJob((prev) => ({ ...prev, [jobId]: extractErrorMessage(err) }));
      } finally {
        setHistoryLoadingIds((prev) => {
          const next = new Set(prev);
          next.delete(jobId);
          return next;
        });
      }
    },
    [client],
  );

  const toggleHistory = useCallback(
    (jobId: string) => {
      setExpandedHistoryIds((prev) => {
        const next = new Set(prev);
        if (next.has(jobId)) {
          next.delete(jobId);
        } else {
          next.add(jobId);
          void fetchHistory(jobId);
        }
        return next;
      });
    },
    [fetchHistory],
  );

  const setJobBusy = useCallback((jobId: string, busy: boolean) => {
    setBusyJobIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(jobId);
      else next.delete(jobId);
      return next;
    });
  }, []);

  const handleToggleEnabled = useCallback(
    async (job: CronJob) => {
      setJobBusy(job.id, true);
      setError(null);
      try {
        const res = await client.request<CronJobResponse>(
          `/api/plugins/cron/jobs/${encodeURIComponent(job.id)}`,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: !job.enabled }),
          },
        );
        setJobs((prev) => prev.map((item) => (item.id === job.id ? res.job : item)));
        setNowMs(Date.now());
      } catch (err) {
        setError(extractErrorMessage(err));
      } finally {
        setJobBusy(job.id, false);
      }
    },
    [client, setJobBusy],
  );

  const handleRunNow = useCallback(
    async (job: CronJob) => {
      setJobBusy(job.id, true);
      setError(null);
      try {
        const res = await client.request<CronRunResponse>(
          `/api/plugins/cron/jobs/${encodeURIComponent(job.id)}/run`,
          { method: 'POST' },
        );
        setJobs((prev) => prev.map((item) => (item.id === job.id ? res.job : item)));
        setNowMs(Date.now());
        if (expandedHistoryIds.has(job.id)) {
          await fetchHistory(job.id);
        } else {
          setHistoryByJob((prev) => {
            const existing = prev[job.id];
            if (!existing) return prev;
            return { ...prev, [job.id]: [res.run, ...existing].slice(0, 20) };
          });
        }
      } catch (err) {
        setError(extractErrorMessage(err));
      } finally {
        setJobBusy(job.id, false);
      }
    },
    [client, expandedHistoryIds, fetchHistory, setJobBusy],
  );

  const handleDelete = useCallback(
    async (jobId: string) => {
      setJobBusy(jobId, true);
      setError(null);
      try {
        await client.request(`/api/plugins/cron/jobs/${encodeURIComponent(jobId)}`, {
          method: 'DELETE',
        });
        setJobs((prev) => prev.filter((item) => item.id !== jobId));
        setConfirmDeleteId((prev) => (prev === jobId ? null : prev));
        setExpandedHistoryIds((prev) => {
          const next = new Set(prev);
          next.delete(jobId);
          return next;
        });
      } catch (err) {
        setError(extractErrorMessage(err));
      } finally {
        setJobBusy(jobId, false);
      }
    },
    [client, setJobBusy],
  );

  const openCreateModal = useCallback(() => {
    const preferredSession = selectedSessionId || sessions[0]?.id || '';
    const preferredAgent = creatableRuntimes[0]?.id || runtimes[0]?.id || 'claude';
    const preferredCwd = sessions.find((s) => !s.device && s.cwd)?.cwd || '';
    setEditorForm({
      name: '',
      kind: 'cron',
      cron: '0 9 * * *',
      runAtLocal: toDatetimeLocalValue(Date.now() + 10 * 60_000),
      timezone: defaultTz,
      targetMode: preferredSession ? 'existing-session' : 'new-session',
      sessionId: preferredSession,
      agent: preferredAgent,
      cwd: preferredCwd,
      deviceId: '',
      permissionMode: '',
      prompt: '',
      maxRuns: '',
      misfirePolicy: 'skip',
      enabled: true,
    });
    setEditorError(null);
    setEditorOpen(true);
  }, [creatableRuntimes, defaultTz, runtimes, selectedSessionId, sessions]);

  const openEditModal = useCallback(
    (job: CronJob) => {
      setEditorForm({
        original: job,
        name: job.name,
        kind: job.kind,
        cron: job.cron ?? '0 9 * * *',
        runAtLocal: job.runAt
          ? toDatetimeLocalValue(job.runAt)
          : toDatetimeLocalValue(Date.now() + 10 * 60_000),
        timezone: job.timezone || defaultTz,
        targetMode: job.targetMode,
        sessionId: job.sessionId ?? '',
        agent: job.agent ?? creatableRuntimes[0]?.id ?? 'claude',
        cwd: job.cwd ?? '',
        deviceId: job.deviceId ?? '',
        permissionMode: job.permissionMode ?? '',
        prompt: job.prompt,
        maxRuns: job.maxRuns !== null ? String(job.maxRuns) : '',
        misfirePolicy: job.misfirePolicy,
        enabled: job.enabled,
      });
      setEditorError(null);
      setEditorOpen(true);
    },
    [creatableRuntimes, defaultTz],
  );

  const handleEditorSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!editorForm) return;
      setEditorError(null);

      const trimmedName = editorForm.name.trim();
      const trimmedPrompt = editorForm.prompt.trim();
      if (!trimmedName) {
        setEditorError(isEn ? 'Job name is required.' : '请填写任务名称。');
        return;
      }
      if (!trimmedPrompt) {
        setEditorError(isEn ? 'Prompt is required.' : '请填写触发时发送的指令内容。');
        return;
      }

      let maxRuns: number | null = null;
      if (editorForm.maxRuns.trim()) {
        const parsedMax = Number(editorForm.maxRuns.trim());
        if (!Number.isInteger(parsedMax) || parsedMax < 1) {
          setEditorError(isEn ? 'Max runs must be a positive integer.' : '最大次数必须为正整数。');
          return;
        }
        maxRuns = parsedMax;
      }

      const payload = editorPayload(editorForm, defaultTz, maxRuns);

      setEditorSaving(true);
      try {
        if (editorForm.original) {
          const patch = editorPatch(editorForm.original, payload, editorForm.runAtLocal);
          const res = await client.request<CronJobResponse>(
            `/api/plugins/cron/jobs/${encodeURIComponent(editorForm.original.id)}`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(patch),
            },
          );
          setJobs((prev) => prev.map((item) => (item.id === res.job.id ? res.job : item)));
        } else {
          const res = await client.request<CronJobResponse>('/api/plugins/cron/jobs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          setJobs((prev) => [res.job, ...prev]);
        }
        setNowMs(Date.now());
        setEditorOpen(false);
        setEditorForm(null);
      } catch (err) {
        setEditorError(extractErrorMessage(err));
      } finally {
        setEditorSaving(false);
      }
    },
    [client, defaultTz, editorForm, isEn],
  );

  const counts = useMemo(() => {
    let enabled = 0;
    let paused = 0;
    let failed = 0;
    for (const job of jobs) {
      if (job.enabled) enabled++;
      else paused++;
      if (job.lastStatus === 'failed') failed++;
    }
    return { total: jobs.length, enabled, paused, failed };
  }, [jobs]);

  const nearestJob = useMemo(() => {
    let best: { job: CronJob; ms: number } | null = null;
    for (const job of jobs) {
      if (!job.enabled || !job.nextRunAt) continue;
      const ms = Date.parse(job.nextRunAt);
      if (!Number.isFinite(ms)) continue;
      if (!best || ms < best.ms) {
        best = { job, ms };
      }
    }
    return best?.job ?? null;
  }, [jobs]);

  const nearestCountdown = useMemo(
    () => (nearestJob?.nextRunAt ? formatCountdown(nearestJob.nextRunAt, nowMs, locale) : null),
    [nearestJob, nowMs, locale],
  );

  const filteredJobs = useMemo(() => {
    if (filter === 'enabled') return jobs.filter((j) => j.enabled);
    if (filter === 'paused') return jobs.filter((j) => !j.enabled);
    return jobs;
  }, [filter, jobs]);

  return (
    <div className="pier-cron-root" data-testid="pier-cron-view" data-cron-theme={theme}>
      <div className="pier-cron-container">
        <header className="pier-cron-header">
          <div className="pier-cron-title-group">
            <h1 className="pier-cron-title">{isEn ? 'Automations' : '定时任务'}</h1>
            <p className="pier-cron-subtitle">
              {isEn
                ? 'Review scheduled tasks, toggle them in one click, or open a new Agent session to set up schedules in plain language.'
                : '一眼掌控所有定时任务状态与一键启停，复杂周期与目标直接用独立会话让 Agent 帮你配好。'}
            </p>
          </div>
          <div className="pier-cron-header-actions">
            <button
              type="button"
              className="pier-cron-btn"
              data-testid="cron-refresh-btn"
              disabled={refreshing}
              onClick={() => void loadJobs(true)}
            >
              {refreshing ? (isEn ? 'Refreshing…' : '刷新中…') : isEn ? 'Refresh' : '刷新'}
            </button>
          </div>
        </header>

        <CronAssistHeader
          locale={locale}
          theme={theme}
          counts={counts}
          nearestCountdown={nearestCountdown}
          nearestJobName={nearestJob?.name}
          onAssist={onAssist}
          onOpenManualCreate={openCreateModal}
        />

        <section
          className="pier-cron-toolbar"
          aria-label={isEn ? 'Job summary and filters' : '任务汇总与筛选'}
        >
          <div className="pier-cron-kpis">
            <span className="pier-cron-kpi" data-testid="cron-kpi-total">
              <span className="pier-cron-kpi-label">{isEn ? 'Total' : '总数'}</span>
              <strong className="pier-cron-kpi-val">{counts.total}</strong>
            </span>
            <span className="pier-cron-kpi" data-testid="cron-kpi-enabled">
              <span className="pier-cron-dot is-running" aria-hidden="true" />
              <span className="pier-cron-kpi-label">{isEn ? 'Active' : '启用'}</span>
              <strong className="pier-cron-kpi-val">{counts.enabled}</strong>
            </span>
            <span className="pier-cron-kpi" data-testid="cron-kpi-paused">
              <span className="pier-cron-kpi-label">{isEn ? 'Paused' : '暂停'}</span>
              <strong className="pier-cron-kpi-val">{counts.paused}</strong>
            </span>
            {counts.failed > 0 && (
              <span className="pier-cron-kpi is-danger" data-testid="cron-kpi-failed">
                <span className="pier-cron-dot is-danger" aria-hidden="true" />
                <span className="pier-cron-kpi-label">{isEn ? 'Failed' : '异常'}</span>
                <strong className="pier-cron-kpi-val">{counts.failed}</strong>
              </span>
            )}
          </div>

          <div
            className="pier-cron-seg"
            role="tablist"
            aria-label={isEn ? 'Status filter' : '状态筛选'}
          >
            {(
              [
                ['all', isEn ? 'All' : '全部'],
                ['enabled', isEn ? 'Active' : '启用'],
                ['paused', isEn ? 'Paused' : '已暂停'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={filter === key ? 'is-active' : undefined}
                data-testid={`cron-filter-${key}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </section>

        {error && (
          <div className="pier-cron-alert is-danger" role="alert" data-testid="cron-error-banner">
            <span>{error}</span>
            <button
              type="button"
              className="pier-cron-alert-close"
              aria-label={isEn ? 'Dismiss' : '关闭提示'}
              onClick={() => setError(null)}
            >
              ×
            </button>
          </div>
        )}

        {loading ? (
          <div className="pier-cron-empty" data-testid="cron-loading">
            {isEn ? 'Loading scheduled jobs…' : '正在加载定时任务…'}
          </div>
        ) : filteredJobs.length === 0 ? (
          <div className="pier-cron-empty" data-testid="cron-empty-state">
            <p className="pier-cron-empty-title">
              {jobs.length === 0
                ? isEn
                  ? 'No scheduled automations yet'
                  : '暂无定时任务'
                : isEn
                  ? 'No jobs match this filter'
                  : '当前筛选下没有任务'}
            </p>
            <p className="pier-cron-empty-desc">
              {jobs.length === 0
                ? isEn
                  ? 'Pick a quick scenario above or tell an Agent in plain language — or open the manual editor anytime.'
                  : '在上方点选常用场景或直接一句话告诉 Agent 即可设好，也可以随时打开手动表单精细配置。'
                : isEn
                  ? 'Try switching the status filter above to view paused or active tasks.'
                  : '切换上方状态筛选即可查看全部定时任务。'}
            </p>
            {jobs.length === 0 && (
              <button type="button" className="pier-cron-btn" onClick={openCreateModal}>
                {isEn ? 'Create manually' : '手动新建任务'}
              </button>
            )}
          </div>
        ) : (
          <div className="pier-cron-list" data-testid="cron-job-list">
            {filteredJobs.map((job) => (
              <CronJobCard
                key={job.id}
                job={job}
                locale={locale}
                nowMs={nowMs}
                busy={busyJobIds.has(job.id)}
                historyExpanded={expandedHistoryIds.has(job.id)}
                runs={historyByJob[job.id] ?? []}
                historyLoading={historyLoadingIds.has(job.id)}
                historyErr={historyErrorByJob[job.id]}
                sessionsById={sessionsById}
                confirmDeleteId={confirmDeleteId}
                setConfirmDeleteId={setConfirmDeleteId}
                handleToggleEnabled={handleToggleEnabled}
                handleRunNow={handleRunNow}
                openEditModal={openEditModal}
                handleDelete={handleDelete}
                toggleHistory={toggleHistory}
                onSelectSession={onSelectSession}
              />
            ))}
          </div>
        )}
      </div>

      {editorOpen && editorForm && (
        <CronEditor
          locale={locale}
          editorForm={editorForm}
          editorError={editorError}
          editorSaving={editorSaving}
          defaultTz={defaultTz}
          sessions={sessions}
          runtimes={runtimes}
          creatableRuntimes={creatableRuntimes}
          devices={devices}
          setEditorForm={setEditorForm}
          onClose={() => setEditorOpen(false)}
          handleEditorSubmit={handleEditorSubmit}
        />
      )}
    </div>
  );
}
