import { useEffect } from 'react';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import {
  useAutoUpdateRecovery,
  useAutoUpdateStatus,
  useCountdownSeconds,
  type AutoUpdateStatusInfo,
} from './useAutoUpdateRecovery.ts';

function describeTarget(status: AutoUpdateStatusInfo, pick: (zh: string, en: string) => string) {
  if (status.lastKnownLatest) {
    if (status.pendingExtensions.length > 0) {
      return pick(
        `v${status.lastKnownLatest}（含 ${status.pendingExtensions.length} 项扩展更新）`,
        `v${status.lastKnownLatest} (+${status.pendingExtensions.length} extension updates)`,
      );
    }
    return `v${status.lastKnownLatest}`;
  }
  return pick(
    `${status.pendingExtensions.length} 项扩展更新`,
    `${status.pendingExtensions.length} extension update(s)`,
  );
}

export function AutoUpdateCountdownBanner({ api }: { api: PierClient }) {
  const { pick } = useLocale();
  const query = useAutoUpdateStatus(api, true, { syncWhenScheduled: true });
  const status = query.data;
  const recovery = useAutoUpdateRecovery(api, status);
  const { applyPhase, applyError, recoveredVersion, applyNow, deferMutation, resetFeedback } =
    recovery;

  const isScheduled =
    Boolean(status?.eligible) && status?.phase === 'scheduled' && Boolean(status.scheduledApplyAt);
  const remainingSec = useCountdownSeconds(isScheduled ? (status?.scheduledApplyAt ?? null) : null);

  useEffect(() => {
    if (applyPhase !== 'recovered') return;
    const id = window.setTimeout(() => {
      resetFeedback();
    }, 6000);
    return () => window.clearTimeout(id);
  }, [applyPhase, resetFeedback]);

  const applying = applyPhase === 'submitting' || applyPhase === 'waiting';
  const deferError = deferMutation.error instanceof Error ? deferMutation.error.message : '';
  const hasFeedback =
    applying || applyPhase === 'recovered' || Boolean(applyError) || Boolean(deferError);

  if (!status || deferMutation.isPending || (!isScheduled && !hasFeedback)) {
    return null;
  }

  const busy = applying || deferMutation.isPending;

  if (applying) {
    return (
      <div
        className="auto-update-banner is-updating"
        role="status"
        data-testid="auto-update-countdown-banner"
        data-state="updating"
      >
        <Icon name="refresh" size={14} />
        <span className="auto-update-banner-text">
          {pick(
            '正在安装新版本并安全重启（运行中会话不会中断，页面仅短闪 1–2 秒）…',
            'Installing update and restarting safely (running sessions stay active; 1–2s reconnect)…',
          )}
        </span>
      </div>
    );
  }

  if (applyPhase === 'recovered') {
    const ver = recoveredVersion ?? status.currentVersion;
    return (
      <div
        className="auto-update-banner is-recovered"
        role="status"
        data-testid="auto-update-countdown-banner"
        data-state="recovered"
      >
        <Icon name="check" size={14} />
        <span className="auto-update-banner-text">
          {pick(
            `已自动升级至 v${ver}，服务已恢复在线。`,
            `Updated to v${ver}; service is back online.`,
          )}
        </span>
        <button
          type="button"
          className="auto-update-banner-btn"
          onClick={resetFeedback}
          data-testid="auto-update-banner-dismiss"
        >
          {pick('关闭', 'Dismiss')}
        </button>
      </div>
    );
  }

  if (applyError || deferError) {
    return (
      <div
        className="auto-update-banner is-error"
        role="alert"
        data-testid="auto-update-countdown-banner"
        data-state="error"
      >
        <Icon name="info" size={14} />
        <span className="auto-update-banner-text">{applyError || deferError}</span>
        <button
          type="button"
          className="auto-update-banner-btn"
          onClick={resetFeedback}
          data-testid="auto-update-banner-dismiss"
        >
          {pick('关闭', 'Dismiss')}
        </button>
      </div>
    );
  }

  const targetLabel = describeTarget(status, pick);
  const secondsDisplay = remainingSec ?? status.countdownSec;

  return (
    <div
      className="auto-update-banner is-scheduled"
      role="status"
      aria-live="polite"
      data-testid="auto-update-countdown-banner"
      data-state="scheduled"
    >
      <Icon name="info" size={14} />
      <span className="auto-update-banner-text">
        {pick(
          `发现新版本 ${targetLabel}，将在 ${secondsDisplay} 秒后自动更新（不中断运行中会话，仅短闪 1–2 秒）`,
          `Update ${targetLabel} ready · auto-updating in ${secondsDisplay}s (running sessions stay active; 1–2s reconnect)`,
        )}
      </span>
      <div className="auto-update-banner-actions">
        <button
          type="button"
          className="auto-update-banner-btn is-primary"
          data-testid="auto-update-banner-apply"
          disabled={busy}
          onClick={() => void applyNow(false)}
        >
          {pick('立即更新', 'Update now')}
        </button>
        <button
          type="button"
          className="auto-update-banner-btn"
          data-testid="auto-update-banner-snooze"
          disabled={busy}
          onClick={() => deferMutation.mutate({ minutes: 60 })}
        >
          {pick('暂缓 1 小时', 'Snooze 1h')}
        </button>
        <button
          type="button"
          className="auto-update-banner-btn"
          data-testid="auto-update-banner-skip"
          disabled={busy}
          onClick={() => deferMutation.mutate({ skipVersion: true })}
        >
          {pick('跳过此版本', 'Skip version')}
        </button>
      </div>
    </div>
  );
}
