import { useState } from 'react';
import type { MattersDependency } from '../model.ts';
import type { CaptainCopy } from './i18n.ts';

export interface MattersDegradedBannerProps {
  copy: CaptainCopy;
  dependency: MattersDependency;
  message?: string;
  isAdmin: boolean;
  onManageMatters: (action: 'install' | 'enable') => Promise<void>;
}

export function MattersDegradedBanner({
  copy,
  dependency,
  message,
  isAdmin,
  onManageMatters,
}: MattersDegradedBannerProps) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  if (dependency === 'ready') return null;

  const text =
    message ||
    (dependency === 'not_installed'
      ? copy.mattersNotInstalled
      : dependency === 'disabled'
        ? copy.mattersDisabled
        : dependency === 'restart_required'
          ? copy.mattersRestartRequired
          : dependency === 'incompatible'
            ? copy.mattersIncompatible
            : copy.mattersUnavailable);

  const action: 'install' | 'enable' | null =
    dependency === 'not_installed' ? 'install' : dependency === 'disabled' ? 'enable' : null;

  const handleAction = async () => {
    if (!action || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onManageMatters(action);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="pier-cap-degraded-banner"
      role="status"
      data-testid="captain-matters-degraded-banner"
      data-dependency={dependency}
    >
      <div className="pier-cap-degraded-main">
        <span className="pier-cap-dot is-amber" />
        <div className="pier-cap-degraded-text">
          <span>{text}</span>
          {err ? <span className="pier-cap-inline-error">{err}</span> : null}
        </div>
      </div>

      {action ? (
        isAdmin ? (
          <button
            type="button"
            className="pier-cap-primary-btn is-sm"
            data-testid="captain-matters-action-btn"
            disabled={busy}
            onClick={() => void handleAction()}
          >
            {action === 'install' ? copy.mattersInstallBtn : copy.mattersEnableBtn}
          </button>
        ) : (
          <span className="pier-cap-degraded-hint">{copy.mattersAdminOnlyHint}</span>
        )
      ) : null}
    </div>
  );
}
