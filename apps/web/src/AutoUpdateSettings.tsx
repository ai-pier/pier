import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { isTransientOutage } from './restart-banner-utils.ts';
import './workspace/auto-update.css';

export interface PendingExtensionUpdateInfo {
  kind: 'plugin' | 'runtime';
  id: string;
  packageName: string;
  currentVersion: string | null;
  latestVersion: string;
  registry?: string;
}

export interface AutoUpdateStatusInfo {
  enabled: boolean;
  checkIntervalMin: number;
  idleGraceSec: number;
  includeExtensions: boolean;
  lastCheckedAt: string | null;
  lastKnownLatest: string | null;
  pendingExtensions: PendingExtensionUpdateInfo[];
  phase: 'idle' | 'checking' | 'update_available' | 'deferred_busy' | 'updating' | 'failed';
  lastAttemptAt: string | null;
  lastUpgradedAt: string | null;
  lastUpgradedVersion: string | null;
  lastError: string | null;
  pausedUntil: string | null;
  skippedVersions: string[];
  currentVersion: string;
  eligible: boolean;
  ineligibleReason: string | null;
  ineligibleMessage: string | null;
  canSelfRestart: boolean;
  hasUpdate: boolean;
  expectedReturnSec: number;
}

export const AUTO_UPDATE_QUERY_KEY = ['system', 'auto-update'] as const;

const FIRST_POLL_DELAY_MS = 1500;
const MAX_POLL_DELAY_MS = 6000;
const WAIT_DEADLINE_MS = 180_000;

export function useAutoUpdateStatus(
  api: Pick<PierClient, 'requestJson'> | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: AUTO_UPDATE_QUERY_KEY,
    enabled: Boolean(api && enabled),
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      api!.requestJson<AutoUpdateStatusInfo>('/api/system/auto-update', { signal }),
  });
}

