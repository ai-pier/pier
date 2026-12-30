import type { CaptainRouteRecord } from '../model.ts';
import type { CaptainCopy } from './i18n.ts';

export interface RouteReceiptCardProps {
  route: CaptainRouteRecord;
  copy: CaptainCopy;
  onPreviewSession: (sessionId: string) => void;
}

export function RouteReceiptCard({ route, copy, onPreviewSession }: RouteReceiptCardProps) {
  const receipt = route.receipt;
  const isCreated = receipt ? receipt.action === 'created' : route.action === 'create_matter';
  const targetSessionId = receipt?.targetSessionId ?? route.targetSessionId;
  const label = receipt?.label || route.targetMatterId || route.itemKey;
  const worktreeManaged = Boolean(receipt?.worktreeManaged);
  const statusTone =
    route.state === 'failed'
      ? 'is-red'
      : route.state === 'uncertain' || receipt?.status === 'waiting'
        ? 'is-amber'
        : isCreated
          ? 'is-green'
          : 'is-blue';

  return (
    <div
      className="pier-cap-route-card"
      data-testid="captain-route-receipt"
      data-route-id={route.id}
    >
      <div className="pier-cap-route-card-main">
        <span className={`pier-cap-dot ${statusTone}`} />
        <span className={`pier-cap-route-verb ${isCreated ? 'is-new' : ''}`}>
          {isCreated ? copy.routeCreated : copy.routeExisting}
        </span>
        <span className="pier-cap-route-target">{label}</span>
        {worktreeManaged ? (
          <span className="pier-cap-wt-tag" data-testid="captain-route-worktree">
            {copy.worktreeTag}
          </span>
        ) : null}
      </div>

      {targetSessionId ? (
        <button
          type="button"
          className="pier-cap-mini-watch-btn"
          data-testid={`captain-route-watch-${route.id}`}
          onClick={() => onPreviewSession(targetSessionId)}
        >
          {copy.watchAction}
        </button>
      ) : null}
    </div>
  );
}
