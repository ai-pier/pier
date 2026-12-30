import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type {
  BootstrapMatterResult,
  MatterSessionRole,
  MatterWorkspaceSnapshot,
} from '../model.ts';
import type { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import { ExternalDirectoryModal } from './ExternalDirectoryModal.tsx';
import { GlobalMemoryModal } from './GlobalMemoryModal.tsx';
import { ImportGroupsModal } from './ImportGroupsModal.tsx';
import { MatterDrawer } from './MatterDrawer.tsx';
import { PromoteSessionModal } from './PromoteSessionModal.tsx';
import { QuickPromoteToast } from './QuickPromoteToast.tsx';
import type { QuickPromoteToastState } from './quick-promote-controller.ts';
import { SavedMemoryToast, SaveMessageMemoryModal } from './SaveMessageMemoryModal.tsx';
import type { SavedMemoryToastState, SaveMemoryDraft } from './message-memory-action.ts';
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
  savedMemoryToast: SavedMemoryToastState | null;
  saveMemoryDraft: SaveMemoryDraft | null;
  active: string;
  activeInitialTab?: 'overview' | 'memory' | 'members';
  parent: string | null;
  promoteTarget: Session | null;
  importGroupsOpen: boolean;
  directoryOpen: boolean;
  globalMemoryOpen: boolean;
  dismissError(): void;
  dismissQuickPromoteToast(): void;
  dismissSavedMemoryToast(): void;
  undoQuickPromote(): void;
  clearActionError(): void;
  showActionError(err: unknown, title: MatterErrorTitle): void;
  open(id: string, initialTab?: 'overview' | 'memory' | 'members'): void;
  openImportGroups(): void;
  closeImportGroups(): void;
  closeDirectory(): void;
  closeGlobalMemory(): void;
  closePromoteModal(): void;
  closeSaveMemoryModal(): void;
  onMemorySaved(result: {
    matterId: string;
    matterTitle: string;
    key: string;
    title: string;
  }): Promise<void>;
  createSession(matterId: string, role: MatterSessionRole): void;
  focusBootstrappedMatter(result: BootstrapMatterResult): Promise<void>;
  refreshWorkspaceNow(): Promise<void>;
  resolvePreferredCoordinator?(): string | undefined;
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
  savedMemoryToast,
  saveMemoryDraft,
  active,
  activeInitialTab,
  parent,
  promoteTarget,
  importGroupsOpen,
  directoryOpen,
  globalMemoryOpen,
  dismissError,
  dismissQuickPromoteToast,
  dismissSavedMemoryToast,
  undoQuickPromote,
  clearActionError,
  showActionError,
  open,
  openImportGroups,
  closeImportGroups,
  closeDirectory,
  closeGlobalMemory,
  closePromoteModal,
  closeSaveMemoryModal,
  onMemorySaved,
  createSession,
  focusBootstrappedMatter,
  refreshWorkspaceNow,
  resolvePreferredCoordinator,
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
      {savedMemoryToast && (
        <SavedMemoryToast
          toast={savedMemoryToast}
          isEn={isEn}
          onOpenMemory={(matterId) => open(matterId, 'memory')}
          onDismiss={dismissSavedMemoryToast}
        />
      )}
      {active && workspace && (
        <MatterDrawer
          key={`${active}:${activeInitialTab ?? 'overview'}`}
          client={client}
          workspace={workspace}
          sessions={host.getState().sessions}
          selectedSessionId={host.getState().selectedSessionId}
          runtimes={host.getState().runtimes}
          isEn={isEn}
          isAdmin={host.getState().principalRole === 'admin'}
          hostRequest={host.request}
          matterId={active}
          initialTab={activeInitialTab}
          createParentId={parent}
          onClose={() => open('')}
          onSelectMatter={open}
          onPickSession={(id) => {
            open('');
            if (host.previewSession) host.previewSession(id);
            else host.selectSession(id);
          }}
          onPrefillSessionDraft={async (sessionId, text) => {
            await host.appendComposerContext({ sessionId, text, focus: true });
            open('');
            if (host.previewSession) host.previewSession(sessionId);
            else host.selectSession(sessionId);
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
      {directoryOpen && (
        <ExternalDirectoryModal
          host={host}
          selectedSessionId={host.getState().selectedSessionId}
          isEn={isEn}
          onClose={closeDirectory}
        />
      )}
      {globalMemoryOpen && (
        <GlobalMemoryModal
          host={host}
          workspace={workspace}
          canWrite={host.getState().principalRole !== 'user'}
          isEn={isEn}
          onClose={closeGlobalMemory}
          onChanged={refreshWorkspaceNow}
          resolvePreferredCoordinator={resolvePreferredCoordinator}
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
      {saveMemoryDraft && (
        <SaveMessageMemoryModal
          client={client}
          draft={saveMemoryDraft}
          isEn={isEn}
          onClose={closeSaveMemoryModal}
          onSaved={onMemorySaved}
        />
      )}
    </>
  );
}
