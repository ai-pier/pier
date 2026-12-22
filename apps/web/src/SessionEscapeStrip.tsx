import type { Detail } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import { Icon } from './Icon.tsx';

export interface SessionEscapeActionsProps {
  client: PierClient;
  sessionId: string;
  canFork: boolean;
  disabled?: boolean;
  isEn: boolean;
  reasonText?: string;
  onFork?: () => void;
  testIdPrefix: string;
}

export function SessionEscapeActions({
  client,
  sessionId,
  canFork,
  disabled = false,
  isEn,
  reasonText,
  onFork,
  testIdPrefix,
}: SessionEscapeActionsProps) {
  return (
    <>
      {canFork && onFork && (
        <button
          type="button"
          className="readonly-fork-escape"
          data-testid={`${testIdPrefix}-fork-escape`}
          disabled={disabled}
          onClick={onFork}
        >
          <Icon name="gitBranch" size={13} />
          <span>{isEn ? 'Fork new session (keep context)' : 'Fork 新会话继续（继承上下文）'}</span>
        </button>
      )}
      <DiagnosticCopyButton
        client={client}
        sessionId={sessionId}
        errorMessage={reasonText}
        variant="inline"
        showDownload
        testId={`${testIdPrefix}-diagnostic-copy`}
      />
    </>
  );
}

export function shouldShowComposerEscapeStrip({
  detail,
  occupied,
  readOnly,
  questionsExpanded,
}: {
  detail: Detail;
  occupied: boolean;
  readOnly: boolean;
  questionsExpanded: boolean;
}): boolean {
  if (readOnly && !questionsExpanded) return false;
  const state = detail.session.activity.state;
  return (
    occupied ||
    questionsExpanded ||
    state === 'waiting-approval' ||
    state === 'waiting-input' ||
    state === 'failed' ||
    state === 'unknown' ||
    Boolean(detail.approvals?.length) ||
    Boolean(detail.staleApproval)
  );
}

export function shouldShowReadOnlyEscapeActions({
  detail,
  canEscapeFork,
  explained,
}: {
  detail: Detail;
  canEscapeFork: boolean;
  explained: boolean;
}): boolean {
  if (canEscapeFork) return true;
  const state = detail.session.activity.state;
  const stalledOrBroken =
    state === 'waiting-approval' ||
    state === 'waiting-input' ||
    state === 'failed' ||
    state === 'unknown' ||
    Boolean(detail.approvals?.length) ||
    Boolean(detail.staleApproval);
  if (stalledOrBroken) return true;
  if (explained) return false;
  return detail.access.mode === 'read-only' && detail.access.reason !== 'capability_insufficient';
}
