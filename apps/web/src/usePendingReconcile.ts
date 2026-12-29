import { useEffect } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { submissionObserved, type Detail } from '@ai-pier/core';
import { PierClientError } from '@ai-pier/sdk';
import type { ComposerProps } from './composer-types.ts';
import {
  readDraftPendingReconciles,
  type Draft,
  type FailedSendRecord,
  type PendingReconcileRecord,
} from './draft-schema.ts';
import {
  DELIVERY_UNKNOWN_CODE,
  buildCancelledInProgressFailedSend,
  clearDeliveredFailedDraft,
  clearPendingReconcile,
  clearPendingReconciles,
  deriveComposerErrorFacts,
  downgradeInFlightToUnknown,
  isDeliveryUnknownError,
  markPendingReconcileUnknown,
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

export interface PendingReconcileUnknownNotice {
  requestId: string;
  message: string;
  textPreview?: string;
  onRefresh(): void;
  onDismiss(): void;
}

/**
 * Reconciles all cancelled in-flight requests independently of the user's editable draft
 * (keyed by exact `requestId` so consecutive cancellations never overwrite an earlier
 * unacknowledged `unknown` record).
 *
 * Strictly enforces `unknown` > cached `submitted`: once an entry observes `unknown` or
 * `409 delivery_unknown`, any stale React Query cached `submitted` data for that `requestId`
 * is suppressed so conflicting banners never render simultaneously.
 */
export function usePendingReconciles(input: {
  id: string;
  entries: readonly PendingReconcileRecord[];
  messages: Detail['messages'];
  stale: boolean;
  locale: 'zh' | 'en';
  mountedNamespace: string;
  operationOptions: ComposerProps['operationOptions'];
}) {
  const { id, entries, messages, stale, locale, mountedNamespace, operationOptions } = input;
  const queries = useQueries({
    queries: entries.map((entry) => {
      const observed = submissionObserved(messages, entry.requestId);
      const persistedUnknown = entry.state === 'unknown';
      return {
        ...operationOptions(id, entry.requestId),
        enabled: !observed && !stale,
        refetchInterval: (q: { state: { status: string; data?: { state?: string } } }) =>
          !persistedUnknown && q.state.status === 'success' && q.state.data?.state === 'submitted'
            ? 1000
            : false,
      };
    }),
  });

  const evaluated = entries.map((entry, index) => {
    const query = queries[index];
    const observedInTranscript = submissionObserved(messages, entry.requestId);
    const recorded = query?.data?.kind === 'message' ? query.data : undefined;
    const lookupError = query?.error instanceof PierClientError ? query.error : undefined;
    const lookupCode = lookupError?.code;
    const queryFailed = Boolean(query?.isError);
    // `unknown` / `409 delivery_unknown` ALWAYS overrides stale cached `submitted` data.
    const isConfirmedUnknown =
      recorded?.state === 'unknown' || (queryFailed && lookupCode === DELIVERY_UNKNOWN_CODE);
    const isUnknownPersisted = entry.state === 'unknown';
    const isEffectiveUnknown = isConfirmedUnknown || isUnknownPersisted;
    const isLiveSubmitted =
      !observedInTranscript &&
      !isEffectiveUnknown &&
      !queryFailed &&
      recorded?.state === 'submitted';
    const isTerminalCleared =
      observedInTranscript ||
      (!queryFailed && (recorded?.state === 'completed' || recorded?.state === 'failed')) ||
      (!isEffectiveUnknown && queryFailed && lookupCode === 'operation_not_found');
    const unknownReason =
      (queryFailed && lookupCode === DELIVERY_UNKNOWN_CODE ? lookupError?.message : undefined) ??
      recorded?.error?.message;
    return {
      entry,
      query,
      observedInTranscript,
      recorded,
      isConfirmedUnknown,
      isEffectiveUnknown,
      isLiveSubmitted,
      isTerminalCleared,
      unknownReason,
    };
  });

  const effectSignature = evaluated
    .map(
      (item) =>
        `${item.entry.requestId}:${item.isTerminalCleared ? 'clear' : item.isConfirmedUnknown ? 'unk' : 'keep'}:${item.unknownReason ?? ''}`,
    )
    .join('|');

  useEffect(() => {
    if (getDraftStorageNamespace() !== mountedNamespace) return;
    for (const item of evaluated) {
      if (item.isTerminalCleared) {
        clearPendingReconcile(id, item.entry.requestId, mountedNamespace);
      } else if (item.isConfirmedUnknown) {
        markPendingReconcileUnknown(id, item.entry.requestId, item.unknownReason, mountedNamespace);
      }
    }
  }, [id, mountedNamespace, effectSignature]);

  const isEn = locale === 'en';
  const defaultUnknownReason = isEn ? 'delivery outcome unconfirmed' : '未取得最终送达回执';
  const unknownNotices: PendingReconcileUnknownNotice[] = [];
  let submittedBanner: FailedSendRecord | undefined;
  let submittedBannerRequestId: string | undefined;

  for (const item of evaluated) {
    const reqId = item.entry.requestId;
    if (item.isTerminalCleared) continue;
    if (item.isEffectiveUnknown) {
      unknownNotices.push({
        requestId: reqId,
        message:
          item.unknownReason?.trim() || item.entry.errorMessage?.trim() || defaultUnknownReason,
        textPreview: item.entry.textPreview,
        onRefresh: () => void item.query?.refetch(),
        onDismiss: () => clearPendingReconcile(id, reqId, mountedNamespace),
      });
    } else if (item.isLiveSubmitted && item.recorded) {
      submittedBanner = buildCancelledInProgressFailedSend(item.recorded, locale, reqId);
      submittedBannerRequestId = reqId;
    }
  }

  return {
    submittedBanner,
    unknownNotices,
    dismissAllUnknown: () => {
      if (unknownNotices.length === 0) return;
      clearPendingReconciles(
        id,
        unknownNotices.map((notice) => notice.requestId),
        mountedNamespace,
      );
    },
    refreshSubmitted: () => {
      if (!submittedBannerRequestId) return;
      const target = evaluated.find((item) => item.entry.requestId === submittedBannerRequestId);
      void target?.query?.refetch();
    },
    dismissSubmitted: () => {
      if (!submittedBannerRequestId) return;
      clearPendingReconcile(id, submittedBannerRequestId, mountedNamespace);
    },
  };
}

/**
 * Unified composer operation recovery & reconciliation hook:
 * owns `/api/operations/:requestId` polling, `deriveComposerRecovery()` state derivation,
 * `unknown` downgrade (clearing stale optimistic in-flight banners), and multi-entry
 * independent `pendingReconciles` tracking.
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
  const lookupError = recovery.error instanceof PierClientError ? recovery.error : undefined;
  const lookupCode = lookupError?.code;
  const isLookupDeliveryUnknown = recovery.isError && lookupCode === DELIVERY_UNKNOWN_CODE;
  const recoveryState = deriveComposerRecovery({
    hasRequestId: !!draft.requestId,
    delivered,
    hasLocalAttempt,
    localUnknown,
    sameOperationInFlight,
    recordedState: isLookupDeliveryUnknown ? 'unknown' : recorded?.state,
    lookupCode,
    recoveryIsError: recovery.isError,
    recoveryIsFetching: recovery.isFetching,
    stale,
  });
  const pendingReconciles = usePendingReconciles({
    id,
    entries: readDraftPendingReconciles(draft),
    messages,
    stale,
    locale,
    mountedNamespace,
    operationOptions,
  });

  useEffect(() => {
    if (getDraftStorageNamespace() !== mountedNamespace) return;
    if (
      draft.requestId &&
      (deliveredByRequest || (!recovery.isError && recorded?.state === 'completed'))
    ) {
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
    } else if (draft.requestId && (recorded?.state === 'unknown' || isLookupDeliveryUnknown)) {
      downgradeInFlightToUnknown(
        id,
        draft.requestId,
        isLookupDeliveryUnknown
          ? { code: DELIVERY_UNKNOWN_CODE, message: lookupError?.message }
          : recorded?.error,
        locale,
        mountedNamespace,
      );
    } else if (draft.requestId && !recovery.isError && recorded?.state === 'failed') {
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
      (Boolean(draft.failedSend) || Boolean(draft.requestCancelled)) &&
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
    draft.requestCancelled,
    draft.requestSendNowIfBusy,
    draft.failedSend,
    localUnknown,
    sameOperationInFlight,
    recovery.isError,
    isLookupDeliveryUnknown,
    lookupError?.message,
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
    recorded: recovery.isError ? undefined : recorded,
    needsVerification: recoveryState.needsVerification,
    pendingReconcileBanner: pendingReconciles.submittedBanner,
    locale,
  });
  const showingPendingReconcileBanner =
    Boolean(pendingReconciles.submittedBanner) &&
    activeFailedSend === pendingReconciles.submittedBanner;
  const { errorCode, errorText, errorDetail } = deriveComposerErrorFacts({
    delivered,
    draft,
    recorded: recovery.isError ? undefined : recorded,
    localError,
    locale,
  });

  return {
    recoveryState,
    recoveryErrorText: recoveryState.hardLookupError ? problem(recovery.error) : undefined,
    activeFailedSend,
    showingPendingReconcileBanner,
    pendingReconcileUnknowns: pendingReconciles.unknownNotices,
    dismissAllPendingReconcileUnknowns: pendingReconciles.dismissAllUnknown,
    errorCode,
    errorText,
    errorDetail,
    retryRecovery: () => {
      if (showingPendingReconcileBanner) pendingReconciles.refreshSubmitted();
      else void recovery.refetch();
    },
    dismissPendingReconcile: pendingReconciles.dismissSubmitted,
  };
}
