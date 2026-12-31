import { createHash } from 'node:crypto';
import {
  isProvableBindingProof,
  type ControlledAssetRef,
  type InputBinding,
  type InputBindingBaseline,
  type Receipt,
} from '@ai-pier/core';
import type { PreparedReplyImages } from '../reply-images.ts';
import {
  parsePublicSessionParts,
  type DaemonInputBindingStore,
} from '../storage/input-binding/index.ts';

/**
 * Commit validated reply images into the daemon's controlled asset store BEFORE
 * native side effects or visible provisional references so keys are readable on first GET.
 */
export async function commitControlledSendAssets(input: {
  store: DaemonInputBindingStore | undefined;
  sessionId: string;
  operationId: string;
  preparedImages?: PreparedReplyImages;
}): Promise<ControlledAssetRef[] | undefined> {
  const { store, sessionId, operationId, preparedImages } = input;
  if (!store || !preparedImages?.images.length) return undefined;
  const parts = parsePublicSessionParts(sessionId);
  if (!parts) return undefined;

  const refs: ControlledAssetRef[] = [];
  for (let ordinal = 0; ordinal < preparedImages.images.length; ordinal += 1) {
    const image = preparedImages.images[ordinal]!;
    const bytes = Buffer.from(image.data, 'base64');
    // Re-hash the exact normalized bytes stored on disk so read verification always matches.
    const storedSha256 = createHash('sha256').update(bytes).digest('hex');
    const ref = await store.registerAsset({
      sessionId,
      source: parts.source,
      nativeSessionId: parts.nativeSessionId,
      operationId,
      ordinal,
      mediaType: image.mediaType,
      sha256: storedSha256,
      bytes,
    });
    refs.push(ref);
  }
  return refs;
}

/** Persist the staged operation intent, baseline anchor, and controlled asset refs prior to delivery. */
export async function stageOperationInputBinding(input: {
  store: DaemonInputBindingStore | undefined;
  sessionId: string;
  operationId: string;
  assets?: readonly ControlledAssetRef[];
  baseline?: InputBindingBaseline;
  state?: 'staged' | 'submitted' | 'queued';
}): Promise<InputBinding | undefined> {
  const { store, sessionId, operationId, assets, baseline, state } = input;
  if (!store) return undefined;
  const parts = parsePublicSessionParts(sessionId);
  if (!parts) return undefined;
  return await store.stage({
    source: parts.source,
    sessionId,
    nativeSessionId: parts.nativeSessionId,
    operationId,
    clientMessageId: operationId,
    ...(assets?.length && { assets }),
    ...(baseline && { baseline }),
    state: state ?? 'submitted',
  });
}

/**
 * Record an authoritative adapter/queue receipt onto a persisted `InputBinding`.
 * Safe under out-of-order receipt vs native binding confirmation thanks to monotonic revision guards.
 */
export async function commitOperationReceiptBinding(input: {
  store: DaemonInputBindingStore | undefined;
  operationId: string;
  receipt: Receipt;
}): Promise<InputBinding | undefined> {
  const { store, operationId, receipt } = input;
  if (!store) return undefined;
  const proofKind =
    receipt.nativeGroupId &&
    receipt.inputProofKind &&
    isProvableBindingProof(receipt.inputProofKind)
      ? receipt.inputProofKind
      : undefined;
  return await store.recordReceipt({
    operationId,
    clientMessageId: receipt.clientMessageId,
    ...(receipt.nativeGroupId && proofKind && { nativeGroupId: receipt.nativeGroupId, proofKind }),
    ...(receipt.turnId && { nativeTurnId: receipt.turnId }),
    queued: Boolean(receipt.queued || receipt.queuedId),
  });
}

/** Attach durable assetIds onto a receipt copy without mutating the original adapter receipt. */
export function attachReceiptAssetIds(
  receipt: Receipt,
  assets?: readonly ControlledAssetRef[],
): Receipt {
  if (!assets?.length || receipt.assetIds?.length) return receipt;
  return {
    ...receipt,
    assetIds: assets.map((asset) => asset.assetId),
  };
}
