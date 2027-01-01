import { useState } from 'react';
import { computeEffectiveRoleScope } from '../recipe-links.ts';
import { useStandbySnapshot, type StandbyWebStore } from './store.ts';

function scopeLabel(
  scope: 'lead_only' | 'worker_only' | 'both' | undefined,
  isEn: boolean,
): string {
  if (scope === 'both') return isEn ? 'Lead + Worker' : '主控+干活';
  if (scope === 'worker_only') return isEn ? 'Worker only' : '仅干活';
  return isEn ? 'Lead only' : '仅主控';
}

export function QuickConfigBanner({ store, isEn }: { store: StandbyWebStore; isEn: boolean }) {
  const snap = useStandbySnapshot(store);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  const t = (zh: string, en: string) => (isEn ? en : zh);

  const activeLeads = snap.activeDuties.filter(
    (d) => d.status === 'on_duty' || d.status === 'origin_recovered',
  );
  const workerDuty = snap.activeWorkerStandby ?? null;

  if (activeLeads.length === 0 && !workerDuty) {
    return null;
  }

  const recoveredLeads = activeLeads.filter(
    (d) => d.status === 'origin_recovered' && !d.dismissedReturnAt,
  );
  const recoveredWorker = Boolean(
    workerDuty && workerDuty.status === 'origin_recovered' && !workerDuty.dismissedReturnAt,
  );
  const hasRecovered = recoveredLeads.length > 0 || recoveredWorker;

  const effectiveScope =
    snap.effectiveRoleScope ?? computeEffectiveRoleScope(activeLeads, workerDuty);
  const standbyName =
    workerDuty?.standbyRecipeName ||
    snap.policy?.linkedRecipe?.standbyRecipeName ||
    activeLeads[0]?.standbyLabel ||
    workerDuty?.standbyRecipeId ||
    snap.policy?.linkedRecipe?.standbyRecipeId ||
    t('替补方案', 'Standby recipe');

  async function handleReturnPrimary() {
    if (busy) return;
    setBusy(true);
    setErrorText('');
    try {
      await store.returnRecipe();
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : t('切回主力方案失败', 'Failed to return to primary'),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDismiss() {
    if (busy) return;
    setBusy(true);
    setErrorText('');
    try {
      await store.dismissReturn({ dismissAll: true });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t('操作失败', 'Action failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`pstb-qc-banner ${hasRecovered ? 'is-recovered' : 'is-duty'}`}
      role="status"
      data-testid="standby-quick-config-banner"
      data-state={hasRecovered ? 'recovered' : 'on_duty'}
    >
      <div className="pstb-qc-banner-copy">
        <span className="pstb-qc-dot" aria-hidden="true" />
        <span className="pstb-qc-text">
          {hasRecovered
            ? isEn
              ? `Standby recipe “${standbyName}” is on duty · Primary recovered`
              : `当前由替补方案「${standbyName}」值班 · 原主力已恢复`
            : isEn
              ? `Standby recipe “${standbyName}” is on duty (${scopeLabel(effectiveScope, true)})`
              : `当前由替补方案「${standbyName}」值班（${scopeLabel(effectiveScope, false)}）`}
        </span>
      </div>

      {hasRecovered && (
        <div className="pstb-qc-banner-actions">
          <button
            type="button"
            className="pstb-btn-return"
            data-testid="standby-quick-config-return-btn"
            disabled={busy}
            onClick={() => void handleReturnPrimary()}
          >
            {busy
              ? t('正在切回…', 'Returning…')
              : t('一键切回主力方案', 'Return to primary recipe')}
          </button>
          <button
            type="button"
            className="pstb-banner-close"
            data-testid="standby-quick-config-dismiss-btn"
            aria-label={t('关闭提示', 'Dismiss notice')}
            disabled={busy}
            onClick={() => void handleDismiss()}
          >
            ×
          </button>
        </div>
      )}

      {errorText && (
        <div className="pstb-banner-error" role="alert">
          {errorText}
        </div>
      )}
    </div>
  );
}
