import { z } from 'zod';

/**
 * Runtime-declared causal identity capability for user inputs.
 * Core and Daemon consume this declaration instead of branching on runtime names.
 */
export const inputIdentityCapabilities = ['native-echo', 'stable-binding', 'unsupported'] as const;
export type InputIdentityCapability = (typeof inputIdentityCapabilities)[number];

/**
 * Evidence strength proving how a native input group relates to a Pier operation.
 * Only `'native-echo'`, `'bridge-token'`, and `'stable-binding'` establish causal proof.
 */
export const inputBindingProofKinds = [
  'native-echo',
  'bridge-token',
  'stable-binding',
  'provisional',
  'unconfirmed',
] as const;
export type InputBindingProofKind = (typeof inputBindingProofKinds)[number];

/** Monotonic lifecycle states for a persisted operation-to-native input binding. */
export const inputBindingStates = [
  'staged',
  'submitted',
  'accepted',
  'queued',
  'bound',
  'nativeReady',
  'unconfirmed',
  'failed',
  'cancelled',
] as const;
export type InputBindingState = (typeof inputBindingStates)[number];

export const controlledAssetStates = ['staged', 'readable', 'failed'] as const;
export type ControlledAssetState = (typeof controlledAssetStates)[number];

export const IMAGE_ASSET_KEY_PATTERN = /^[a-f0-9]{64}$/;

export function isValidImageAssetKey(key: string | undefined | null): key is string {
  return typeof key === 'string' && IMAGE_ASSET_KEY_PATTERN.test(key);
}

export interface ControlledAssetRef {
  /** Durable 64-hex asset identifier independent of mutable turn IDs. */
  assetId: string;
  ordinal: number;
  mediaType: string;
  sha256: string;
  byteLength: number;
  /** Controlled relative path inside the daemon's asset root (never an arbitrary filesystem path). */
  relativeLocation?: string;
  state: ControlledAssetState;
}

export interface InputBindingBaseline {
  lastNativeTurnId?: string;
  lastNativeMessageId?: string;
  lastNativeAt?: string;
  nativeMessageCount?: number;
  sessionRevision?: string;
}

export interface InputBinding {
  workspaceId: string;
  source: string;
  sessionId: string;
  nativeSessionId: string;
  operationId: string;
  ordinal: number;
  clientMessageId?: string;
  nativeGroupId?: string;
  nativeTurnId?: string;
  nativeInputIds?: readonly string[];
  assets?: readonly ControlledAssetRef[];
  baseline?: InputBindingBaseline;
  proofKind: InputBindingProofKind;
  state: InputBindingState;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Compact public summary safe to return on authorized operation status queries. */
export interface InputBindingSummary {
  operationId: string;
  ordinal: number;
  state: InputBindingState;
  proofKind: InputBindingProofKind;
  revision: number;
  clientMessageId?: string;
  nativeGroupId?: string;
  nativeTurnId?: string;
  assetIds?: readonly string[];
  updatedAt: string;
}

/** Payload for persisting a causally observed native user input binding. */
export interface ObservedNativeBindingConfirmation {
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

/** Read-only binding and controlled-asset lookup consumed by `PierService`. */
export interface InputBindingLookup {
  listBySession(sessionId: string): Promise<readonly InputBinding[]> | readonly InputBinding[];
  getByOperation(
    operationId: string,
    ordinal?: number,
  ): Promise<InputBinding | undefined> | InputBinding | undefined;
  confirmNativeBinding?(
    input: ObservedNativeBindingConfirmation,
  ): Promise<InputBinding> | InputBinding;
  resolveReadableAsset?(
    sessionId: string,
    key: string,
  ): Promise<Uint8Array | undefined> | Uint8Array | undefined;
}

export const controlledAssetRefSchema = z.object({
  assetId: z.string().regex(IMAGE_ASSET_KEY_PATTERN),
  ordinal: z.number().int().nonnegative(),
  mediaType: z.string().min(1).max(64),
  sha256: z.string().regex(IMAGE_ASSET_KEY_PATTERN),
  byteLength: z.number().int().positive(),
  relativeLocation: z.string().min(1).max(256).optional(),
  state: z.enum(controlledAssetStates),
});

export const inputBindingBaselineSchema = z.object({
  lastNativeTurnId: z.string().min(1).max(256).optional(),
  lastNativeMessageId: z.string().min(1).max(256).optional(),
  lastNativeAt: z.string().min(1).max(64).optional(),
  nativeMessageCount: z.number().int().nonnegative().optional(),
  sessionRevision: z.string().min(1).max(256).optional(),
});

export const inputBindingSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  source: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(256),
  nativeSessionId: z.string().min(1).max(256),
  operationId: z.string().min(1).max(128),
  ordinal: z.number().int().nonnegative(),
  clientMessageId: z.string().min(1).max(128).optional(),
  nativeGroupId: z.string().min(1).max(256).optional(),
  nativeTurnId: z.string().min(1).max(256).optional(),
  nativeInputIds: z.array(z.string().min(1).max(256)).optional(),
  assets: z.array(controlledAssetRefSchema).optional(),
  baseline: inputBindingBaselineSchema.optional(),
  proofKind: z.enum(inputBindingProofKinds),
  state: z.enum(inputBindingStates),
  revision: z.number().int().positive(),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});

