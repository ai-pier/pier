import type { CSSProperties, ReactNode } from 'react';
import { normalizeRoutingProvider } from '@ai-pier/core/routing-quota';
import type {
  HudQuotaAccount,
  HudQuotaClient,
  HudSessionEntry,
  QuotaOverviewController,
  QuotaOverviewEmptyReason,
  QuotaOverviewSnapshot,
} from '@ai-pier/sdk';
import type { PierConnectionProps, PierLocale } from './shared.ts';
import { usePierQuotaOverview } from './usePierHud.ts';

export interface PierQuotaPanelAccountContext {
  account: HudQuotaAccount;
  affectedSessions: readonly HudSessionEntry[];
  selectSession: (sessionId: string, entry: HudSessionEntry) => void;
}

export interface PierQuotaPanelProps extends PierConnectionProps<HudQuotaClient> {
  /** Pre-computed quota snapshot (bypasses internal polling when supplied). */
  snapshot?: QuotaOverviewSnapshot;
  /** Shared SDK controller (alternative to `snapshot` or `client`). */
  controller?: QuotaOverviewController;
  deviceId?: string;
  /** Optional HUD session entries used to link cooldown-affected sessions to each account. */
  sessions?: readonly HudSessionEntry[];
  localDeviceId?: string;
  onSelectSession?: (sessionId: string, entry: HudSessionEntry) => void;
  onRefresh?: () => void | Promise<unknown>;
  onError?: (error: Error) => void;
  renderAccount?: (context: PierQuotaPanelAccountContext) => ReactNode;
  renderEmpty?: (reason: QuotaOverviewEmptyReason) => ReactNode;
  compact?: boolean;
  locale?: PierLocale;
  className?: string;
  style?: CSSProperties;
}

function matchAffectedSessions(
  account: HudQuotaAccount,
  sessions: readonly HudSessionEntry[] | undefined,
  localDeviceId: string | undefined,
): HudSessionEntry[] {
  if (!sessions?.length) return [];
  const nativeProvider = normalizeRoutingProvider(undefined);
  return sessions.filter((entry) => {
    if (entry.status !== 'cooldown' && !entry.cooldown) return false;
    const deviceId = entry.session.device?.id ?? localDeviceId;
    if (deviceId && deviceId !== account.deviceId) return false;
    const provider = normalizeRoutingProvider(entry.session.provider);
    if (account.owner.kind === 'runtime') {
      return provider === nativeProvider && entry.session.agent === account.owner.agent;
    }
    return provider === account.owner.providerId;
  });
}

function barLevel(percent: number | undefined, exhausted: boolean): 'ok' | 'warn' | 'danger' {
  if (exhausted || (percent !== undefined && percent <= 10)) return 'danger';
  if (percent !== undefined && percent <= 30) return 'warn';
  return 'ok';
}

function quotaEmptyGuidance(
  reason: QuotaOverviewEmptyReason,
  locale: PierLocale,
): { title: string; detail: string } {
  const isEn = locale === 'en';
  if (reason === 'no_provider') {
    return isEn
      ? {
          title: 'Basic mode · Quota capability not enabled',
          detail:
            'No quota overview provider is active. Enable a quota extension to unlock live remaining shares and reset countdowns.',
        }
      : {
          title: '基础模式 · 未启用额度能力',
          detail:
            '当前未启用额度概览提供方，已平滑降级为空态；启用对应扩展能力后可解锁实时剩余额度与冷却倒计时。',
        };
  }
  if (reason === 'no_supported_channel') {
    return isEn
      ? {
          title: 'No quota-capable channels on this device',
          detail:
            'Quota overview is enabled, but none of the current runtimes or providers report quota windows.',
        }
      : {
          title: '当前设备暂无支持查额度的通道',
          detail: '额度概览已启用，但当前配置的运行时或通道均不提供实时额度窗口。',
        };
  }
  return isEn
    ? {
        title: 'No quota snapshots yet',
        detail:
          'Quota data will appear here automatically after the first observed turn or refresh.',
      }
    : {
        title: '暂无可用额度快照',
        detail: '完成首次会话观测或点击刷新后，将自动展示各通道剩余额度与重置倒计时。',
      };
}

/**
 * Themeable quota overview panel: renders per-account remaining bars, reset countdowns,
 * and direct jump chips for cooldown-affected sessions.
 */
