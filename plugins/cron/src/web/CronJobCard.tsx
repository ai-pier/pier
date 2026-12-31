import type { Session } from '@ai-pier/core';
import type { CronJob, CronRun } from '../model.ts';
import { describeCron } from '../schedule.ts';
import {
  formatCountdown,
  formatDateTime,
  formatRelativePast,
  shortId,
  statusLabel,
} from './format.ts';

interface CronJobCardProps {
  job: CronJob;
  locale: 'zh' | 'en';
  nowMs: number;
  busy: boolean;
  historyExpanded: boolean;
  historyLoading: boolean;
  historyErr?: string;
  runs: CronRun[];
  sessionsById: ReadonlyMap<string, Session>;
  confirmDeleteId: string | null;
  setConfirmDeleteId(id: string | null): void;
  handleToggleEnabled(job: CronJob): void;
  handleRunNow(job: CronJob): void;
  openEditModal(job: CronJob): void;
  handleDelete(id: string): void;
  toggleHistory(id: string): void;
  onSelectSession(id: string): void;
}

export function CronJobCard({
  job,
  locale,
  nowMs,
  busy,
  historyExpanded,
  historyLoading,
  historyErr,
  runs,
  sessionsById,
  confirmDeleteId,
  setConfirmDeleteId,
  handleToggleEnabled,
  handleRunNow,
  openEditModal,
  handleDelete,
  toggleHistory,
  onSelectSession,
}: CronJobCardProps) {
  const isEn = locale === 'en';
  const targetSession = job.sessionId ? sessionsById.get(job.sessionId) : undefined;
  const scheduleHuman =
    job.kind === 'cron' && job.cron ? describeCron(job.cron, locale) : isEn ? 'One-shot' : '一次性';

  return (
    <article
      className={'pier-cron-card' + (!job.enabled ? ' is-paused' : '')}
      data-testid={`cron-job-card-${job.id}`}
      data-job-id={job.id}
    >
      <div className="pier-cron-card-top">
        <div className="pier-cron-card-heading">
          <h2 className="pier-cron-card-name">{job.name}</h2>
          <div className="pier-cron-badges">
            <span
              className={'pier-cron-pill ' + (job.enabled ? 'is-running' : 'is-neutral')}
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
          <span className="pier-cron-meta-label">{isEn ? 'Last Result' : '最近执行'}</span>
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
        <div className="pier-cron-history-panel" data-testid={`cron-history-panel-${job.id}`}>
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
                        {sessionsById.get(run.sessionId)?.title || shortId(run.sessionId)}
                      </button>
                    )}
                  </div>
                  {run.error && <div className="pier-cron-history-err">{run.error}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </article>
  );
}
