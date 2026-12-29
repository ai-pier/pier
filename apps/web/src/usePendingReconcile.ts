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
 * Reconciles a cancelled in-flight request independently of the user's editable draft
 * (when the user had already typed a new unrelated draft before clicking Cancel).
 * - Terminal `completed` / `failed` / transcript observation (or pre-unknown `404`) clears ONLY
 *   `draft.pendingReconcile` and NEVER touches the editable draft.
 * - `unknown` / `delivery_unknown` persists `pendingReconcile.state = 'unknown'` so the
 *   verification alert survives reloads until settled or explicitly dismissed by the user.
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
  const isConfirmedUnknown = recorded?.state === 'unknown' || lookupCode === DELIVERY_UNKNOWN_CODE;
  const isUnknownPersisted = pendingReconcile?.state === 'unknown';

  useEffect(() => {
    if (!requestId) return;
    if (getDraftStorageNamespace() !== mountedNamespace) return;
    if (
      observedInTranscript ||
      recorded?.state === 'completed' ||
      recorded?.state === 'failed' ||
      (!isUnknownPersisted && lookupCode === 'operation_not_found')
    ) {
      clearPendingReconcile(id, requestId, mountedNamespace);
    } else if (isConfirmedUnknown) {
      markPendingReconcileUnknown(id, requestId, recorded?.error?.message, mountedNamespace);
    }
  }, [
    id,
    requestId,
    mountedNamespace,
    observedInTranscript,
    recorded?.state,
    recorded?.error?.message,
    lookupCode,
    isConfirmedUnknown,
    isUnknownPersisted,
  ]);

  const refresh = () => {
    if (requestId) void query.refetch();
  };
  const dismiss = () => {
    if (requestId) clearPendingReconcile(id, requestId, mountedNamespace);
  };

  const banner: FailedSendRecord | undefined =
    requestId && !observedInTranscript && recorded?.state === 'submitted'
      ? buildCancelledInProgressFailedSend(recorded, locale, requestId)
      : undefined;

  const isEn = locale === 'en';
  const defaultUnknownReason = isEn ? 'delivery outcome unconfirmed' : '未取得最终送达回执';
  const unknownNotice: PendingReconcileUnknownNotice | undefined =
    requestId &&
    !observedInTranscript &&
    recorded?.state !== 'completed' &&
    recorded?.state !== 'failed' &&
    (isConfirmedUnknown || isUnknownPersisted)
      ? {
          requestId,
          message:
            recorded?.error?.message?.trim() ||
            pendingReconcile?.errorMessage?.trim() ||
            defaultUnknownReason,
          textPreview: pendingReconcile?.textPreview,
          onRefresh: refresh,
          onDismiss: dismiss,
        }
      : undefined;

  return {
    banner,
    unknownNotice,
    refresh,
    dismiss,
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
    pendingReconcileUnknown: pendingReconcile.unknownNotice,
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
