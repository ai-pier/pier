/**
 * Pure derivation of the draft delivery-recovery state.
 *
 * The composer keeps a local `requestId` for an in-flight send and polls the
 * operation journal. The same requestId can be in three distinct situations:
 * the send is still being confirmed, the journal says the outcome is unknown,
 * or the recovery lookup itself failed (503/500/network). The last case must
 * never lock the composer permanently: the UI surfaces the error and offers
 * retry / unlock actions.
 */

export interface ComposerRecoveryInput {
  hasRequestId: boolean;
  delivered: boolean;
  /** A send mutation exists for the draft's requestId. */
  hasLocalAttempt: boolean;
  /** The local send mutation ended with `delivery_unknown`. */
  localUnknown: boolean;
  /** True when the error/persisted record reported this same requestId live in-flight. */
  sameOperationInFlight?: boolean;
  /** `state` from the operation record returned by the recovery query. */
  recordedState?: 'submitted' | 'completed' | 'failed' | 'unknown' | string;
  /** Error code of the recovery lookup query. */
  lookupCode?: string;
  recoveryIsError: boolean;
  recoveryIsFetching: boolean;
  stale: boolean;
}

export interface ComposerRecoveryState {
  recovering: boolean;
  settled: boolean;
  /**
   * The recovery lookup failed with anything other than `operation_not_found`
   * (503/500/network). `operation_not_found` is the normal "never recorded"
   * outcome and drives the verification flow instead.
   */
  hardLookupError: boolean;
  /**
   * The query was never enabled because the session detail is `stale`, so
   * there is deliberately no lookup conclusion: no record, no error, no fetch
   * in flight. `lookupCode === undefined` here means "not queried", never
   * "queried and unresolved". This state must not lock the composer; the
   * stale gate already blocks sending until the detail recovers.
   */
  staleUnqueried: boolean;
  /** True while the server reports this exact requestId live `submitted` (not `unknown`). */
  inFlightActive: boolean;
  needsVerification: boolean;
  canConfirmUndelivered: boolean;
  awaitingReceipt: boolean;
  locked: boolean;
}

export function deriveComposerRecovery(input: ComposerRecoveryInput): ComposerRecoveryState {
  const sameInFlight = Boolean(input.sameOperationInFlight);
  const recovering =
    input.hasRequestId &&
    !input.delivered &&
    (!input.hasLocalAttempt || input.localUnknown || sameInFlight);
  const settled = input.recordedState === 'completed' || input.recordedState === 'failed';
  const hardLookupError = input.recoveryIsError && input.lookupCode !== 'operation_not_found';
  const confirmedUnknown =
    input.recordedState === 'unknown' || input.lookupCode === 'delivery_unknown';
  const needsVerification =
    confirmedUnknown ||
    (input.localUnknown && !sameInFlight && input.lookupCode === 'operation_not_found');
  const canConfirmUndelivered = !input.stale && !input.recoveryIsFetching && needsVerification;
  // `enabled: recovering && !stale` means a stale session never runs the
  // query. Treat that absence as "no conclusion yet", not as an ambiguous
  // lookup: `undefined` lookupCode otherwise compares unequal to
  // `operation_not_found` and manufactures a permanent receipt lock.
  const staleUnqueried =
    input.stale &&
    input.recordedState === undefined &&
    input.lookupCode === undefined &&
    !input.recoveryIsFetching &&
    !input.recoveryIsError;
  const inFlightActive =
    recovering &&
    !settled &&
    !confirmedUnknown &&
    !hardLookupError &&
    !staleUnqueried &&
    (input.recordedState === 'submitted' ||
      (sameInFlight && input.lookupCode !== 'operation_not_found'));
  const awaitingReceipt =
    recovering &&
    !settled &&
    !staleUnqueried &&
    (input.localUnknown || sameInFlight || input.lookupCode !== 'operation_not_found');
  return {
    recovering,
    settled,
    hardLookupError,
    staleUnqueried,
    inFlightActive,
    needsVerification,
    canConfirmUndelivered,
    awaitingReceipt,
    locked: awaitingReceipt,
  };
}
