import { useEffect, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { useStandbySnapshot, type StandbyWebStore } from './store.ts';

interface ThreadBannerProps {
  host: PierWebPluginHost;
  store: StandbyWebStore;
  session: Session;
  isEn: boolean;
}

export function ThreadBanner({ host, store, session, isEn }: ThreadBannerProps) {
  const snap = useStandbySnapshot(store);
  const [hiddenDutyId, setHiddenDutyId] = useState<string | undefined>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | undefined>();

  useEffect(() => {
    setPickerOpen(false);
    setErrorMsg(undefined);
  }, [session.id]);

  const duty = store.findActiveDutyForSession(session.id);
  if (!duty) return null;

  const isRecovered = duty.status === 'origin_recovered';

  // Green recovery banner: hidden if user clicked "先不切"
  if (isRecovered && duty.dismissedReturnAt) {
    return null;
  }

  // Amber duty banner: locally dismissible per duty
  if (!isRecovered && hiddenDutyId === duty.id) {
    return null;
  }

  const switchableCandidates = snap.candidates.filter(
    (c) => `${c.agent}:${c.provider}` !== duty.standbyChannelKey && c.status === 'available',
  );

  const handleReturn = async () => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(undefined);
    try {
      const res = await store.returnToOrigin({ dutyId: duty.id });
      if (res.newSessionId) host.selectSession(res.newSessionId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : isEn ? 'Return failed' : '切回原号失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDismissReturn = async () => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(undefined);
    try {
      await store.dismissReturn({ dutyId: duty.id });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : isEn ? 'Action failed' : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const handleQuickSwitch = async (candidateId: string) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(undefined);
    try {
      const res = await store.switchChannel({
        sessionId: session.id,
        candidateId,
      });
      setPickerOpen(false);
      if (res.newSessionId) host.selectSession(res.newSessionId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : isEn ? 'Switch failed' : '换号失败');
    } finally {
      setBusy(false);
    }
  };

  if (isRecovered) {
    return (
      <div
        className="pstb-thread-banner is-recovered"
        role="status"
        data-testid="standby-recovered-banner"
      >
        <span className="pstb-banner-text">
          {isEn ? `✓ ${duty.originLabel} quota recovered` : `✓ ${duty.originLabel} 额度已恢复`}
        </span>
        <div className="pstb-banner-actions">
          <button
            type="button"
            className="pstb-btn-return"
            data-testid="standby-return-btn"
            disabled={busy}
            onClick={() => void handleReturn()}
          >
            {isEn ? 'Return to original' : '切回原号'}
          </button>
          <button
            type="button"
            className="pstb-btn-ghost"
            data-testid="standby-dismiss-return-btn"
            disabled={busy}
            onClick={() => void handleDismissReturn()}
          >
            {isEn ? 'Not now' : '先不切'}
          </button>
        </div>
        {errorMsg && (
          <span className="pstb-banner-error" role="alert">
            {errorMsg}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="pstb-thread-banner-wrap">
      <div className="pstb-thread-banner is-duty" role="status" data-testid="standby-duty-banner">
        <span className="pstb-banner-text">
          {isEn
            ? `Original quota ran out — ${duty.standbyLabel} is standing in.`
            : `原号额度已用完，已由 ${duty.standbyLabel} 自动顶班接力`}
        </span>
        <div className="pstb-banner-actions">
          {switchableCandidates.length > 0 && (
            <button
              type="button"
              className="pstb-btn-ghost"
              data-testid="standby-banner-switch-other"
              disabled={busy}
              onClick={() => setPickerOpen((v) => !v)}
            >
              {isEn ? 'Switch other' : '换其他号'}
            </button>
          )}
          <button
            type="button"
            className="pstb-banner-close"
            aria-label={isEn ? 'Dismiss notice' : '收起提示'}
            onClick={() => setHiddenDutyId(duty.id)}
          >
            ×
          </button>
        </div>
      </div>
      {pickerOpen && switchableCandidates.length > 0 && (
        <div className="pstb-inline-picker" data-testid="standby-banner-picker">
          {switchableCandidates.map((cand) => (
            <button
              key={cand.id}
              type="button"
              className="pstb-inline-chip"
              disabled={busy}
              onClick={() => void handleQuickSwitch(cand.id)}
            >
              {cand.label}
            </button>
          ))}
        </div>
      )}
      {errorMsg && (
        <div className="pstb-banner-error" role="alert">
          {errorMsg}
        </div>
      )}
    </div>
  );
}
