import type { Detail, Message, ReplyImage, SessionMention, TurnDelivery } from '@ai-pier/core';
import type { LocalImagePreview } from '@ai-pier/react';
import type { DraftImage } from '../draft-images.ts';
import type { PersistedDraftAttachment } from '../draft-attachments.ts';
import type { SubmissionReconcilePhase } from '../submission-evidence.ts';

/**
 * Strictly monotonic client-side lifecycle stages for a single user submission.
 * Main path: `draft -> submitting -> queued | accepted -> bound -> nativeReady`.
 * Side branches: `unconfirmed` (unproven native arrival after baseline), `failed`, `cancelled`.
 */
export type SubmissionLifecycleStage =
  | 'draft'
  | 'submitting'
  | 'queued'
  | 'accepted'
  | 'bound'
  | 'nativeReady'
  | 'unconfirmed'
  | 'failed'
  | 'cancelled';

export interface SubmissionBaseline {
  readonly sessionId: string;
  readonly requestId: string;
  readonly capturedAt: number;
  readonly committedUserMessageIds: ReadonlySet<string>;
  readonly committedUserCount: number;
}

export interface SubmissionOutgoingPayload {
  storageNamespace?: string;
  delivery?: TurnDelivery;
  sendNowIfBusy?: boolean;
  images?: DraftImage[];
  attachments?: PersistedDraftAttachment[];
  mentions?: SessionMention[];
  requestId: string;
  text: string;
  /** Original user-authored text before appending attachment blocks (for restore/cancel). */
  rawText?: string;
  settings?: import('@ai-pier/sdk').ReplySettings;
}

export interface SubmissionPreviewItem {
  outgoing: SubmissionOutgoingPayload;
  status: 'pending' | 'success';
  at?: number;
  acceptedAt?: number;
  lifecycleStage?: SubmissionLifecycleStage;
  reconcilePhase?: SubmissionReconcilePhase;
  unlinked?: boolean;
  unconfirmed?: boolean;
  attachmentsOnly?: boolean;
  /** Subset of outgoing images still awaiting native attachment slots when `attachmentsOnly` is true. */
  missingImages?: DraftImage[];
  cancelSend?: () => void;
  restoreToComposer?: () => void;
  removeCopy?: () => void;
}

export interface SubmissionInputEntry {
  outgoing: SubmissionOutgoingPayload;
  status: 'pending' | 'success';
  at?: number;
  acceptedAt?: number;
  clientId?: string;
  receiptTurnId?: string;
  deliveryMode?: 'steer' | 'queue';
  images?: ReplyImage[];
  stored?: boolean;
  queuedReceipt?: boolean;
  queuedId?: string;
  hasLiveMutation?: boolean;
}

export interface SubmissionProjectionInput {
  sessionId: string;
  scopeEpoch: number;
  detail: Detail;
  detailUpdatedAt?: number;
  sends: ReadonlyMap<string, SubmissionInputEntry>;
  localImages: ReadonlyMap<string, ReplyImage | undefined>;
  decodedKeys: ReadonlySet<string>;
  baselines: ReadonlyMap<string, SubmissionBaseline>;
  monotonicStages: ReadonlyMap<string, SubmissionLifecycleStage>;
  canCompose: boolean;
  now: number;
  resolvePreviewUrl(photoKey: string, image: ReplyImage): string;
  onNativeImageReady(decodedKey: string): void;
  onCancelPending(requestId: string): void;
  onRestoreCopy(requestId: string): void;
  onRemoveCopy(requestId: string): void;
}

export interface SubmissionProjectionResult {
  readonly pending: SubmissionPreviewItem[];
  readonly copies: SubmissionPreviewItem[];
  readonly unconfirmed: SubmissionPreviewItem[];
  readonly imagePreviews: Map<string, LocalImagePreview>;
  readonly photosInThread: Set<string>;
  readonly activePreviewPhotoKeys: Set<string>;
  readonly settledRequestIds: string[];
  readonly nextStages: Map<string, SubmissionLifecycleStage>;
  readonly nextDeadline?: number;
}

export interface IndexedTranscriptInputs {
  readonly committedByOpOrSourceId: ReadonlyMap<string, readonly Message[]>;
  readonly provisionalByOpOrSourceId: ReadonlyMap<string, readonly Message[]>;
  readonly committedUserMessages: readonly Message[];
}