/**
 * Build the canonical preimage for a durable 64-hex asset ID bound to source/profile,
 * native session, operation, ordinal, and content SHA-256 — deliberately excluding
 * mutable turn IDs. Browser-safe: callers hash with SHA-256 in Node/Daemon.
 */
export function buildDurableAssetIdPreimage(input: {
  source: string;
  nativeSessionId: string;
  operationId: string;
  ordinal: number;
  sha256: string;
}): string {
  const { source, nativeSessionId, operationId, ordinal, sha256 } = input;
  if (!source.trim() || !nativeSessionId.trim() || !operationId.trim()) {
    throw new Error('Asset identity requires non-empty source, nativeSessionId, and operationId');
  }
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new Error('Asset ordinal must be a non-negative safe integer');
  }
  if (!IMAGE_ASSET_KEY_PATTERN.test(sha256)) {
    throw new Error('Asset sha256 must be a 64-character lowercase hex digest');
  }
  return `ai-pier/controlled-asset/v1\0${source}\0${nativeSessionId}\0${operationId}\0${ordinal}\0${sha256}`;
}

export function isProvableBindingProof(proofKind: InputBindingProofKind): boolean {
  return (
    proofKind === 'native-echo' || proofKind === 'bridge-token' || proofKind === 'stable-binding'
  );
}

const MAIN_STATE_RANK: Readonly<Partial<Record<InputBindingState, number>>> = {
  staged: 0,
  submitted: 1,
  queued: 2,
  accepted: 3,
  bound: 4,
  nativeReady: 5,
};

/**
 * Enforces monotonic state transitions so out-of-order receipts or delayed polls
 * never regress a bound or nativeReady binding back to an earlier stage.
 */
export function canAdvanceInputBindingState(
  current: InputBindingState,
  next: InputBindingState,
): boolean {
  if (current === next) return true;
  if (current === 'nativeReady') return false;
  if (current === 'failed' || current === 'cancelled') {
    // Only causal proof or a confirmed receipt can rescue an uncertain/stale side state.
    return next === 'bound' || next === 'nativeReady';
  }
  if (current === 'unconfirmed') {
    return next === 'bound' || next === 'nativeReady' || next === 'failed' || next === 'cancelled';
  }
  if (next === 'unconfirmed') {
    return current === 'submitted' || current === 'queued' || current === 'accepted';
  }
  if (next === 'failed' || next === 'cancelled') {
    return current !== 'bound';
  }
  const currentRank = MAIN_STATE_RANK[current];
  const nextRank = MAIN_STATE_RANK[next];
  if (currentRank === undefined || nextRank === undefined) return false;
  return nextRank >= currentRank;
}

export function summarizeInputBinding(binding: InputBinding): InputBindingSummary {
  const assetIds = binding.assets?.map((asset) => asset.assetId);
  return {
    operationId: binding.operationId,
    ordinal: binding.ordinal,
    state: binding.state,
    proofKind: binding.proofKind,
    revision: binding.revision,
    ...(binding.clientMessageId && { clientMessageId: binding.clientMessageId }),
    ...(binding.nativeGroupId && { nativeGroupId: binding.nativeGroupId }),
    ...(binding.nativeTurnId && { nativeTurnId: binding.nativeTurnId }),
    ...(assetIds?.length ? { assetIds } : {}),
    updatedAt: binding.updatedAt,
  };
}
