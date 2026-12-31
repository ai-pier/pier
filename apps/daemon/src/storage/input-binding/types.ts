import type {
  ControlledAssetRef,
  InputBinding,
  InputBindingBaseline,
  InputBindingLookup,
  InputBindingProofKind,
  InputBindingState,
} from '@ai-pier/core';
import type { MaybePromise } from '../types.ts';

export interface StageInputBindingInput {
  workspaceId?: string;
  source: string;
  sessionId: string;
  nativeSessionId: string;
  operationId: string;
  ordinal?: number;
  clientMessageId?: string;
  assets?: readonly ControlledAssetRef[];
  baseline?: InputBindingBaseline;
  proofKind?: InputBindingProofKind;
  state?: Extract<InputBindingState, 'staged' | 'submitted' | 'queued'>;
}

export interface RecordReceiptBindingInput {
  operationId: string;
  ordinal?: number;
  clientMessageId?: string;
  nativeGroupId?: string;
  nativeTurnId?: string;
  nativeInputIds?: readonly string[];
  proofKind?: InputBindingProofKind;
  queued?: boolean;
  minRevision?: number;
}

export interface ConfirmNativeBindingInput {
  workspaceId?: string;
  source: string;
  sessionId: string;
  nativeSessionId: string;
  operationId: string;
  ordinal?: number;
  clientMessageId?: string;
  nativeGroupId: string;
  nativeTurnId?: string;
  nativeInputIds?: readonly string[];
  proofKind: Extract<InputBindingProofKind, 'native-echo' | 'bridge-token' | 'stable-binding'>;
  state?: Extract<InputBindingState, 'bound' | 'nativeReady'>;
  minRevision?: number;
}

export interface RegisterControlledAssetInput {
  sessionId: string;
  source: string;
  nativeSessionId: string;
  operationId: string;
  ordinal: number;
  mediaType: string;
  sha256: string;
  bytes: Uint8Array;
}

export interface RegisterLegacyAssetAliasInput {
  sessionId: string;
  legacyKey: string;
  assetId: string;
  /** Bounded alias TTL in milliseconds (defaults to 30 minutes). */
  ttlMs?: number;
}

export interface InputBindingRetentionOptions {
  nowMs?: number;
  bindingRetentionMs?: number;
  orphanBindingRetentionMs?: number;
  maxBindingRows?: number;
  assetRetentionMs?: number;
  maxAssetRows?: number;
  maxTotalAssetBytes?: number;
  maxDeletesPerRun?: number;
}

export interface InputBindingRetentionResult {
  prunedAliases: number;
  prunedBindings: number;
  prunedAssets: number;
  deletedAssetFiles: number;
}

export interface DaemonInputBindingStore extends InputBindingLookup {
  init?(): MaybePromise<void>;
  stage(input: StageInputBindingInput): MaybePromise<InputBinding>;
  recordReceipt(input: RecordReceiptBindingInput): MaybePromise<InputBinding | undefined>;
  confirmNativeBinding(input: ConfirmNativeBindingInput): MaybePromise<InputBinding>;
  markUnconfirmed(input: {
    operationId: string;
    ordinal?: number;
  }): MaybePromise<InputBinding | undefined>;
  markTerminal(input: {
    operationId: string;
    ordinal?: number;
    state: 'failed' | 'cancelled';
  }): MaybePromise<InputBinding | undefined>;
  registerAsset(input: RegisterControlledAssetInput): MaybePromise<ControlledAssetRef>;
  registerLegacyAssetAlias(input: RegisterLegacyAssetAliasInput): MaybePromise<void>;
  resolveReadableAsset(sessionId: string, key: string): MaybePromise<Uint8Array | undefined>;
  cleanupUnreferencedStagedAssets(operationId: string): MaybePromise<number>;
  pruneExpiredAliases(nowMs?: number): MaybePromise<number>;
  pruneRetention(options?: InputBindingRetentionOptions): MaybePromise<InputBindingRetentionResult>;
}

export interface InputBindingRow {
  workspace_id: string;
  source: string;
  session_id: string;
  native_session_id: string;
  operation_id: string;
  ordinal: number | string;
  client_message_id: string | null;
  native_group_id: string | null;
  native_turn_id: string | null;
  native_input_ids_json: string | null;
  assets_json: string | null;
  baseline_json: string | null;
  proof_kind: string;
  state: string;
  revision: number | string;
  created_at: string;
  updated_at: string;
}

export interface ControlledAssetRow {
  asset_id: string;
  session_id: string;
  source: string;
  native_session_id: string;
  operation_id: string;
  ordinal: number | string;
  media_type: string;
  sha256: string;
  byte_length: number | string;
  relative_location: string;
  state: string;
  created_at: string;
  updated_at: string;
}
