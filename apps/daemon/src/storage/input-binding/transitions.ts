import {
  canAdvanceInputBindingState,
  isProvableBindingProof,
  PierError,
  type InputBinding,
  type InputBindingProofKind,
  type InputBindingState,
} from '@ai-pier/core';
import type {
  ConfirmNativeBindingInput,
  RecordReceiptBindingInput,
  StageInputBindingInput,
} from './types.ts';

export function inputBindingConflictError(
  message = '该原生输入组已关联其他操作，禁止重复绑定。',
): PierError {
  return new PierError('input_binding_conflict', message, 409);
}

export function mergeNativeInputIds(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] | undefined {
  if (!existing?.length && !incoming?.length) return undefined;
  return [...new Set([...(existing ?? []), ...(incoming ?? [])])];
}

export function computeStageUpdate(
  existing: InputBinding,
  input: StageInputBindingInput,
  initialState: InputBindingState,
) {
  return {
    nextClientId: existing.clientMessageId ?? input.clientMessageId ?? null,
    nextAssetsJson: (input.assets?.length ? input.assets : existing.assets)
      ? JSON.stringify(input.assets?.length ? input.assets : existing.assets)
      : null,
    nextBaselineJson:
      (existing.baseline ?? input.baseline)
        ? JSON.stringify(existing.baseline ?? input.baseline)
        : null,
    nextState: canAdvanceInputBindingState(existing.state, initialState)
      ? initialState
      : existing.state,
    nextRevision: existing.revision + 1,
  };
}

export function computeReceiptTransition(
  existing: InputBinding,
  input: RecordReceiptBindingInput,
): {
  skip: boolean;
  requiresNativeGroupCheck?: string;
  nextClientId: string | null;
  nextNativeGroupId: string | null;
  nextTurnId: string | null;
  nextInputIdsJson: string | null;
  nextProof: InputBindingProofKind;
  nextState: InputBindingState;
  nextRevision: number;
} {
  if (input.minRevision !== undefined && input.minRevision < existing.revision) {
    return {
      skip: true,
      nextClientId: existing.clientMessageId ?? null,
      nextNativeGroupId: existing.nativeGroupId ?? null,
      nextTurnId: existing.nativeTurnId ?? null,
      nextInputIdsJson: existing.nativeInputIds ? JSON.stringify(existing.nativeInputIds) : null,
      nextProof: existing.proofKind,
      nextState: existing.state,
      nextRevision: existing.revision,
    };
  }
  const incomingProvable =
    Boolean(input.nativeGroupId) &&
    input.proofKind !== undefined &&
    isProvableBindingProof(input.proofKind);
  const desiredState: InputBindingState = incomingProvable
    ? 'bound'
    : input.queued
      ? 'queued'
      : 'accepted';
  const nextState = canAdvanceInputBindingState(existing.state, desiredState)
    ? desiredState
    : existing.state;
  const nextProof: InputBindingProofKind = isProvableBindingProof(existing.proofKind)
    ? existing.proofKind
    : incomingProvable && input.proofKind
      ? input.proofKind
      : existing.proofKind;
  const nextNativeGroupId =
    existing.nativeGroupId ?? (incomingProvable ? input.nativeGroupId : undefined) ?? null;
  const nextInputIds = mergeNativeInputIds(existing.nativeInputIds, input.nativeInputIds);

  return {
    skip: false,
    ...(incomingProvable && input.nativeGroupId
      ? { requiresNativeGroupCheck: input.nativeGroupId }
      : {}),
    nextClientId: existing.clientMessageId ?? input.clientMessageId ?? null,
    nextNativeGroupId,
    nextTurnId: input.nativeTurnId ?? existing.nativeTurnId ?? null,
    nextInputIdsJson: nextInputIds ? JSON.stringify(nextInputIds) : null,
    nextProof,
    nextState,
    nextRevision: existing.revision + 1,
  };
}

export function computeConfirmTransition(
  existing: InputBinding,
  input: ConfirmNativeBindingInput,
  targetState: InputBindingState,
): {
  skip: boolean;
  nextClientId: string | null;
  nextTurnId: string | null;
  nextInputIdsJson: string | null;
  nextState: InputBindingState;
  nextRevision: number;
} {
  if (input.minRevision !== undefined && input.minRevision < existing.revision) {
    return {
      skip: true,
      nextClientId: existing.clientMessageId ?? null,
      nextTurnId: existing.nativeTurnId ?? null,
      nextInputIdsJson: existing.nativeInputIds ? JSON.stringify(existing.nativeInputIds) : null,
      nextState: existing.state,
      nextRevision: existing.revision,
    };
  }
  if (existing.nativeGroupId && existing.nativeGroupId !== input.nativeGroupId) {
    throw inputBindingConflictError('该操作已绑定到其他原生输入组，禁止改绑。');
  }
  const nextState = canAdvanceInputBindingState(existing.state, targetState)
    ? targetState
    : existing.state;
  const nextInputIds = mergeNativeInputIds(existing.nativeInputIds, input.nativeInputIds);
  return {
    skip: false,
    nextClientId: existing.clientMessageId ?? input.clientMessageId ?? null,
    nextTurnId: input.nativeTurnId ?? existing.nativeTurnId ?? null,
    nextInputIdsJson: nextInputIds ? JSON.stringify(nextInputIds) : null,
    nextState,
    nextRevision: existing.revision + 1,
  };
}

export function computeUnconfirmedProof(existing: InputBinding): InputBindingProofKind {
  return isProvableBindingProof(existing.proofKind) ? existing.proofKind : 'unconfirmed';
}
