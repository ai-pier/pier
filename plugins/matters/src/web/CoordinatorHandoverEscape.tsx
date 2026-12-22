import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PierWebPluginHost, SessionEscapeActionsContext } from '@ai-pier/core/plugin';
import type { MattersClient } from '../client.ts';
import type { Matter, MatterDelegation, MatterWorkspaceSnapshot } from '../model.ts';
import { isEscapeEligibleState } from './coordinator-handover-escape.ts';
import { CoordinatorHandoverEscapeModal } from './CoordinatorHandoverEscapeModal.tsx';
import { Icon } from './Icon.tsx';

const OPEN_DELEGATION_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

interface OpenHandoverModalState {
  sessionId: string;
  matter: Matter;
  openDelegations: MatterDelegation[];
}

export function CoordinatorHandoverEscape({
  workspace,
  host,
  client,
  context,
  refreshWorkspaceNow,
}: {
  workspace?: MatterWorkspaceSnapshot;
  host: PierWebPluginHost;
  client: MattersClient;
  context: SessionEscapeActionsContext;
  refreshWorkspaceNow(): Promise<void>;
}) {
  // Snapshot the active matter & open delegations when the modal opens so an
  // intermediate workspace SSE update during Step 1 (switch-runtime lineage
  // demoting the old lead before Step 2 finishes) never unmounts the modal or
  // drops Step 2 error / retry feedback.
  const [openModal, setOpenModal] = useState<OpenHandoverModalState | null>(null);

  const activeLead = useMemo<{ matter: Matter; openDelegations: MatterDelegation[] } | null>(() => {
    if (!workspace) return null;
    const binding = workspace.bindings.find((b) => b.sessionId === context.sessionId);
    if (!binding || binding.role !== 'coordinator' || binding.workState === 'archived') {
      return null;
    }
    const matter = workspace.matters.find((m) => m.id === binding.matterId);
    if (!matter || matter.status !== 'active') return null;
    const openDelegations = workspace.delegations.filter(
      (d) =>
        d.matterId === matter.id &&
        d.supervisorSessionId === context.sessionId &&
        OPEN_DELEGATION_STATUSES.has(d.status),
    );
    return { matter, openDelegations };
  }, [workspace, context.sessionId]);

  const modalActiveForSession =
    openModal && openModal.sessionId === context.sessionId ? openModal : null;
  const shouldRenderButtons = Boolean(
    activeLead && isEscapeEligibleState(context.detail, context.lastFailure),
  );
  const suppressDefault = shouldRenderButtons || Boolean(modalActiveForSession);

  useEffect(() => {
    context.setSuppressDefaultContinuation?.(suppressDefault);
    return () => {
      context.setSuppressDefaultContinuation?.(false);
    };
  }, [suppressDefault, context.setSuppressDefaultContinuation]);

  useEffect(() => {
    setOpenModal((prev) => (prev && prev.sessionId === context.sessionId ? prev : null));
  }, [context.sessionId]);

  if (!shouldRenderButtons && !modalActiveForSession) return null;

  const { isEn, disabled } = context;

  return (
    <>
      {shouldRenderButtons && activeLead && (
        <div className="matter-escape-actions" data-testid="matter-coordinator-escape-slot">
          <button
            type="button"
            className="matter-escape-primary-btn"
            data-testid="matter-coordinator-handover-escape-btn"
            disabled={disabled}
            onClick={() =>
              setOpenModal({
                sessionId: context.sessionId,
                matter: activeLead.matter,
                openDelegations: activeLead.openDelegations,
              })
            }
          >
            <Icon name="swap" size={13} />
            <span>
              {isEn
                ? 'Hand Over to New Lead (Continue in New Chat)'
                : '换新主控接棒（在新会话中继续）'}
            </span>
          </button>
          <button
            type="button"
            className="matter-escape-secondary-btn"
            data-testid="matter-coordinator-plain-continue-btn"
            disabled={disabled}
            onClick={() => context.openDefaultContinueModal()}
          >
            <span>{isEn ? 'Continue as Regular Chat' : '普通会话继续'}</span>
          </button>
        </div>
      )}
      {modalActiveForSession &&
        typeof document !== 'undefined' &&
        createPortal(
          <CoordinatorHandoverEscapeModal
            matter={modalActiveForSession.matter}
            fallbackOpenDelegations={modalActiveForSession.openDelegations}
            host={host}
            client={client}
            context={context}
            refreshWorkspaceNow={refreshWorkspaceNow}
            onClose={() => setOpenModal(null)}
          />,
          document.body,
        )}
    </>
  );
}
