import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type {
  BootstrapMatterResult,
  MatterSessionRole,
  MatterWorkspaceSnapshot,
} from '../model.ts';
import type { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import { ImportGroupsModal } from './ImportGroupsModal.tsx';
import { MatterDrawer } from './MatterDrawer.tsx';
import { PromoteSessionModal } from './PromoteSessionModal.tsx';
import { QuickPromoteToast } from './QuickPromoteToast.tsx';
import type { QuickPromoteToastState } from './quick-promote-controller.ts';
import { sanitizeErrorReason, type MatterErrorState, type MatterErrorTitle } from './web-errors.ts';

export interface MatterOverlayHostProps {
  host: PierWebPluginHost;
  client: MattersClient;
  workspace?: MatterWorkspaceSnapshot;
  isEn: boolean;
  error: MatterErrorState | null;
  errorClosing: boolean;
  isConnectionOffline: boolean;
  quickPromoteToast: QuickPromoteToastState | null;
  active: string;
  parent: string | null;
  promoteTarget: Session | null;
  importGroupsOpen: boolean;
  dismissError(): void;
  dismissQuickPromoteToast(): void;
  undoQuickPromote(): void;
  clearActionError(): void;
  showActionError(err: unknown, title: MatterErrorTitle): void;
  open(id: string): void;
  openImportGroups(): void;
  closeImportGroups(): void;
  closePromoteModal(): void;
  createSession(matterId: string, role: MatterSessionRole): void;
  focusBootstrappedMatter(result: BootstrapMatterResult): Promise<void>;
  refreshWorkspaceNow(): Promise<void>;
}

export function MatterOverlayHost({
  host,
  client,
  workspace,
  isEn,
  error,
  errorClosing,
  isConnectionOffline,
  quickPromoteToast,
  active,
  parent,
  promoteTarget,
  importGroupsOpen,
  dismissError,
  dismissQuickPromoteToast,
  undoQuickPromote,
  clearActionError,
  showActionError,
  open,
  openImportGroups,
  closeImportGroups,
  closePromoteModal,
  createSession,
  focusBootstrappedMatter,
  refreshWorkspaceNow,
}: MatterOverlayHostProps) {
  const queryToastHidden = error?.source === 'query' && isConnectionOffline;
  const errorTitle = error ? (isEn ? error.title.en : error.title.zh) : '';
  const resolvedDetail = error
    ? error.rawError !== undefined
      ? sanitizeErrorReason(error.rawError, isEn)
      : error.message
    : '';
  const errorDetail =
    error && resolvedDetail && resolvedDetail !== errorTitle
      ? resolvedDetail
      : error?.source === 'action' && !resolvedDetail
        ? isEn
          ? 'Please try again.'
          : '请稍后重试'
        : '';

  return (
    <>
      {error && !queryToastHidden && (
        <div
          key={error.id}
          className={
            'matter-error-toast' +
            (error.source === 'query' ? ' is-query' : ' is-action') +
            (errorClosing ? ' is-closing' : '')
          }
          role="alert"
          aria-live="assertive"
          data-testid="matter-error-toast"
          data-error-source={error.source}
        >
          <span className="matter-error-toast-icon" aria-hidden="true">
            <Icon name="alert" size={14} />
          </span>
          <div className="matter-error-toast-body">
            <p className="matter-error-toast-title" data-testid="matter-error-toast-title">
              {errorTitle}
            </p>
            {errorDetail && (
              <p className="matter-error-toast-detail" data-testid="matter-error-toast-detail">
                {errorDetail}
              </p>
            )}
          </div>
          <button
            type="button"
            className="matter-error-toast-close"
            data-testid="matter-error-toast-close"
            aria-label={isEn ? 'Dismiss' : '关闭'}
            title={isEn ? 'Dismiss' : '关闭'}
            onClick={dismissError}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
      {quickPromoteToast && (
        <QuickPromoteToast
          toast={quickPromoteToast}
          isEn={isEn}
          onOpenMatter={open}
          onUndo={undoQuickPromote}
          onDismiss={dismissQuickPromoteToast}
        />
      )}
      {active && workspace && (
        <MatterDrawer
          key={active}
          client={client}
          workspace={workspace}
          sessions={host.getState().sessions}
          selectedSessionId={host.getState().selectedSessionId}
          runtimes={host.getState().runtimes}
          isEn={isEn}
          matterId={active}
          createParentId={parent}
          onClose={() => open('')}
          onSelectMatter={open}
          onPickSession={(id) => {
            open('');
            host.selectSession(id);
          }}
          onCreateSessionInMatter={createSession}
          onBootstrapped={focusBootstrappedMatter}
          onAssist={host.configureWithCoordinator}
          onOpenImportGroups={openImportGroups}
        />
      )}
      {importGroupsOpen && workspace && (
        <ImportGroupsModal
          client={client}
          runtimes={host.getState().runtimes}
          isEn={isEn}
          onClose={closeImportGroups}
          onImported={async () => {
            await refreshWorkspaceNow();
          }}
        />
      )}
      {promoteTarget && workspace && (
        <PromoteSessionModal
          client={client}
          clearActionError={clearActionError}
          key={promoteTarget.id}
          session={promoteTarget}
          sessions={host.getState().sessions}
          workspace={workspace}
          isEn={isEn}
          onClose={closePromoteModal}
          onBootstrapped={focusBootstrappedMatter}
          onPartialFailure={(message) =>
            showActionError(new Error(message), {
              zh: '部分会话归入失败',
              en: 'Some sessions could not be added',
            })
          }
        />
      )}
    </>
  );
}
