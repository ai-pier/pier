import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { AutoUpdateMode, PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import {
  AUTO_UPDATE_QUERY_KEY,
  formatAutoUpdateTime,
  isFutureTimestamp,
  useAutoUpdateRecovery,
  useAutoUpdateStatus,
  useCountdownSeconds,
  type AutoUpdateStatusInfo,
  type PendingExtensionUpdateInfo,
} from './useAutoUpdateRecovery.ts';

export { AUTO_UPDATE_QUERY_KEY, useAutoUpdateStatus };
export type { AutoUpdateStatusInfo, PendingExtensionUpdateInfo };

const COUNTDOWN_PRESETS = [30, 60, 120, 300] as const;

function extensionKindLabel(
  kind: PendingExtensionUpdateInfo['kind'],
  pick: (zh: string, en: string) => string,
): string {
  if (kind === 'provider-extension') return pick('模型网关扩展', 'Provider extension');
  if (kind === 'runtime') return pick('运行时', 'Runtime');
  return pick('插件', 'Plugin');
}

export function AutoUpdateSettings({ api }: { api: PierClient }) {
  const { isEn, pick } = useLocale();
  const cache = useQueryClient();
  const query = useAutoUpdateStatus(api, true, { syncWhenScheduled: true });
  const status = query.data;
  const recovery = useAutoUpdateRecovery(api, status);
  const {
    applyPhase,
    applyError,
    confirmForceReason,
    setConfirmForceReason,
    applyNow,
    deferMutation,
  } = recovery;

  const remainingSec = useCountdownSeconds(
    status?.phase === 'scheduled' ? status.scheduledApplyAt : null,
  );

  const patchMutation = useMutation({
    mutationFn: (patch: {
      enabled?: boolean;
      mode?: AutoUpdateMode;
      countdownSec?: number;
      includeExtensions?: boolean;
    }) =>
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

  if (query.isPending) {
    return (
      <section className="settings-group auto-update-section" data-testid="auto-update-settings">
        <h2>{pick('自动更新', 'Auto-Update')}</h2>
        <p className="auto-update-notice">{pick('正在读取更新状态…', 'Loading update status…')}</p>
      </section>
    );
  }
  if (!status) return null;

  const applying =
    applyPhase === 'submitting' || applyPhase === 'waiting' || status.phase === 'updating';
  const busy = applying || checkMutation.isPending || deferMutation.isPending;
  const checkedAtLabel = formatAutoUpdateTime(status.lastCheckedAt, isEn);
  const isSnoozedNow = isFutureTimestamp(status.snoozedUntil);
  const snoozedUntilLabel = isSnoozedNow ? formatAutoUpdateTime(status.snoozedUntil, isEn) : null;
  const isScheduled = status.phase === 'scheduled' && Boolean(status.scheduledApplyAt);

  const badgeTone =
    status.phase === 'failed'
      ? 'is-error'
      : status.phase === 'deferred_busy' || isSnoozedNow
        ? 'is-warn'
        : isScheduled || status.hasUpdate
          ? 'is-available'
          : '';

  const badgeLabel = applying
    ? pick('正在更新并重启…', 'Updating & restarting…')
    : isScheduled
      ? pick(
          `倒计时 ${remainingSec ?? status.countdownSec} 秒后自动更新`,
          `Auto-updating in ${remainingSec ?? status.countdownSec}s`,
        )
      : isSnoozedNow && snoozedUntilLabel
        ? pick(`已暂缓至 ${snoozedUntilLabel}`, `Snoozed until ${snoozedUntilLabel}`)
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
      <h2>{pick('自动更新', 'Auto-Update')}</h2>

      <div className="settings-row">
        <div className="settings-row-copy">
          <strong id="setting-auto-update-enabled-title">
            {pick('自动更新', 'Automatic updates')}
          </strong>
          <p id="setting-auto-update-enabled-desc">
            {status.mode === 'countdown'
              ? pick(
                  '发现新版本后弹出预告倒计时，可随时暂缓或跳过；更新不中断运行中会话，失败自动回滚。',
                  'Shows a countdown notice when a new version arrives so you can snooze or skip; running sessions stay active and failures roll back automatically.',
                )
              : pick(
                  '空闲无任务自动升级并重启，失败自动回滚。',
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
        <div className="settings-row auto-update-strategy-row">
          <div className="settings-row-copy">
            <strong id="setting-auto-update-mode-title">{pick('更新策略', 'Update policy')}</strong>
            <p id="setting-auto-update-mode-desc">
              {status.mode === 'countdown'
                ? pick(
                    '预告倒计时到期后直接先安装再短闪重启（1–2 秒），运行中会话继续运行。',
                    'Installs first then performs a 1–2s restart after countdown; running sessions stay alive.',
                  )
                : pick(
                    `等待所有会话与交互流连续空闲 ${status.idleGraceSec} 秒后再自动更新。`,
                    `Waits for all sessions and streams to stay idle for ${status.idleGraceSec}s before updating.`,
                  )}
            </p>
          </div>
          <div
            className="auto-update-segmented"
            role="radiogroup"
            aria-labelledby="setting-auto-update-mode-title"
          >
            <button
              type="button"
              role="radio"
              aria-checked={status.mode === 'countdown'}
              className={`auto-update-seg-btn${status.mode === 'countdown' ? ' is-active' : ''}`}
              data-testid="setting-auto-update-mode-countdown"
              disabled={patchMutation.isPending || applying}
              onClick={() => patchMutation.mutate({ mode: 'countdown' })}
            >
              {pick('预告倒计时（推荐）', 'Countdown (Recommended)')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={status.mode === 'idle'}
              className={`auto-update-seg-btn${status.mode === 'idle' ? ' is-active' : ''}`}
              data-testid="setting-auto-update-mode-idle"
              disabled={patchMutation.isPending || applying}
              onClick={() => patchMutation.mutate({ mode: 'idle' })}
            >
              {pick('仅空闲时更新', 'Idle only')}
            </button>
          </div>
        </div>
      )}

      {status.eligible && status.mode === 'countdown' && (
        <div className="settings-row auto-update-strategy-row">
          <div className="settings-row-copy">
            <strong id="setting-auto-update-countdown-title">
              {pick('预告倒计时时长', 'Countdown duration')}
            </strong>
            <p id="setting-auto-update-countdown-desc">
              {pick(
                '倒计时期间顶部提示条可随时点「暂缓 1 小时」或「跳过此版本」。',
                'You can snooze for 1 hour or skip the version from the top banner during the countdown.',
              )}
            </p>
          </div>
          <div
            className="auto-update-segmented"
            role="radiogroup"
            aria-labelledby="setting-auto-update-countdown-title"
          >
            {COUNTDOWN_PRESETS.map((sec) => (
              <button
                key={sec}
                type="button"
                role="radio"
                aria-checked={status.countdownSec === sec}
                className={`auto-update-seg-btn${status.countdownSec === sec ? ' is-active' : ''}`}
                data-testid={`setting-auto-update-countdown-${sec}`}
                disabled={patchMutation.isPending || applying}
                onClick={() => patchMutation.mutate({ countdownSec: sec })}
              >
                {sec}s
              </button>
            ))}
          </div>
        </div>
      )}

      {status.eligible && (
        <div className="settings-row">
          <div className="settings-row-copy">
            <strong id="setting-auto-update-ext-title">
              {pick(
                '同步更新已装插件、运行时与模型网关扩展',
                'Also update installed plugins, runtimes & provider extensions',
              )}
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

        {isScheduled && (
          <p className="auto-update-notice" data-testid="auto-update-scheduled-note">
            {pick(
              `将在 ${remainingSec ?? status.countdownSec} 秒后自动更新（不中断运行中会话，仅短闪 1–2 秒）。`,
              `Auto-updating in ${remainingSec ?? status.countdownSec}s (running sessions stay active; 1–2s reconnect).`,
            )}
          </p>
        )}

        {isSnoozedNow && snoozedUntilLabel && (
          <p className="auto-update-notice" data-testid="auto-update-snoozed-note">
            {pick(
              `本次更新已暂缓至 ${snoozedUntilLabel}，到期后将重新提醒；也可随时点击「立即更新并重启」。`,
              `Update snoozed until ${snoozedUntilLabel}. You can still update immediately at any time.`,
            )}
          </p>
        )}

        {status.pendingExtensions.length > 0 && (
          <ul className="auto-update-ext-list" data-testid="auto-update-pending-extensions">
            {status.pendingExtensions.map((ext) => (
              <li key={`${ext.kind}:${ext.packageName}`} className="auto-update-ext-item">
                <span className="auto-update-ext-head">
                  <span className="auto-update-ext-kind" data-kind={ext.kind}>
                    {extensionKindLabel(ext.kind, pick)}
                  </span>
                  <span className="auto-update-ext-name">{ext.packageName}</span>
                </span>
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
        {deferMutation.error instanceof Error && (
          <p className="auto-update-notice is-error" role="alert">
            {deferMutation.error.message}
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
                onClick={() => void applyNow(true)}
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
              onClick={() => void applyNow(false)}
            >
              {applying
                ? pick('正在更新并重启…', 'Updating & restarting…')
                : pick('立即更新并重启', 'Update & restart now')}
            </button>
          )}

          {status.eligible && isScheduled && (
            <>
              <button
                type="button"
                className="btn"
                data-testid="auto-update-snooze-btn"
                disabled={busy}
                onClick={() => deferMutation.mutate({ minutes: 60 })}
              >
                {pick('暂缓 1 小时', 'Snooze 1h')}
              </button>
              <button
                type="button"
                className="btn"
                data-testid="auto-update-skip-btn"
                disabled={busy}
                onClick={() => deferMutation.mutate({ skipVersion: true })}
              >
                {pick('跳过此版本', 'Skip version')}
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
