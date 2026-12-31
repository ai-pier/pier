import { useLocale } from '../i18n.tsx';
import { Icon } from '../Icon.tsx';
import {
  getSharedRecoveryController,
  useRecoveryControllerSnapshot,
  type RecoveryController,
} from './recovery-controller.ts';

export interface MaintenanceRecoveryBannerProps {
  readonly controller?: RecoveryController;
  readonly onRetry?: () => void;
}

/**
 * Compact status banner bound to the single-page `RecoveryController`.
 * Clearly separates upgrade/restart maintenance copy from pure network outage copy
 * and surfaces diagnostic hints during prolonged outages.
 */
export function MaintenanceRecoveryBanner({
  controller = getSharedRecoveryController(),
  onRetry,
}: MaintenanceRecoveryBannerProps) {
  const { pick } = useLocale();
  const snapshot = useRecoveryControllerSnapshot(controller);

  if (snapshot.phase === 'idle' || snapshot.phase === 'recovered') {
    return null;
  }

  const isMaintenance =
    snapshot.reason === 'maintenance' ||
    snapshot.reason === 'restarting' ||
    snapshot.reason === 'upgrading' ||
    snapshot.phase === 'maintenance';

  const message = isMaintenance
    ? pick(
        '服务升级重启中，自动恢复…',
        'Service upgrading and restarting, recovering automatically…',
      )
    : pick('连接中断，正在恢复…', 'Connection lost, recovering…');

  const handleRetry = () => {
    controller.wakeNow();
    onRetry?.();
  };

  return (
    <div
      className={
        'pier-maintenance-banner' +
        (snapshot.prolongedOutage ? ' pier-maintenance-banner--prolonged' : '')
      }
      role="status"
      aria-live="polite"
      data-testid="pier-maintenance-recovery-banner"
      data-phase={snapshot.phase}
      data-reason={snapshot.reason}
    >
      <div className="pier-maintenance-banner__row">
        <span className="pier-maintenance-banner__icon" aria-hidden="true">
          <Icon name={isMaintenance ? 'refresh' : 'network'} size={14} />
        </span>
        <span className="pier-maintenance-banner__text">{message}</span>
        <button
          type="button"
          className="pier-maintenance-banner__btn"
          data-testid="pier-maintenance-banner-retry"
          disabled={snapshot.inFlight}
          onClick={handleRetry}
        >
          {pick('立即重试', 'Retry now')}
        </button>
      </div>
      {snapshot.prolongedOutage && (
        <p className="pier-maintenance-banner__diag" data-testid="pier-maintenance-banner-diag">
          {pick(
            '恢复时间较长，可在宿主机执行 pier status 或 pier doctor 查看服务状态。',
            'Recovery is taking longer than expected. Run pier status or pier doctor on the host.',
          )}
        </p>
      )}
    </div>
  );
}