export function PierQuotaPanel({
  snapshot: externalSnapshot,
  controller,
  client,
  deviceId,
  hubOrigin,
  token,
  fetch: customFetch,
  sessions,
  localDeviceId,
  onSelectSession,
  onRefresh,
  onError,
  renderAccount,
  renderEmpty,
  compact = false,
  theme,
  locale = 'zh',
  className,
  style,
}: PierQuotaPanelProps) {
  const hasExternal = externalSnapshot !== undefined;
  const hookQuota = usePierQuotaOverview({
    controller,
    client,
    deviceId,
    hubOrigin,
    token,
    fetch: customFetch,
    locale,
    onError,
    enabled: !hasExternal,
  });

  const snapshot = externalSnapshot ?? hookQuota;
  const isEn = locale === 'en';
  const effectiveEmptyReason: QuotaOverviewEmptyReason =
    snapshot.emptyReason ??
    (!snapshot.quotaHasProvider
      ? 'no_provider'
      : snapshot.supportedChannelCount === 0
        ? 'no_supported_channel'
        : 'empty');
  const guidance = quotaEmptyGuidance(effectiveEmptyReason, locale);

  const handleRefresh = () => {
    if (onRefresh) {
      void onRefresh();
      return;
    }
    if (!hasExternal) void hookQuota.refresh();
  };

  return (
    <section
      data-pier-hud=""
      data-pier-ui=""
      data-pier-theme={theme}
      data-compact={compact ? 'true' : 'false'}
      aria-label={isEn ? 'Quota overview' : '额度概览'}
      className={['pier-hud-qpanel', className ?? ''].filter(Boolean).join(' ')}
      style={style}
    >
      <div className="pier-hud-qpanel-head">
        <h3 className="pier-hud-qpanel-title">
          {isEn ? 'Quota overview' : '额度概览'}
          {snapshot.exhaustedCount > 0
            ? isEn
              ? ` · ${snapshot.exhaustedCount} in cooldown`
              : ` · ${snapshot.exhaustedCount} 个冷却中`
            : ''}
        </h3>
        <button
          type="button"
          className="pier-hud-btn"
          disabled={snapshot.phase === 'loading'}
          onClick={handleRefresh}
        >
          {isEn ? 'Refresh' : '刷新'}
        </button>
      </div>

      {snapshot.accounts.length === 0 ? (
        snapshot.phase === 'loading' ? (
          <div className="pier-hud-qpanel-empty">
            {isEn ? 'Loading quota...' : '正在加载额度...'}
          </div>
        ) : renderEmpty ? (
          renderEmpty(effectiveEmptyReason)
        ) : (
          <div className="pier-hud-capability-hint" data-empty-reason={effectiveEmptyReason}>
            <span className="pier-hud-capability-hint-title">{guidance.title}</span>
            <span>{guidance.detail}</span>
          </div>
        )
      ) : (
        <div className="pier-hud-qpanel-list">
          {snapshot.accounts.map((account) => {
            const affectedSessions = matchAffectedSessions(account, sessions, localDeviceId);
            const selectSession = (id: string, entry: HudSessionEntry) =>
              onSelectSession?.(id, entry);
            if (renderAccount) {
              return (
                <div key={account.key}>
                  {renderAccount({ account, affectedSessions, selectSession })}
                </div>
              );
            }
            return (
              <article
                key={account.key}
                className="pier-hud-qpanel-card"
                data-exhausted={account.exhausted ? 'true' : 'false'}
              >
                <div className="pier-hud-qpanel-card-head">
                  <span className="pier-hud-qpanel-label">
                    {account.label}
                    {account.planLabel ? (
                      <span className="pier-hud-qpanel-plan">{account.planLabel}</span>
                    ) : null}
                  </span>
                  {account.exhausted ? (
                    <span className="pier-hud-badge" data-status="cooldown">
                      {account.cooldownLabel
                        ? isEn
                          ? `Reset ${account.cooldownLabel}`
                          : `冷却 ${account.cooldownLabel}`
                        : isEn
                          ? 'Exhausted'
                          : '已耗尽'}
                    </span>
                  ) : account.remainingPercent !== undefined ? (
                    <span className="pier-hud-badge" data-status="unread">
                      {account.remainingPercent}%
                    </span>
                  ) : null}
                </div>

                {!compact
                  ? account.windows.map((win) => (
                      <div key={win.id} className="pier-hud-qpanel-window">
                        <div className="pier-hud-qpanel-window-meta">
                          <span>{win.label}</span>
                          <span>
                            {win.unlimited
                              ? isEn
                                ? 'Unlimited'
                                : '无限'
                              : win.amountLabel
                                ? win.amountLabel
                                : win.remainingPercent !== undefined
                                  ? `${win.remainingPercent}%`
                                  : '--'}
                            {win.resetLabel
                              ? isEn
                                ? ` · resets ${win.resetLabel}`
                                : ` · ${win.resetLabel}后重置`
                              : ''}
                          </span>
                        </div>
                        {!win.unlimited && win.remainingPercent !== undefined ? (
                          <div className="pier-hud-qpanel-bar">
                            <div
                              className="pier-hud-qpanel-bar-fill"
                              data-level={barLevel(win.remainingPercent, win.exhausted)}
                              style={{ width: `${win.remainingPercent}%` }}
                            />
                          </div>
                        ) : null}
                      </div>
                    ))
                  : null}

                {affectedSessions.length > 0 ? (
                  <div className="pier-hud-qpanel-sessions">
                    {affectedSessions.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        className="pier-hud-btn"
                        onClick={() => selectSession(entry.id, entry)}
                      >
                        <span className="pier-hud-dot" data-status="cooldown" />
                        {entry.session.customTitle?.trim() || entry.session.title || entry.id}
                      </button>
                    ))}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
