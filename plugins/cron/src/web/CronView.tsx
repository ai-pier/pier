import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierSidePaneClient, PierWebPluginHost } from '@ai-pier/core/plugin';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { CronAssistHeader } from './CronAssistHeader.tsx';
import type {
  CreateCronJobInput,
  CronHistoryResponse,
  CronJob,
  CronJobKind,
  CronJobResponse,
  CronJobsListResponse,
  CronMisfirePolicy,
  CronRun,
  CronRunResponse,
  CronRunStatus,
  CronTargetMode,
  UpdateCronJobInput,
} from '../model.ts';
import {
  describeCron,
  getDefaultTimezone,
  nextCronRun,
  parseCronExpression,
  validateTimezone,
} from '../schedule.ts';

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

interface CronPreset {
  id: string;
  expr: string;
  zh: string;
  en: string;
}

const CRON_PRESETS: readonly CronPreset[] = [
  { id: 'hourly', expr: '0 * * * *', zh: '每小时', en: 'Hourly' },
  { id: 'daily9', expr: '0 9 * * *', zh: '每天早 9 点', en: 'Daily 9:00' },
  { id: 'weekly1', expr: '0 9 * * 1', zh: '每周一 9:00', en: 'Mon 9:00' },
  { id: '15m', expr: '*/15 * * * *', zh: '每 15 分钟', en: 'Every 15m' },
];

const COMMON_TIMEZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
] as const;

interface EditorFormState {
  id?: string;
  name: string;
  kind: CronJobKind;
  cron: string;
  runAtLocal: string;
  timezone: string;
  targetMode: CronTargetMode;
  sessionId: string;
  agent: string;
  cwd: string;
  deviceId: string;
  permissionMode: string;
  prompt: string;
  maxRuns: string;
  misfirePolicy: CronMisfirePolicy;
  enabled: boolean;
}

