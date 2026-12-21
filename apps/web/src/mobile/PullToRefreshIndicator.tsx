import type { CSSProperties } from 'react';
import { Icon } from '../Icon.tsx';
import type { PullRefreshPhase, PullToRefreshState } from './usePullToRefresh.ts';

function labelForPhase(phase: PullRefreshPhase, isEn: boolean): string {
  switch (phase) {
    case 'pulling':
      return isEn ? 'Pull to refresh' : '下拉刷新';
    case 'ready':
      return isEn ? 'Release to refresh' : '松手刷新';
    case 'refreshing':
      return isEn ? 'Refreshing…' : '刷新中…';
    case 'done':
      return isEn ? 'Updated' : '已更新';
    case 'reloading':
      return isEn ? 'New version found, reloading…' : '发现新版本，正在更新…';
    default:
      return '';
  }
}

export function PullToRefreshIndicator({
  state,
  locale,
}: {
  state: PullToRefreshState;
  locale: 'zh' | 'en';
}) {
  const { phase, pullDistance, progress, dragging } = state;
  const isEn = locale === 'en';
  const active = phase !== 'idle' || pullDistance > 0;
  const height = Math.round(pullDistance);
  const opacity = phase === 'idle' ? 0 : Math.min(1, Math.max(0.2, pullDistance / 32));
  const rotation = Math.round(progress * 180);
  const label = labelForPhase(phase, isEn);

  const style = {
    '--ptr-height': `${height}px`,
    '--ptr-opacity': String(opacity),
    '--ptr-rotate': `${rotation}deg`,
  } as CSSProperties;

  return (
    <div
      className={
        'mobile-ptr is-' + phase + (dragging ? ' is-dragging' : '') + (active ? ' is-active' : '')
      }
      style={style}
      data-testid="mobile-pull-refresh"
      data-ptr-phase={phase}
      role="status"
      aria-live="polite"
      aria-hidden={!active}
    >
      {active && (
        <div className="mobile-ptr-inner">
          <span className="mobile-ptr-icon" aria-hidden="true">
            <Icon name={phase === 'done' ? 'check' : 'refresh'} size={13} />
          </span>
          <span className="mobile-ptr-label">{label}</span>
        </div>
      )}
    </div>
  );
}