function formatCheckedTime(iso: string | null, isEn: boolean): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString(isEn ? 'en-US' : 'zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function AutoUpdateSettings({ api }: { api: PierClient }) {
  const { isEn, pick } = useLocale();
  const cache = useQueryClient();
  const query = useAutoUpdateStatus(api, true);
  const [applyPhase, setApplyPhase] = useState<
    'idle' | 'submitting' | 'waiting' | 'recovered' | 'error'
  >('idle');
  const [applyError, setApplyError] = useState('');
  const [confirmForceReason, setConfirmForceReason] = useState<string | null>(null);
  const runIdRef = useRef(0);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      runIdRef.current += 1;
      timers.forEach((id) => clearTimeout(id));
    };
  }, []);

  const patchMutation = useMutation({
    mutationFn: (patch: { enabled?: boolean; includeExtensions?: boolean }) =>
      api.requestJson<AutoUpdateStatusInfo>('/api/system/auto-update', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      }),
    onSuccess: (next) => {
      cache.setQueryData(AUTO_UPDATE_QUERY_KEY, next);
    },
  });

  const checkMutation = useMutation({
    mutationFn: () =>
      api.requestJson<AutoUpdateStatusInfo>('/api/system/auto-update/check', {
        method: 'POST',
      }),
    onSuccess: (next) => {
      cache.setQueryData(AUTO_UPDATE_QUERY_KEY, next);
    },
  });

  function schedule(delay: number): Promise<void> {
    return new Promise((resolve) => {
      const id = setTimeout(resolve, delay);
      timersRef.current.push(id);
    });
  }

  async function waitForRecovery(
    runId: number,
    before: {
      version: string;
      targetVersion: string | null;
      skipped: ReadonlySet<string>;
      lastUpgradedAt: string | null;
    },
  ) {
    const startedAt = Date.now();
    let delay = FIRST_POLL_DELAY_MS;
    let observedOutage = false;
    while (runId === runIdRef.current) {
      if (Date.now() - startedAt > WAIT_DEADLINE_MS) {
        setApplyPhase('error');
        setApplyError(
          pick(
            '等待服务恢复超时，请刷新页面或运行 pier status 查看更新结果。',
            'Timed out waiting for the service to come back. Refresh or run `pier status`.',
          ),
        );
        return;
      }
      await schedule(delay);
      if (runId !== runIdRef.current) return;
      try {
        const snapshot = await api.requestJson<AutoUpdateStatusInfo>('/api/system/auto-update');
        if (runId !== runIdRef.current) return;
        const addedSkip = snapshot.skippedVersions.some((v) => !before.skipped.has(v));
        if (snapshot.phase === 'failed' || addedSkip) {
          cache.setQueryData(AUTO_UPDATE_QUERY_KEY, snapshot);
          setApplyPhase('error');
          setApplyError(
            snapshot.lastError ||
              pick(
                '更新失败并已自动回滚至原版本，已加入跳过列表以避免循环重启。',
                'Update failed and rolled back automatically; the failing version was skipped.',
              ),
          );
          return;
        }
        // P2-1: Wait for persisted post-verify `completed` reconciliation rather than
        // declaring success on transient version change during the 2s verification window.
        const upgradeCompleted =
          snapshot.phase === 'idle' &&
          !snapshot.lastError &&
          snapshot.lastUpgradedAt !== null &&
          snapshot.lastUpgradedAt !== before.lastUpgradedAt &&
          (!before.targetVersion || snapshot.lastUpgradedVersion === before.targetVersion);
        if (upgradeCompleted) {
          cache.setQueryData(AUTO_UPDATE_QUERY_KEY, snapshot);
          setApplyPhase('recovered');
          return;
        }
        if (observedOutage && snapshot.phase !== 'updating') {
          cache.setQueryData(AUTO_UPDATE_QUERY_KEY, snapshot);
          setApplyPhase('error');
          setApplyError(
            snapshot.lastError ||
              pick(
                '服务已恢复，但未确认升级完成，请检查更新日志或稍后重试。',
                'Service recovered without confirmed completion. Check logs or retry later.',
              ),
          );
          return;
        }
        delay = Math.min(delay * 2, MAX_POLL_DELAY_MS);
      } catch (error) {
        if (runId !== runIdRef.current) return;
        if (isTransientOutage(error)) {
          observedOutage = true;
          delay = Math.min(delay * 2, MAX_POLL_DELAY_MS);
          continue;
        }
        setApplyPhase('error');
        setApplyError(
          pick(
            '更新重启状态未知，请刷新页面确认。',
            'Update restart status unknown; please refresh.',
          ),
        );
        return;
      }
    }
  }

  async function handleApplyNow(force = false) {
    const currentStatus = query.data;
    const before = {
      version: currentStatus?.currentVersion ?? '',
      targetVersion: currentStatus?.lastKnownLatest ?? null,
      skipped: new Set(currentStatus?.skippedVersions ?? []),
      lastUpgradedAt: currentStatus?.lastUpgradedAt ?? null,
    };
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    setApplyError('');
    setConfirmForceReason(null);
    setApplyPhase('submitting');
    try {
      const res = await api.requestJson<{ updating?: boolean; status?: AutoUpdateStatusInfo }>(
        '/api/system/auto-update/apply',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force }),
        },
      );
      if (runId !== runIdRef.current) return;
      if (res.updating === false) {
        if (res.status) cache.setQueryData(AUTO_UPDATE_QUERY_KEY, res.status);
        setApplyPhase('idle');
        return;
      }
    } catch (error) {
      if (
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'restart_in_progress'
      ) {
        // Another restart/upgrade is already in progress; join recovery polling.
      } else if (
        !force &&
        error instanceof PierClientError &&
        error.status === 409 &&
        (error.code === 'daemon_busy' || error.code === 'auto_update_backed_off')
      ) {
        setApplyPhase('idle');
        setConfirmForceReason(
          error.message ||
            pick(
              '当前存在活跃任务或处于退避保护期，确认要强制更新并重启吗？',
              'Active tasks or failure backoff detected. Force update and restart anyway?',
            ),
        );
        return;
      } else {
        setApplyPhase('error');
        setApplyError(
          error instanceof PierClientError && error.message
            ? error.message
            : pick('触发更新失败，请稍后重试。', 'Failed to start update. Please retry.'),
        );
        return;
      }
    }
    if (runId !== runIdRef.current) return;
    setApplyPhase('waiting');
    await waitForRecovery(runId, before);
  }

  const status = query.data;
  if (query.isPending) {
    return (
      <section className="settings-group auto-update-section" data-testid="auto-update-settings">
        <h2>{pick('闲时自动更新', 'Idle Auto-Update')}</h2>
        <p className="auto-update-notice">{pick('正在读取更新状态…', 'Loading update status…')}</p>
      </section>
    );
  }
  if (!status) return null;

  const applying =
    applyPhase === 'submitting' || applyPhase === 'waiting' || status.phase === 'updating';
  const busy = applying || checkMutation.isPending;
  const checkedAtLabel = formatCheckedTime(status.lastCheckedAt, isEn);

  const badgeTone =
    status.phase === 'failed'
      ? 'is-error'
      : status.phase === 'deferred_busy'
        ? 'is-warn'
        : status.hasUpdate
          ? 'is-available'
          : '';

  const badgeLabel = applying
    ? pick('正在更新并重启…', 'Updating & restarting…')
    : status.phase === 'deferred_busy'
      ? pick('有任务运行中，空闲后自动更新', 'Busy · deferred until idle')
      : status.hasUpdate
        ? status.lastKnownLatest
          ? pick(`有新版本 v${status.lastKnownLatest}`, `Update v${status.lastKnownLatest}`)
          : pick(
              `${status.pendingExtensions.length} 个扩展可更新`,
              `${status.pendingExtensions.length} extension update(s)`,
            )
        : status.phase === 'failed'
          ? pick('上次更新失败，已退避保护', 'Last update failed · backed off')
          : pick('已是最新', 'Up to date');

  return (
    <section className="settings-group auto-update-section" data-testid="auto-update-settings">
      <h2>{pick('闲时自动更新', 'Idle Auto-Update')}</h2>

      <div className="settings-row">
        <div className="settings-row-copy">
          <strong id="setting-auto-update-enabled-title">
            {pick('闲时自动更新', 'Idle auto-update')}
          </strong>
          <p id="setting-auto-update-enabled-desc">
            {pick(
              '空闲无任务自动升级并重启，失败自动回滚',
              'Automatically upgrades and restarts when idle with no active tasks, rolling back on failure.',
            )}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          className="settings-switch"
          aria-checked={status.enabled}
          aria-labelledby="setting-auto-update-enabled-title"
          aria-describedby="setting-auto-update-enabled-desc"
          data-testid="setting-auto-update-enabled"
          disabled={!status.eligible || patchMutation.isPending || applying}
          onClick={() => patchMutation.mutate({ enabled: !status.enabled })}
        >
          <span className="settings-switch-thumb" aria-hidden="true" />
        </button>
      </div>

      {status.eligible && (
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong id="setting-auto-update-ext-title">
              {pick('同步更新已装插件与运行时', 'Also update installed plugins & runtimes')}
            </strong>
            <p id="setting-auto-update-ext-desc">
              {pick(
                '沿用各自已记录的 registry 与选项，按同主版本安全策略随 CLI 一并升级。',
                'Preserves each extension registry and options, applying same-major stable updates with the CLI.',
              )}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            className="settings-switch"
            aria-checked={status.includeExtensions}
            aria-labelledby="setting-auto-update-ext-title"
            aria-describedby="setting-auto-update-ext-desc"
            data-testid="setting-auto-update-extensions"
            disabled={patchMutation.isPending || applying}
            onClick={() => patchMutation.mutate({ includeExtensions: !status.includeExtensions })}
          >
            <span className="settings-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="auto-update-card">
        <div className="auto-update-meta">
          <span className="auto-update-version" data-testid="auto-update-current-version">
            {pick('当前版本', 'Current')}: v{status.currentVersion}
          </span>
          <span className={`auto-update-pill ${badgeTone}`} data-testid="auto-update-status-badge">
            {badgeLabel}
          </span>
          {checkedAtLabel && (
            <span>
              {pick('上次检查', 'Checked')}: {checkedAtLabel}
            </span>
          )}
        </div>

        {!status.eligible && status.ineligibleMessage && (
          <p className="auto-update-notice" data-testid="auto-update-ineligible">
            {status.ineligibleMessage}
          </p>
        )}

        {status.pendingExtensions.length > 0 && (
          <ul className="auto-update-ext-list" data-testid="auto-update-pending-extensions">
            {status.pendingExtensions.map((ext) => (
              <li key={`${ext.kind}:${ext.packageName}`} className="auto-update-ext-item">
                <span className="auto-update-ext-name">{ext.packageName}</span>
                <span className="auto-update-ext-ver">
                  {ext.currentVersion ? `v${ext.currentVersion}` : '—'} → v{ext.latestVersion}
                </span>
              </li>
            ))}
          </ul>
        )}

        {status.lastError && !applyError && (
          <p className="auto-update-notice is-error" role="status">
            {status.lastError}
          </p>
        )}
        {applyError && (
          <p className="auto-update-notice is-error" role="alert">
            {applyError}
          </p>
        )}
        {applyPhase === 'recovered' && (
          <p className="auto-update-notice" role="status">
            {pick(
              '更新重启已完成，服务已恢复在线。',
              'Update complete and service is back online.',
            )}
          </p>
        )}
        {patchMutation.error instanceof Error && (
          <p className="auto-update-notice is-error" role="alert">
            {patchMutation.error.message}
          </p>
        )}

        {confirmForceReason && (
          <div className="auto-update-confirm" role="alert" data-testid="auto-update-force-confirm">
            <p className="auto-update-notice is-error">{confirmForceReason}</p>
            <div className="auto-update-actions">
              <button
                type="button"
                className="btn btn-primary"
                data-testid="auto-update-force-apply-btn"
                disabled={busy}
                onClick={() => void handleApplyNow(true)}
              >
                {pick('仍要强制更新并重启', 'Force update & restart anyway')}
              </button>
              <button type="button" className="btn" onClick={() => setConfirmForceReason(null)}>
                {pick('取消', 'Cancel')}
              </button>
            </div>
          </div>
        )}

        <div className="auto-update-actions">
          <button
            type="button"
            className="btn"
            data-testid="auto-update-check-btn"
            disabled={busy}
            onClick={() => checkMutation.mutate()}
          >
            <Icon name="refresh" size={14} />
            {checkMutation.isPending
              ? pick('正在检查…', 'Checking…')
              : pick('立即检查', 'Check now')}
          </button>

          {status.eligible && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="auto-update-apply-btn"
              disabled={busy || !status.hasUpdate}
              onClick={() => void handleApplyNow(false)}
            >
              {applying
                ? pick('正在更新并重启…', 'Updating & restarting…')
                : pick('立即更新并重启', 'Update & restart now')}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
