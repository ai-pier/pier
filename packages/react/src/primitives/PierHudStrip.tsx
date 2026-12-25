import type { CSSProperties, ReactNode } from 'react';
import type {
  HudQuotaSummary,
  HudSessionEntry,
  HudSessionStatus,
  HudStatusCounts,
} from '@ai-pier/sdk';
import type { PierLocale, PierTheme } from './shared.ts';

export interface PierHudStripStatusContext {
  status: HudSessionStatus;
  count: number;
  active: boolean;
  toggle: () => void;
}

export interface PierHudStripProps {
  /** Aggregate HUD status counts displayed in the center status bar. */
  counts: HudStatusCounts;
  /** Optional sorted HUD entries enabling quick-jump to the highest-priority session. */
  entries?: readonly HudSessionEntry[];
  /** Optional quota summary displayed as a compact status pill. */
  quota?: Pick<HudQuotaSummary, 'exhaustedCount' | 'minRemainingPercent'>;
  /** Left slot for host title, breadcrumb, or navigation controls. */
  leftSlot?: ReactNode;
  /** Optional extra content rendered after the status pills in the center band. */
  centerSlot?: ReactNode;
  /** Right slot for host actions, settings, or theme switchers. */
  rightSlot?: ReactNode;
  /** Active status filter highlight. */
  activeFilter?: HudSessionStatus | 'all';
  onFilterChange?: (next: HudSessionStatus | 'all') => void;
  /** Called when clicking the quick-jump pill to open the top waiting/unread session. */
  onSelectNextAttention?: (sessionId: string, entry: HudSessionEntry) => void;
  /** Custom renderer for each status pill. */
  renderStatus?: (context: PierHudStripStatusContext) => ReactNode;
  theme?: PierTheme;
  locale?: PierLocale;
  className?: string;
  style?: CSSProperties;
}

const stripStatuses: readonly HudSessionStatus[] = ['waiting', 'unread', 'working', 'cooldown'];

function statusName(status: HudSessionStatus, locale: PierLocale): string {
  const isEn = locale === 'en';
  switch (status) {
    case 'waiting':
      return isEn ? 'Waiting' : '待拍板';
    case 'unread':
      return isEn ? 'Unread' : '好了未读';
    case 'working':
      return isEn ? 'Working' : '干活中';
    case 'cooldown':
      return isEn ? 'Cooldown' : '冷却';
    case 'idle':
      return isEn ? 'Idle' : '待命';
  }
}

/**
 * Themeable top-bar HUD status skeleton with `leftSlot`, `centerSlot`, and `rightSlot`.
 */
export function PierHudStrip({
  counts,
  entries,
  quota,
  leftSlot,
  centerSlot,
  rightSlot,
  activeFilter = 'all',
  onFilterChange,
  onSelectNextAttention,
  renderStatus,
  theme,
  locale = 'zh',
  className,
  style,
}: PierHudStripProps) {
  const isEn = locale === 'en';
  const nextAttention = entries?.find(
    (entry) => entry.status === 'waiting' || entry.status === 'unread',
  );

  return (
    <header
      data-pier-hud=""
      data-pier-ui=""
      data-pier-theme={theme}
      className={['pier-hud-strip', className ?? ''].filter(Boolean).join(' ')}
      style={style}
    >
      {leftSlot ? <div className="pier-hud-strip-slot">{leftSlot}</div> : null}

      <div className="pier-hud-strip-center">
        {stripStatuses.map((status) => {
          const count = counts[status];
          const active = activeFilter === status;
          const toggle = () => onFilterChange?.(active ? 'all' : status);
          if (renderStatus) {
            return <span key={status}>{renderStatus({ status, count, active, toggle })}</span>;
          }
          return (
            <button
              key={status}
              type="button"
              data-status={status}
              aria-pressed={active}
              className={['pier-hud-strip-pill', active ? 'is-active' : '']
                .filter(Boolean)
                .join(' ')}
              onClick={toggle}
            >
              <span className="pier-hud-dot" data-status={status} />
              <span>{statusName(status, locale)}</span>
              <span className="pier-hud-strip-count">{count}</span>
            </button>
          );
        })}

        {quota && (quota.exhaustedCount > 0 || quota.minRemainingPercent !== undefined) ? (
          <span
            className="pier-hud-badge"
            data-status={quota.exhaustedCount > 0 ? 'cooldown' : 'unread'}
          >
            {quota.exhaustedCount > 0
              ? isEn
                ? `Quota ${quota.exhaustedCount} limited`
                : `额度受限 ${quota.exhaustedCount}`
              : isEn
                ? `Quota ${quota.minRemainingPercent}%`
                : `最低余量 ${quota.minRemainingPercent}%`}
          </span>
        ) : null}

        {nextAttention && onSelectNextAttention ? (
          <button
            type="button"
            className="pier-hud-btn"
            onClick={() => onSelectNextAttention(nextAttention.id, nextAttention)}
          >
            {isEn ? 'Next attention' : '处理下一条'}
          </button>
        ) : null}

        {centerSlot}
      </div>

      {rightSlot ? <div className="pier-hud-strip-slot">{rightSlot}</div> : null}
    </header>
  );
}
