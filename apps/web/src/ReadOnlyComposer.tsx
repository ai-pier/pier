import { ReadOnlyLastModelChip, ReadOnlyRecoveryActions } from '@ai-pier/react';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import { Icon } from './Icon.tsx';
import { LivePermissionModeBar } from './PermissionModePicker.tsx';
import { readOnlyReason } from './composer-access.ts';
import type { ComposerProps, useReplyComposer } from './useReplyComposer.ts';

type ReadOnlyComposerProps = Pick<
  ComposerProps,
  | 'id'
  | 'detail'
  | 'client'
  | 'stale'
  | 'offline'
  | 'connectionDisconnected'
  | 'canReview'
  | 'onSwitchRuntime'
> &
  Pick<ReturnType<typeof useReplyComposer>, 'isEn' | 'runtimes' | 'setForkTarget'> & {
    explained: boolean;
    permissionMode?: string;
  };

// The conflict notice can own the explanation. Approval, model and fork
// controls still depend on their original, independent capabilities.
export function ReadOnlyComposer({
  id,
  detail,
  client,
  stale,
  offline,
  connectionDisconnected = false,
  canReview,
  onSwitchRuntime,
  isEn,
  runtimes,
  setForkTarget,
  explained,
  permissionMode,
}: ReadOnlyComposerProps) {
  const {
    remoteDeviceId,
    canSwitchProvider,
    compatibleProviders,
    currentProviderId,
    currentProvider,
    availableRuntimes,
  } = runtimes;
  const waitingApproval =
    detail.session.activity.state === 'waiting-approval' || !!detail.approvals?.length;
  const showLivePermission =
    waitingApproval ||
    (detail.session.activity.state === 'running' && !!detail.interruptibleTurnId);
  const canEscapeFork = detail.canFork === true && !(detail.session.device && offline);
  const reasonText =
    detail.access.mode === 'read-only' ? readOnlyReason(detail.access, isEn) : undefined;
  return (
    <div className="readonly" data-testid="read-only">
      {!explained && detail.access.mode === 'read-only' && (
        <>
          <strong>
            {canReview
              ? isEn
                ? 'Replies unavailable'
                : '暂不可续聊'
              : isEn
                ? 'Read-only'
                : '仅可查看'}
          </strong>
          {reasonText && <span>{reasonText}</span>}
        </>
      )}
      {canEscapeFork && (
        <button
          type="button"
          className="readonly-fork-escape"
          data-testid="readonly-fork-escape"
          disabled={connectionDisconnected || stale}
          onClick={() => setForkTarget(currentProvider)}
        >
          <Icon name="gitBranch" size={13} />
          <span>{isEn ? 'Fork new session (keep context)' : 'Fork 新会话继续（继承上下文）'}</span>
        </button>
      )}
      <DiagnosticCopyButton
        client={client}
        sessionId={id}
        errorMessage={reasonText}
        variant="inline"
        showDownload
        testId="readonly-diagnostic-copy"
      />
      {detail.lastReplyModel && (
        <ReadOnlyLastModelChip model={detail.lastReplyModel} locale={isEn ? 'en' : 'zh'} />
      )}
      {showLivePermission && (
        <LivePermissionModeBar
          client={client}
          sessionId={id}
          agent={detail.session.agent}
          deviceId={remoteDeviceId}
          currentMode={permissionMode}
          disabled={connectionDisconnected || stale}
          showNativeGuidance={waitingApproval}
        />
      )}
      <ReadOnlyRecoveryActions
        detail={detail}
        locale={isEn ? 'en' : 'zh'}
        offline={offline}
        canSwitchProvider={canSwitchProvider}
        providers={compatibleProviders}
        currentProviderId={currentProviderId}
        runtimes={availableRuntimes}
        permissionMode={permissionMode}
        onSelectProvider={setForkTarget}
        onSwitchRuntime={onSwitchRuntime}
      />
    </div>
  );
}