function toDatetimeLocalValue(isoOrMs: string | number): string {
  const date = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function fromDatetimeLocalToIso(localValue: string): string {
  const trimmed = localValue.trim();
  if (!trimmed) return '';
  // If user pasted an ISO string with explicit timezone, preserve it cleanly.
  if (/(Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : trimmed;
  }
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return trimmed;
  return parsed.toISOString();
}

function formatDateTime(iso: string | null, locale: 'zh' | 'en', timezone?: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      ...(timezone ? { timeZone: timezone } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  }
}

function formatCountdown(iso: string | null, nowMs: number, locale: 'zh' | 'en'): string {
  const isEn = locale === 'en';
  if (!iso) return '—';
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '—';
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return isEn ? 'due now' : '即将触发';
  if (diffSec < 60) return isEn ? `in ${diffSec}s` : `${diffSec} 秒后`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) {
    return isEn ? `in ${mins}m ${secs}s` : `${mins} 分 ${secs} 秒后`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return isEn ? `in ${hours}h ${remMins}m` : `${hours} 小时 ${remMins} 分后`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return isEn ? `in ${days}d ${remHours}h` : `${days} 天 ${remHours} 小时后`;
}

function formatRelativePast(iso: string | null, nowMs: number, locale: 'zh' | 'en'): string {
  const isEn = locale === 'en';
  if (!iso) return isEn ? 'Never' : '从未运行';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (diffSec < 5) return isEn ? 'just now' : '刚刚';
  if (diffSec < 60) return isEn ? `${diffSec}s ago` : `${diffSec} 秒前`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return isEn ? `${mins}m ago` : `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return isEn ? `${hours}h ago` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return isEn ? `${days}d ago` : `${days} 天前`;
}

function statusLabel(status: CronRunStatus | null, locale: 'zh' | 'en'): string {
  const isEn = locale === 'en';
  if (!status) return isEn ? 'Never run' : '未运行';
  switch (status) {
    case 'succeeded':
      return isEn ? 'Succeeded' : '成功';
    case 'failed':
      return isEn ? 'Failed' : '失败';
    case 'skipped':
      return isEn ? 'Skipped' : '跳过';
    case 'running':
      return isEn ? 'Running' : '运行中';
  }
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function shortId(id: string): string {
  return id.length > 26 ? `${id.slice(0, 14)}…${id.slice(-8)}` : id;
}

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
        id: job.id,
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

  const cronPreview = useMemo(() => {
    if (!editorForm || editorForm.kind !== 'cron') return null;
    try {
      const tz = validateTimezone(editorForm.timezone);
      const parsed = parseCronExpression(editorForm.cron);
      const nextMs = nextCronRun(parsed, Date.now(), tz);
      return {
        ok: true as const,
        summary: describeCron(parsed.normalized, locale),
        nextIso: new Date(nextMs).toISOString(),
        tz,
      };
    } catch (err) {
      return {
        ok: false as const,
        message: extractErrorMessage(err),
      };
    }
  }, [editorForm, locale]);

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

      const payload: CreateCronJobInput = {
        name: trimmedName,
        enabled: editorForm.enabled,
        kind: editorForm.kind,
        ...(editorForm.kind === 'cron'
          ? { cron: editorForm.cron.trim(), runAt: null }
          : { runAt: fromDatetimeLocalToIso(editorForm.runAtLocal), cron: null }),
        timezone: editorForm.timezone.trim() || defaultTz,
        targetMode: editorForm.targetMode,
        ...(editorForm.targetMode === 'existing-session'
          ? {
              sessionId: editorForm.sessionId.trim(),
              agent: null,
              cwd: null,
              deviceId: null,
              permissionMode: null,
            }
          : {
              sessionId: null,
              agent: editorForm.agent.trim(),
              cwd: editorForm.cwd.trim(),
              deviceId: editorForm.deviceId.trim() || null,
              permissionMode: editorForm.permissionMode.trim() || null,
            }),
        prompt: trimmedPrompt,
        maxRuns,
        misfirePolicy: editorForm.misfirePolicy,
      };

      setEditorSaving(true);
      try {
        if (editorForm.id) {
          const patch: UpdateCronJobInput = payload;
          const res = await client.request<CronJobResponse>(
            `/api/plugins/cron/jobs/${encodeURIComponent(editorForm.id)}`,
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

  const activePresetId = useMemo(() => {
    if (!editorForm || editorForm.kind !== 'cron') return '';
    const trimmed = editorForm.cron.trim();
    return CRON_PRESETS.find((p) => p.expr === trimmed)?.id ?? 'custom';
  }, [editorForm]);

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
            {filteredJobs.map((job) => {
              const busy = busyJobIds.has(job.id);
              const historyExpanded = expandedHistoryIds.has(job.id);
              const runs = historyByJob[job.id] ?? [];
              const historyLoading = historyLoadingIds.has(job.id);
              const historyErr = historyErrorByJob[job.id];
              const targetSession = job.sessionId ? sessionsById.get(job.sessionId) : undefined;
              const scheduleHuman =
                job.kind === 'cron' && job.cron
                  ? describeCron(job.cron, locale)
                  : isEn
                    ? 'One-shot'
                    : '一次性';

              return (
                <article
                  key={job.id}
                  className={'pier-cron-card' + (!job.enabled ? ' is-paused' : '')}
                  data-testid={`cron-job-card-${job.id}`}
                  data-job-id={job.id}
                >
                  <div className="pier-cron-card-top">
                    <div className="pier-cron-card-heading">
                      <h2 className="pier-cron-card-name">{job.name}</h2>
                      <div className="pier-cron-badges">
                        <span
                          className={
                            'pier-cron-pill ' + (job.enabled ? 'is-running' : 'is-neutral')
                          }
                          data-testid={`cron-status-badge-${job.id}`}
                        >
                          <span
                            className={'pier-cron-dot ' + (job.enabled ? 'is-running' : 'is-muted')}
                            aria-hidden="true"
                          />
                          {job.enabled ? (isEn ? 'Active' : '启用') : isEn ? 'Paused' : '已暂停'}
                        </span>
                        <span className="pier-cron-pill is-neutral">
                          {job.kind === 'cron' ? 'Cron' : isEn ? 'One-shot' : '一次性'}
                        </span>
                        {job.maxRuns !== null && (
                          <span className="pier-cron-pill is-neutral">
                            {job.runCount}/{job.maxRuns}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="pier-cron-card-actions">
                      <label className="pier-cron-switch-wrap">
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label={
                            job.enabled
                              ? isEn
                                ? `Pause ${job.name}`
                                : `暂停 ${job.name}`
                              : isEn
                                ? `Resume ${job.name}`
                                : `启用 ${job.name}`
                          }
                          checked={job.enabled}
                          disabled={busy}
                          data-testid={`cron-toggle-${job.id}`}
                          onChange={() => void handleToggleEnabled(job)}
                        />
                        <span className="pier-cron-switch-track" aria-hidden="true">
                          <span className="pier-cron-switch-thumb" />
                        </span>
                      </label>

                      <button
                        type="button"
                        className="pier-cron-btn is-sm"
                        disabled={busy}
                        data-testid={`cron-run-${job.id}`}
                        onClick={() => void handleRunNow(job)}
                      >
                        {busy ? (isEn ? 'Running…' : '执行中…') : isEn ? 'Run now' : '立即试跑'}
                      </button>

                      <button
                        type="button"
                        className="pier-cron-btn is-sm"
                        disabled={busy}
                        data-testid={`cron-edit-${job.id}`}
                        onClick={() => openEditModal(job)}
                      >
                        {isEn ? 'Edit' : '编辑'}
                      </button>

                      {confirmDeleteId === job.id ? (
                        <span className="pier-cron-confirm-group">
                          <button
                            type="button"
                            className="pier-cron-btn is-sm is-danger"
                            disabled={busy}
                            data-testid={`cron-delete-confirm-${job.id}`}
                            onClick={() => void handleDelete(job.id)}
                          >
                            {isEn ? 'Confirm' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            className="pier-cron-btn is-sm"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {isEn ? 'Cancel' : '取消'}
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="pier-cron-btn is-sm is-danger-ghost"
                          disabled={busy}
                          data-testid={`cron-delete-${job.id}`}
                          onClick={() => setConfirmDeleteId(job.id)}
                        >
                          {isEn ? 'Delete' : '删除'}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="pier-cron-meta-grid">
                    <div className="pier-cron-meta-item">
                      <span className="pier-cron-meta-label">{isEn ? 'Schedule' : '触发规则'}</span>
                      <div className="pier-cron-meta-value">
                        <span className="pier-cron-human">{scheduleHuman}</span>
                        {job.kind === 'cron' && job.cron ? (
                          <code className="pier-cron-code">{job.cron}</code>
                        ) : (
                          <code className="pier-cron-code">
                            {formatDateTime(job.runAt, locale, job.timezone)}
                          </code>
                        )}
                        <span className="pier-cron-tz">{job.timezone}</span>
                      </div>
                    </div>

                    <div className="pier-cron-meta-item">
                      <span className="pier-cron-meta-label">{isEn ? 'Next Run' : '下次触发'}</span>
                      <div className="pier-cron-meta-value">
                        {job.enabled && job.nextRunAt ? (
                          <>
                            <span className="pier-cron-countdown">
                              {formatCountdown(job.nextRunAt, nowMs, locale)}
                            </span>
                            <span className="pier-cron-muted">
                              {formatDateTime(job.nextRunAt, locale, job.timezone)}
                            </span>
                          </>
                        ) : (
                          <span className="pier-cron-muted">—</span>
                        )}
                      </div>
                    </div>

                    <div className="pier-cron-meta-item">
                      <span className="pier-cron-meta-label">
                        {isEn ? 'Last Result' : '最近执行'}
                      </span>
                      <div className="pier-cron-meta-value">
                        <span
                          className={
                            'pier-cron-pill ' +
                            (job.lastStatus === 'succeeded'
                              ? 'is-running'
                              : job.lastStatus === 'failed'
                                ? 'is-danger'
                                : job.lastStatus === 'skipped'
                                  ? 'is-warn'
                                  : 'is-neutral')
                          }
                          data-testid={`cron-last-status-${job.id}`}
                        >
                          {statusLabel(job.lastStatus, locale)}
                        </span>
                        <span className="pier-cron-muted">
                          {formatRelativePast(job.lastRunAt, nowMs, locale)}
                        </span>
                      </div>
                    </div>

                    <div className="pier-cron-meta-item">
                      <span className="pier-cron-meta-label">{isEn ? 'Target' : '目标会话'}</span>
                      <div className="pier-cron-meta-value">
                        {job.targetMode === 'existing-session' && job.sessionId ? (
                          <button
                            type="button"
                            className="pier-cron-link-btn"
                            data-testid={`cron-jump-session-${job.id}`}
                            title={job.sessionId}
                            onClick={() => onSelectSession(job.sessionId!)}
                          >
                            {targetSession?.title || shortId(job.sessionId)}
                          </button>
                        ) : (
                          <span className="pier-cron-target-tag">
                            {isEn ? 'New' : '新建'} · {job.agent}
                            {job.cwd ? ` · ${job.cwd}` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <p className="pier-cron-prompt-preview" title={job.prompt}>
                    {job.prompt}
                  </p>

                  {job.lastError && (
                    <div className="pier-cron-last-error" data-testid={`cron-last-error-${job.id}`}>
                      {job.lastError}
                    </div>
                  )}

                  <div className="pier-cron-card-footer">
                    <button
                      type="button"
                      className="pier-cron-history-toggle"
                      aria-expanded={historyExpanded}
                      data-testid={`cron-history-toggle-${job.id}`}
                      onClick={() => toggleHistory(job.id)}
                    >
                      <span>
                        {historyExpanded
                          ? isEn
                            ? 'Hide run history'
                            : '收起运行历史'
                          : isEn
                            ? `Run history (${job.runCount})`
                            : `查看运行历史（已执行 ${job.runCount} 次）`}
                      </span>
                      <span aria-hidden="true">{historyExpanded ? '▴' : '▾'}</span>
                    </button>
                  </div>

                  {historyExpanded && (
                    <div
                      className="pier-cron-history-panel"
                      data-testid={`cron-history-panel-${job.id}`}
                    >
                      {historyLoading ? (
                        <div className="pier-cron-history-empty">
                          {isEn ? 'Loading history…' : '正在加载历史…'}
                        </div>
                      ) : historyErr ? (
                        <div className="pier-cron-last-error">{historyErr}</div>
                      ) : runs.length === 0 ? (
                        <div className="pier-cron-history-empty">
                          {isEn ? 'No execution records yet.' : '暂无运行记录。'}
                        </div>
                      ) : (
                        <ul className="pier-cron-history-list">
                          {runs.map((run) => (
                            <li
                              key={run.id}
                              className="pier-cron-history-row"
                              data-testid={`cron-run-row-${run.id}`}
                            >
                              <div className="pier-cron-history-main">
                                <span
                                  className={
                                    'pier-cron-pill ' +
                                    (run.status === 'succeeded'
                                      ? 'is-running'
                                      : run.status === 'failed'
                                        ? 'is-danger'
                                        : run.status === 'skipped'
                                          ? 'is-warn'
                                          : 'is-neutral')
                                  }
                                >
                                  {statusLabel(run.status, locale)}
                                </span>
                                <span className="pier-cron-pill is-neutral">
                                  {run.trigger === 'manual'
                                    ? isEn
                                      ? 'Manual'
                                      : '手动'
                                    : isEn
                                      ? 'Scheduled'
                                      : '定时'}
                                </span>
                                <span className="pier-cron-history-time">
                                  {formatDateTime(run.startedAt, locale, job.timezone)}
                                </span>
                                {run.durationMs !== null && (
                                  <span className="pier-cron-history-dur">{run.durationMs}ms</span>
                                )}
                                {run.sessionId && (
                                  <button
                                    type="button"
                                    className="pier-cron-link-btn"
                                    onClick={() => onSelectSession(run.sessionId!)}
                                  >
                                    {sessionsById.get(run.sessionId)?.title ||
                                      shortId(run.sessionId)}
                                  </button>
                                )}
                              </div>
                              {run.error && (
                                <div className="pier-cron-history-err">{run.error}</div>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {editorOpen && editorForm && (
        <div
          className="pier-cron-modal-backdrop"
          data-testid="cron-editor-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget && !editorSaving) {
              setEditorOpen(false);
            }
          }}
        >
          <div
            className="pier-cron-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="pier-cron-modal-title"
            data-testid="cron-editor-modal"
          >
            <div className="pier-cron-modal-head">
              <h2 id="pier-cron-modal-title" className="pier-cron-modal-title">
                {editorForm.id
                  ? isEn
                    ? 'Edit Scheduled Job'
                    : '编辑定时任务'
                  : isEn
                    ? 'New Scheduled Job'
                    : '新建定时任务'}
              </h2>
              <button
                type="button"
                className="pier-cron-icon-close"
                aria-label={isEn ? 'Close dialog' : '关闭弹窗'}
                disabled={editorSaving}
                onClick={() => setEditorOpen(false)}
              >
                ×
              </button>
            </div>

            <form className="pier-cron-form" onSubmit={(e) => void handleEditorSubmit(e)}>
              <div className="pier-cron-field">
                <label htmlFor="cron-name-input">{isEn ? 'Job Name' : '任务名称'}</label>
                <input
                  id="cron-name-input"
                  type="text"
                  required
                  maxLength={120}
                  placeholder={isEn ? 'e.g. Daily Standup Summary' : '例如：每日早报巡检'}
                  value={editorForm.name}
                  data-testid="cron-field-name"
                  onChange={(e) => setEditorForm({ ...editorForm, name: e.target.value })}
                />
              </div>

              <div className="pier-cron-field">
                <span className="pier-cron-field-label">{isEn ? 'Schedule Type' : '定时类型'}</span>
                <div className="pier-cron-seg">
                  <button
                    type="button"
                    className={editorForm.kind === 'cron' ? 'is-active' : undefined}
                    data-testid="cron-kind-cron"
                    onClick={() => setEditorForm({ ...editorForm, kind: 'cron' })}
                  >
                    {isEn ? 'Recurring Cron' : '周期 Cron'}
                  </button>
                  <button
                    type="button"
                    className={editorForm.kind === 'once' ? 'is-active' : undefined}
                    data-testid="cron-kind-once"
                    onClick={() => setEditorForm({ ...editorForm, kind: 'once' })}
                  >
                    {isEn ? 'One-shot' : '一次性定时'}
                  </button>
                </div>
              </div>

              {editorForm.kind === 'cron' ? (
                <div className="pier-cron-field">
                  <label htmlFor="cron-expr-input">
                    {isEn ? 'Cron Expression (5 fields)' : 'Cron 表达式（5 段）'}
                  </label>
                  <div className="pier-cron-presets">
                    {CRON_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className={
                          'pier-cron-preset-btn' +
                          (activePresetId === preset.id ? ' is-active' : '')
                        }
                        data-testid={`cron-preset-${preset.id}`}
                        onClick={() => setEditorForm({ ...editorForm, cron: preset.expr })}
                      >
                        {isEn ? preset.en : preset.zh}
                      </button>
                    ))}
                    <button
                      type="button"
                      className={
                        'pier-cron-preset-btn' + (activePresetId === 'custom' ? ' is-active' : '')
                      }
                      data-testid="cron-preset-custom"
                      onClick={() => {
                        const input = document.getElementById('cron-expr-input');
                        input?.focus();
                      }}
                    >
                      {isEn ? 'Custom' : '自定义'}
                    </button>
                  </div>
                  <input
                    id="cron-expr-input"
                    type="text"
                    className="pier-cron-mono-input"
                    placeholder="0 9 * * *"
                    value={editorForm.cron}
                    data-testid="cron-field-expr"
                    onChange={(e) => setEditorForm({ ...editorForm, cron: e.target.value })}
                  />
                  {cronPreview && (
                    <div
                      className={'pier-cron-preview ' + (cronPreview.ok ? 'is-ok' : 'is-err')}
                      data-testid="cron-expr-preview"
                    >
                      {cronPreview.ok
                        ? `${cronPreview.summary} · ${isEn ? 'Next' : '下次'}: ${formatDateTime(
                            cronPreview.nextIso,
                            locale,
                            cronPreview.tz,
                          )}`
                        : cronPreview.message}
                    </div>
                  )}
                </div>
              ) : (
                <div className="pier-cron-field">
                  <label htmlFor="cron-runat-input">
                    {isEn ? 'Trigger At (Local Time)' : '触发时间'}
                  </label>
                  <input
                    id="cron-runat-input"
                    type="datetime-local"
                    value={editorForm.runAtLocal}
                    data-testid="cron-field-runat"
                    onChange={(e) => setEditorForm({ ...editorForm, runAtLocal: e.target.value })}
                  />
                </div>
              )}

              <div className="pier-cron-row-2">
                <div className="pier-cron-field">
                  <label htmlFor="cron-tz-input">{isEn ? 'Timezone (IANA)' : '时区（IANA）'}</label>
                  <input
                    id="cron-tz-input"
                    type="text"
                    list="pier-cron-tz-options"
                    value={editorForm.timezone}
                    data-testid="cron-field-timezone"
                    onChange={(e) => setEditorForm({ ...editorForm, timezone: e.target.value })}
                  />
                  <datalist id="pier-cron-tz-options">
                    {[...new Set([defaultTz, ...COMMON_TIMEZONES])].map((tz) => (
                      <option key={tz} value={tz} />
                    ))}
                  </datalist>
                </div>

                <div className="pier-cron-field">
                  <label htmlFor="cron-maxruns-input">
                    {isEn ? 'Max Runs (optional)' : '最大执行次数（可选）'}
                  </label>
                  <input
                    id="cron-maxruns-input"
                    type="number"
                    min={1}
                    max={1000000}
                    placeholder={isEn ? 'Unlimited' : '不限制'}
                    value={editorForm.maxRuns}
                    data-testid="cron-field-maxruns"
                    onChange={(e) => setEditorForm({ ...editorForm, maxRuns: e.target.value })}
                  />
                </div>
              </div>

              <div className="pier-cron-field">
                <span className="pier-cron-field-label">{isEn ? 'Target' : '执行目标'}</span>
                <div className="pier-cron-seg">
                  <button
                    type="button"
                    className={
                      editorForm.targetMode === 'existing-session' ? 'is-active' : undefined
                    }
                    data-testid="cron-target-existing"
                    onClick={() => setEditorForm({ ...editorForm, targetMode: 'existing-session' })}
                  >
                    {isEn ? 'Existing Session' : '既有会话'}
                  </button>
                  <button
                    type="button"
                    className={editorForm.targetMode === 'new-session' ? 'is-active' : undefined}
                    data-testid="cron-target-new"
                    onClick={() => setEditorForm({ ...editorForm, targetMode: 'new-session' })}
                  >
                    {isEn ? 'New Session' : '新建会话'}
                  </button>
                </div>
              </div>

              {editorForm.targetMode === 'existing-session' ? (
                <div className="pier-cron-field">
                  <label htmlFor="cron-session-select">
                    {isEn ? 'Target Session' : '目标会话'}
                  </label>
                  {sessions.length > 0 && (
                    <PierSelect
                      id="cron-session-select"
                      ariaLabel={isEn ? 'Target Session' : '目标会话'}
                      title={isEn ? 'Target Session' : '选择目标会话'}
                      testId="cron-field-session-select"
                      locale={isEn ? 'en' : 'zh'}
                      value={
                        sessions.some((s) => s.id === editorForm.sessionId)
                          ? editorForm.sessionId
                          : ''
                      }
                      options={[
                        { value: '', label: isEn ? 'Select a session…' : '选择现有会话…' },
                        ...sessions.map((s) => ({
                          value: s.id,
                          label: `${s.title || shortId(s.id)} (${s.agent}${s.device ? ` · ${s.device.name}` : ''})`,
                        })),
                      ]}
                      onChange={(next) => {
                        if (next) {
                          setEditorForm({ ...editorForm, sessionId: next });
                        }
                      }}
                    />
                  )}
                  <input
                    type="text"
                    className="pier-cron-mono-input"
                    placeholder={isEn ? 'Session ID' : '会话 ID'}
                    value={editorForm.sessionId}
                    data-testid="cron-field-session-id"
                    onChange={(e) => setEditorForm({ ...editorForm, sessionId: e.target.value })}
                  />
                </div>
              ) : (
                <div className="pier-cron-new-target-box">
                  <div className="pier-cron-row-2">
                    <div className="pier-cron-field">
                      <label htmlFor="cron-agent-input">{isEn ? 'Runtime Agent' : '运行时'}</label>
                      <input
                        id="cron-agent-input"
                        type="text"
                        list="pier-cron-agent-options"
                        placeholder="claude"
                        value={editorForm.agent}
                        data-testid="cron-field-agent"
                        onChange={(e) => setEditorForm({ ...editorForm, agent: e.target.value })}
                      />
                      <datalist id="pier-cron-agent-options">
                        {(creatableRuntimes.length ? creatableRuntimes : runtimes).map((rt) => (
                          <option key={rt.id} value={rt.id}>
                            {rt.label}
                          </option>
                        ))}
                      </datalist>
                    </div>

                    <div className="pier-cron-field">
                      <label htmlFor="cron-device-select">
                        {isEn ? 'Device (optional)' : '目标设备（可选）'}
                      </label>
                      <PierSelect
                        id="cron-device-select"
                        ariaLabel={isEn ? 'Device (optional)' : '目标设备（可选）'}
                        title={isEn ? 'Target device' : '选择目标设备'}
                        testId="cron-field-device"
                        locale={isEn ? 'en' : 'zh'}
                        value={editorForm.deviceId}
                        options={[
                          { value: '', label: isEn ? 'Local hub' : '本机' },
                          ...devices.map((dev) => ({
                            value: dev.id,
                            label: `${dev.name}${dev.online ? '' : isEn ? ' (offline)' : '（离线）'}`,
                          })),
                        ]}
                        onChange={(next) => setEditorForm({ ...editorForm, deviceId: next })}
                      />
                    </div>
                  </div>

                  <div className="pier-cron-row-2">
                    <div className="pier-cron-field">
                      <label htmlFor="cron-cwd-input">
                        {isEn ? 'Working Directory (cwd)' : '工作目录（绝对路径）'}
                      </label>
                      <input
                        id="cron-cwd-input"
                        type="text"
                        className="pier-cron-mono-input"
                        placeholder="/path/to/workspace"
                        value={editorForm.cwd}
                        data-testid="cron-field-cwd"
                        onChange={(e) => setEditorForm({ ...editorForm, cwd: e.target.value })}
                      />
                    </div>

                    <div className="pier-cron-field">
                      <label htmlFor="cron-perm-input">
                        {isEn ? 'Permission Mode (optional)' : '权限模式（可选）'}
                      </label>
                      <input
                        id="cron-perm-input"
                        type="text"
                        placeholder={isEn ? 'Runtime default' : '沿用运行时默认'}
                        value={editorForm.permissionMode}
                        data-testid="cron-field-permission"
                        onChange={(e) =>
                          setEditorForm({ ...editorForm, permissionMode: e.target.value })
                        }
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="pier-cron-field">
                <label htmlFor="cron-prompt-input">{isEn ? 'Prompt' : '触发指令'}</label>
                <textarea
                  id="cron-prompt-input"
                  rows={3}
                  required
                  placeholder={
                    isEn
                      ? 'Message delivered to the session when triggered…'
                      : '到点后投递给目标会话的指令内容…'
                  }
                  value={editorForm.prompt}
                  data-testid="cron-field-prompt"
                  onChange={(e) => setEditorForm({ ...editorForm, prompt: e.target.value })}
                />
              </div>

              <div className="pier-cron-row-2">
                <div className="pier-cron-field">
                  <label htmlFor="cron-misfire-select">
                    {isEn ? 'Missed Window Policy' : '漏点补跑策略'}
                  </label>
                  <PierSelect
                    id="cron-misfire-select"
                    ariaLabel={isEn ? 'Missed Window Policy' : '漏点补跑策略'}
                    title={isEn ? 'Missed Window Policy' : '选择漏点补跑策略'}
                    testId="cron-field-misfire"
                    locale={isEn ? 'en' : 'zh'}
                    value={editorForm.misfirePolicy}
                    options={[
                      { value: 'skip', label: isEn ? 'Skip missed window' : '跳过漏点（推荐）' },
                      { value: 'run-once', label: isEn ? 'Catch up once' : '唤醒后补跑一次' },
                    ]}
                    onChange={(next) =>
                      setEditorForm({
                        ...editorForm,
                        misfirePolicy: next as CronMisfirePolicy,
                      })
                    }
                  />
                </div>

                <div className="pier-cron-field pier-cron-checkbox-field">
                  <label className="pier-cron-checkbox-label">
                    <input
                      type="checkbox"
                      checked={editorForm.enabled}
                      data-testid="cron-field-enabled"
                      onChange={(e) => setEditorForm({ ...editorForm, enabled: e.target.checked })}
                    />
                    <span>{isEn ? 'Enable immediately' : '保存后立即启用'}</span>
                  </label>
                </div>
              </div>

              {editorError && (
                <div
                  className="pier-cron-alert is-danger"
                  role="alert"
                  data-testid="cron-editor-error"
                >
                  <span>{editorError}</span>
                </div>
              )}

              <div className="pier-cron-modal-foot">
                <button
                  type="button"
                  className="pier-cron-btn"
                  disabled={editorSaving}
                  data-testid="cron-editor-cancel"
                  onClick={() => setEditorOpen(false)}
                >
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="submit"
                  className="pier-cron-btn is-primary"
                  disabled={editorSaving}
                  data-testid="cron-editor-submit"
                >
                  {editorSaving
                    ? isEn
                      ? 'Saving…'
                      : '保存中…'
                    : editorForm.id
                      ? isEn
                        ? 'Save Changes'
                        : '保存修改'
                      : isEn
                        ? 'Create Job'
                        : '创建任务'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
