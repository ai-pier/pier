import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { submissionObserved, type Detail } from '@ai-pier/core';
import { PierClientError } from '@ai-pier/sdk';
import type { ComposerProps } from './composer-types.ts';
import type { Draft, FailedSendRecord, PendingReconcileRecord } from './draft-schema.ts';
import {
  DELIVERY_UNKNOWN_CODE,
  buildCancelledInProgressFailedSend,
  clearDeliveredFailedDraft,
  clearPendingReconcile,
  deriveComposerErrorFacts,
  downgradeInFlightToUnknown,
  isDeliveryUnknownError,
  recordRecoveredOperationFailure,
  releaseMissingOperationLock,
  resolveActiveFailedSend,
} from './composer-failed-send.ts';
import { deriveComposerRecovery } from './composer-recovery.ts';
import { settleDraft } from './draft-settlement.ts';
import { getDraftStorageNamespace, problem } from './environment.ts';
import {
  isSameOperationInFlightRecord,
  isSameOperationInProgressError,
} from './send-in-progress-details.ts';

/**
 * Reconciles a cancelled in-flight request independently of the user's editable draft
 * (when the user had already typed a new unrelated draft before clicking Cancel).
 * Settling clears ONLY `draft.pendingReconcile` and NEVER touches the editable draft.
 */
export function usePendingReconcile(input: {
  id: string;
  pendingReconcile?: PendingReconcileRecord;
  messages: Detail['messages'];
  stale: boolean;
  locale: 'zh' | 'en';
  mountedNamespace: string;
  operationOptions: ComposerProps['operationOptions'];
}) {
  const { id, pendingReconcile, messages, stale, locale, mountedNamespace, operationOptions } =
    input;
  const requestId = pendingReconcile?.requestId;
  const observedInTranscript = Boolean(requestId && submissionObserved(messages, requestId));
  const query = useQuery({
    ...operationOptions(id, requestId ?? ''),
    enabled: Boolean(requestId) && !observedInTranscript && !stale,
    refetchInterval: (q) =>
      q.state.status === 'success' && q.state.data?.state === 'submitted' ? 1000 : false,
  });
  const recorded = query.data?.kind === 'message' ? query.data : undefined;
  const lookupCode = query.error instanceof PierClientError ? query.error.code : undefined;

  useEffect(() => {
    if (!requestId) return;
    if (getDraftStorageNamespace() !== mountedNamespace) return;
    if (
      observedInTranscript ||
      recorded?.state === 'completed' ||
      recorded?.state === 'failed' ||
      recorded?.state === 'unknown' ||
      lookupCode === 'operation_not_found'
    ) {
      clearPendingReconcile(id, requestId, mountedNamespace);
    }
  }, [id, requestId, mountedNamespace, observedInTranscript, recorded?.state, lookupCode]);

  const banner: FailedSendRecord | undefined =
    requestId && !observedInTranscript && recorded?.state === 'submitted'
      ? buildCancelledInProgressFailedSend(recorded, locale, requestId)
      : undefined;

  return {
    banner,
    refresh: () => {
      if (requestId) void query.refetch();
    },
    dismiss: () => {
      if (requestId) clearPendingReconcile(id, requestId, mountedNamespace);
    },
  };
}

/**
 * Unified composer operation recovery & reconciliation hook:
 * owns `/api/operations/:requestId` polling, `deriveComposerRecovery()` state derivation,
 * `unknown` downgrade (clearing stale optimistic in-flight banners), and independent
 * `pendingReconcile` tracking.
 */
