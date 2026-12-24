import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  extractLastFailedUserText,
  nativeProviderId,
  type Detail,
  type ProviderProfile,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { ContinueInNewSessionDialog } from './ContinueInNewSessionDialog.tsx';
import { DiagnosticCopyButton } from './DiagnosticCopyButton.tsx';
import { formatFailureSummary, pickHealthyBackupProvider } from './escape-continuation.ts';
import { navigate, problem } from './environment.ts';
import { newForkRequestId, shouldRotateForkRequestId } from './fork-request-id.ts';
import { Icon } from './Icon.tsx';
import { pierKeys } from './pier-cache.ts';
import { PluginSlot, useHasPluginSlot } from './plugin-host.ts';
import type { useReplyRuntimes } from './useReplyRuntimes.ts';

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
  const cache = useQueryClient();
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
  const shouldLoadCatalog = Boolean(
    detail && !disabled && (lastFailure || detail.session.activity.state === 'failed'),
  );
  const catalogQuery = useQuery({
    queryKey: ['create-catalog', deviceId ?? ''],
    queryFn: ({ signal }) => client.createCatalog({ deviceId, signal }),
    enabled: shouldLoadCatalog,
    staleTime: 15_000,
    retry: false,
  });

  const backupProvider = useMemo(() => {
    if (!detail || !canFork || !runtimes) return undefined;
    if (!lastFailure && detail.session.activity.state !== 'failed') return undefined;
    const runtimeInfo = catalogQuery.data?.runtimes.find((r) => r.id === detail.session.agent);
    const defaultGatewayId = runtimeInfo?.supportedWireApis?.reduce<string | undefined>(
      (acc, wireApi) => acc ?? catalogQuery.data?.defaults[wireApi],
      undefined,
    );
    return pickHealthyBackupProvider({
      agent: detail.session.agent,
      currentProviderId,
      compatibleProviders: runtimes.compatibleProviders,
      exhaustions: catalogQuery.data?.exhaustions ?? [],
      defaultGatewayId,
    });
  }, [
    detail,
    canFork,
    runtimes,
    lastFailure,
    currentProviderId,
    catalogQuery.data?.runtimes,
    catalogQuery.data?.defaults,
    catalogQuery.data?.exhaustions,
  ]);

  const quickForkAttemptRef = useRef<{ key: string; requestId: string } | null>(null);
  const quickForkMutation = useMutation({
    mutationFn: async (target: ProviderProfile) => {
      const resumeText = (lastFailedUserText?.trim() || draftText?.trim() || '').trim();
      const attemptKey = `${sessionId}::${target.id}::${resumeText}`;
      if (!quickForkAttemptRef.current || quickForkAttemptRef.current.key !== attemptKey) {
        quickForkAttemptRef.current = { key: attemptKey, requestId: newForkRequestId() };
      }
      return client.fork(sessionId, quickForkAttemptRef.current.requestId, {
        ...(resumeText ? { text: resumeText } : {}),
        settings: {
          provider: target.id,
          ...(target.mode === 'proxy' && target.defaultModel && { model: target.defaultModel }),
        },
      });
    },
    onSuccess: (receipt) => {
      quickForkAttemptRef.current = null;
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      if (receipt.sessionId) navigate(receipt.sessionId);
    },
    onError: (cause) => {
      if (shouldRotateForkRequestId(cause)) quickForkAttemptRef.current = null;
    },
  });

  const handleQuickForkBackup = () => {
    if (!backupProvider || quickForkMutation.isPending) return;
    const resumeText = (lastFailedUserText?.trim() || draftText?.trim() || '').trim();
    if (detail?.forkRequiresPrompt && !resumeText && onForkProvider) {
      onForkProvider(backupProvider);
      return;
    }
    quickForkMutation.mutate(backupProvider);
  };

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
        {showDefaultContinuation && backupProvider && (
          <button
            type="button"
            className="escape-primary-btn"
            data-testid={`${testIdPrefix}-quick-fork-backup`}
            disabled={disabled || quickForkMutation.isPending}
            onClick={handleQuickForkBackup}
          >
            <Icon name="gitBranch" size={13} />
            <span>
              {quickForkMutation.isPending
                ? isEn
                  ? `Switching to ${backupProvider.label}…`
                  : `正在切到 ${backupProvider.label}…`
                : isEn
                  ? `Switch to ${backupProvider.label} & Continue`
                  : `切到 ${backupProvider.label} 并续发`}
            </span>
          </button>
        )}
        {showDefaultContinuation && detail && (
          <button
            type="button"
            className={'escape-continue-btn' + (!backupProvider && !canFork ? ' is-primary' : '')}
            data-testid={`${testIdPrefix}-continue-new-chat`}
            disabled={disabled || quickForkMutation.isPending}
            onClick={openDefaultContinueModal}
          >
            <Icon name="arrowRight" size={13} />
            <span>{isEn ? 'Continue in New Chat' : '在新会话中继续'}</span>
          </button>
        )}
        {showDefaultContinuation && canFork && onFork && (
          <button
            type="button"
            className={'readonly-fork-escape' + (backupProvider ? ' is-secondary' : '')}
            data-testid={`${testIdPrefix}-fork-escape`}
            disabled={disabled || quickForkMutation.isPending}
            onClick={onFork}
          >
            <Icon name="gitBranch" size={13} />
            <span>
              {isEn ? 'Fork new session (keep context)' : 'Fork 新会话继续（继承上下文）'}
            </span>
          </button>
        )}
        <DiagnosticCopyButton
          client={client}
          sessionId={sessionId}
          errorMessage={diagnosticReason}
          variant="inline"
          showDownload
          testId={`${testIdPrefix}-diagnostic-copy`}
        />
      </div>
      {quickForkMutation.error && (
        <p
          role="alert"
          className="escape-inline-error"
          data-testid={`${testIdPrefix}-quick-fork-error`}
        >
          {problem(quickForkMutation.error)}
        </p>
      )}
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
    Boolean(detail.lastFailure ?? detail.session.lastFailure) ||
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
    Boolean(detail.lastFailure ?? detail.session.lastFailure) ||
    Boolean(detail.approvals?.length) ||
    Boolean(detail.staleApproval);
  if (stalledOrBroken) return true;
  if (explained) return false;
  return detail.access.mode === 'read-only' && detail.access.reason !== 'capability_insufficient';
}
