import { useState } from 'react';
import type { PierWebPluginHost, SessionEscapeActionsContext } from '@ai-pier/core/plugin';
import { useStandbySnapshot, type StandbyWebStore } from './store.ts';

interface EscapeActionProps {
  host: PierWebPluginHost;
  store: StandbyWebStore;
  ctx: SessionEscapeActionsContext;
}

export function EscapeAction({ host, store, ctx }: EscapeActionProps) {
  const snap = useStandbySnapshot(store);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | undefined>();

  const isQuotaFailure = ctx.lastFailure?.kind === 'quota_exhausted';
  if (!isQuotaFailure) return null;

  const hasBackup = (snap.policy?.priorityPool.length ?? 0) > 0;
  if (!hasBackup) return null;

  const handleRelay = async () => {
    if (busy || ctx.disabled) return;
    setBusy(true);
    setErrorMsg(undefined);
    try {
      const res = await store.switchChannel({
        sessionId: ctx.sessionId,
        reason: 'escape_quota_exhausted',
      });
      if (res.newSessionId) host.selectSession(res.newSessionId);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : ctx.isEn
            ? 'No available backup channel.'
            : '当前没有可用的顺位备用号。',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="pstb-escape-wrap">
      <button
        type="button"
        className="pstb-escape-btn"
        data-testid="standby-escape-relay-btn"
        disabled={ctx.disabled || busy}
        onClick={() => void handleRelay()}
      >
        {busy
          ? ctx.isEn
            ? 'Switching…'
            : '正在接力…'
          : ctx.isEn
            ? 'Continue with backup channel'
            : '用顺位备用号接力'}
      </button>
      {errorMsg && (
        <span className="pstb-escape-error" role="alert">
          {errorMsg}
        </span>
      )}
    </span>
  );
}