export function useComposerOperationRecovery(input: {
  id: string;
  draft: Draft;
  messages: Detail['messages'];
  delivered: boolean;
  deliveredByRequest: boolean;
  deliveredFailedRequestId?: string;
  hasLocalAttempt: boolean;
  localError: unknown;
  localSubmittedAt?: number;
  stale: boolean;
  locale: 'zh' | 'en';
  mountedNamespace: string;
  operationOptions: ComposerProps['operationOptions'];
  onClearInterruptArmed: () => void;
}) {
  const {
    id,
    draft,
    messages,
    delivered,
    deliveredByRequest,
    deliveredFailedRequestId,
    hasLocalAttempt,
    localError,
    localSubmittedAt,
    stale,
    locale,
    mountedNamespace,
    operationOptions,
    onClearInterruptArmed,
  } = input;

  const persistedUnknown =
    !!draft.requestId &&
    draft.failedSend?.code === DELIVERY_UNKNOWN_CODE &&
    draft.failedSend.requestId === draft.requestId;
  const sameOperationInFlight =
    (!!draft.requestId &&
      draft.failedSend?.requestId === draft.requestId &&
      isSameOperationInFlightRecord(draft.failedSend)) ||
    (localError !== undefined && isSameOperationInProgressError(localError));
  const localUnknown =
    (localError !== undefined && isDeliveryUnknownError(localError)) || persistedUnknown;

  const recoveryBase = deriveComposerRecovery({
    hasRequestId: !!draft.requestId,
    delivered,
    hasLocalAttempt,
    localUnknown,
    sameOperationInFlight,
    recoveryIsError: false,
    recoveryIsFetching: false,
    stale,
  });
  const recovery = useQuery({
    ...operationOptions(id, draft.requestId ?? ''),
    enabled: recoveryBase.recovering && !stale,
    refetchInterval: (query) =>
      query.state.status === 'success' && query.state.data?.state === 'submitted' ? 1000 : false,
  });
  const recorded = recovery.data?.kind === 'message' ? recovery.data : undefined;
  const lookupCode = recovery.error instanceof PierClientError ? recovery.error.code : undefined;
  const recoveryState = deriveComposerRecovery({
    hasRequestId: !!draft.requestId,
    delivered,
    hasLocalAttempt,
    localUnknown,
    sameOperationInFlight,
    recordedState: recorded?.state,
    lookupCode,
    recoveryIsError: recovery.isError,
    recoveryIsFetching: recovery.isFetching,
    stale,
  });
  const pendingReconcile = usePendingReconcile({
    id,
    pendingReconcile: draft.pendingReconcile,
    messages,
    stale,
    locale,
    mountedNamespace,
    operationOptions,
  });

  useEffect(() => {
    if (getDraftStorageNamespace() !== mountedNamespace) return;
    if (draft.requestId && (deliveredByRequest || recorded?.state === 'completed')) {
      if (draft.requestSendNowIfBusy) onClearInterruptArmed();
      settleDraft(
        id,
        draft.requestId,
        recorded?.receipt,
        localSubmittedAt,
        mountedNamespace,
        locale,
      );
    } else if (deliveredFailedRequestId) {
      clearDeliveredFailedDraft(id, deliveredFailedRequestId, mountedNamespace);
    } else if (draft.requestId && recorded?.state === 'unknown') {
      downgradeInFlightToUnknown(id, draft.requestId, recorded.error, locale, mountedNamespace);
    } else if (draft.requestId && recorded?.state === 'failed') {
      recordRecoveredOperationFailure(
        id,
        draft.requestId,
        recorded.error,
        locale,
        mountedNamespace,
      );
    } else if (
      draft.requestId &&
      lookupCode === 'operation_not_found' &&
      (!localUnknown || sameOperationInFlight)
    ) {
      releaseMissingOperationLock(id, draft.requestId, mountedNamespace);
    }
  }, [
    id,
    locale,
    mountedNamespace,
    deliveredByRequest,
    deliveredFailedRequestId,
    draft.requestId,
    draft.requestSendNowIfBusy,
    draft.failedSend,
    localUnknown,
    sameOperationInFlight,
    recorded?.state,
    recorded?.receipt,
    recorded?.error,
    lookupCode,
    localSubmittedAt,
    onClearInterruptArmed,
  ]);

  const activeFailedSend = resolveActiveFailedSend({
    draft,
    delivered,
    recorded,
    needsVerification: recoveryState.needsVerification,
    pendingReconcileBanner: pendingReconcile.banner,
    locale,
  });
  const showingPendingReconcileBanner =
    Boolean(pendingReconcile.banner) && activeFailedSend === pendingReconcile.banner;
  const { errorCode, errorText, errorDetail } = deriveComposerErrorFacts({
    delivered,
    draft,
    recorded,
    localError,
    locale,
  });

  return {
    recoveryState,
    recoveryErrorText: recoveryState.hardLookupError ? problem(recovery.error) : undefined,
    activeFailedSend,
    showingPendingReconcileBanner,
    errorCode,
    errorText,
    errorDetail,
    retryRecovery: () => {
      if (showingPendingReconcileBanner) pendingReconcile.refresh();
      else void recovery.refetch();
    },
    dismissPendingReconcile: pendingReconcile.dismiss,
  };
}
