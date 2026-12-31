import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  extractLastFailedUserText,
  nativeProviderId,
  type Detail,
  type ProviderProfile,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { FailureActionLinks } from '@ai-pier/react';
import { ContinueInNewSessionDialog } from './ContinueInNewSessionDialog.tsx';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import {
  formatFailureSummary,
  shouldShowComposerEscapeStrip,
  shouldShowReadOnlyEscapeActions,
} from './escape-continuation.ts';
import { Icon } from './Icon.tsx';
import { PluginSlot, useHasPluginSlot } from './plugin-host.ts';
import type { useReplyRuntimes } from './useReplyRuntimes.ts';

export { shouldShowComposerEscapeStrip, shouldShowReadOnlyEscapeActions };

export interface SessionEscapeActionsProps {
  client: PierClient;
  sessionId: string;
  detail?: Detail;
  runtimes?: ReturnType<typeof useReplyRuntimes>;
  draftText?: string;
  canFork: boolean;
  disabled?: boolean;
  isEn: boolean;
  reasonText?: string;
  onFork?: () => void;
  onForkProvider?: (provider: ProviderProfile) => void;
  testIdPrefix: string;
}

export function SessionEscapeActions({
  client,
  sessionId,
  detail,
  runtimes,
  draftText,
  canFork,
  disabled = false,
  isEn,
  reasonText,
  onFork,
  onForkProvider,
  testIdPrefix,
}: SessionEscapeActionsProps) {
  const [continueOpen, setContinueOpen] = useState(false);
  const [suppressDefaultContinuation, setSuppressDefaultContinuation] = useState(false);
  const hasEscapePlugin = useHasPluginSlot('session-escape-actions');

  useEffect(() => {
    setSuppressDefaultContinuation(false);
  }, [sessionId, hasEscapePlugin]);

  const lastFailure = detail?.lastFailure ?? detail?.session.lastFailure;
  const lastFailedUserText = useMemo(
    () => (detail ? extractLastFailedUserText(detail.messages, detail.turns) : undefined),
    [detail?.messages, detail?.turns],
  );
  const failureSummary = useMemo(
    () => (lastFailure ? formatFailureSummary(lastFailure, isEn) : undefined),
    [lastFailure, isEn],
  );
  const deviceId = detail?.session.device?.id;
  const currentProviderId =
    runtimes?.currentProviderId ?? detail?.provider ?? detail?.session.provider ?? nativeProviderId;

  const openDefaultContinueModal = useCallback(() => {
    setContinueOpen(true);
  }, []);

  const openDefaultForkDialog = useCallback(
    (providerId?: string) => {
      if (providerId && runtimes && onForkProvider) {
        const matched = runtimes.compatibleProviders.find((p) => p.id === providerId);
        if (matched) {
          onForkProvider(matched);
          return;
        }
      }
      onFork?.();
    },
    [runtimes, onForkProvider, onFork],
  );

  const showDefaultContinuation = !hasEscapePlugin || !suppressDefaultContinuation;
  const diagnosticReason = lastFailure?.detail ?? reasonText;
  const hasRealFailure = Boolean(lastFailure || detail?.session.activity.state === 'failed');

  return (
    <>
      {failureSummary && (
        <div
          className={
            'escape-failure-banner' + (failureSummary.tone === 'danger' ? ' is-danger' : '')
          }
          data-testid={`${testIdPrefix}-failure-summary`}
        >
          <span className="escape-failure-headline">{failureSummary.headline}</span>
          {failureSummary.detail && (
            <span className="escape-failure-detail">{failureSummary.detail}</span>
          )}
          {lastFailure?.links?.length ? (
            <FailureActionLinks links={lastFailure.links} isEn={isEn} compact />
          ) : null}
        </div>
      )}
      <div className="escape-actions-row">
        {detail && (
          <PluginSlot
            name="session-escape-actions"
            context={{
              sessionId,
              detail,
              ...(lastFailure && { lastFailure }),
              ...(lastFailedUserText && { lastFailedUserText }),
              canFork,
              disabled,
              locale: isEn ? 'en' : 'zh',
              isEn,
              openDefaultContinueModal,
              openDefaultForkDialog,
              setSuppressDefaultContinuation,
            }}
          />
        )}
        {showDefaultContinuation && detail && (
          <button
            type="button"
            className="escape-continue-btn is-primary"
            data-testid={`${testIdPrefix}-continue-new-chat`}
            disabled={disabled}
            onClick={openDefaultContinueModal}
          >
            <Icon name="arrowRight" size={13} />
            <span>{isEn ? 'Continue in New Chat' : '在新会话中继续'}</span>
          </button>
        )}
        {hasRealFailure && (
          <DiagnosticCopyButton
            client={client}
            sessionId={sessionId}
            errorMessage={diagnosticReason}
            variant="inline"
            showDownload={false}
            testId={`${testIdPrefix}-diagnostic-copy`}
          />
        )}
      </div>
      {continueOpen && detail && (
        <ContinueInNewSessionDialog
          client={client}
          detail={detail}
          deviceId={deviceId}
          currentProviderId={currentProviderId}
          lastFailure={lastFailure}
          lastFailedUserText={lastFailedUserText}
          draftText={draftText}
          close={() => setContinueOpen(false)}
        />
      )}
    </>
  );
}
