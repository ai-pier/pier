import type { Message } from '@ai-pier/core';
import type { LocalImagePreview } from '../image-loader.ts';

const STAGED_IMAGE_KEY_PREFIX = 'staged:';

export type ImageLoadErrorKind =
  | 'unauthorized'
  | 'not-found'
  | 'invalid-format'
  | 'timeout'
  | 'network';

export function isUnmaterializedImageKey(key: string | undefined | null): boolean {
  return typeof key !== 'string' || key.length === 0 || key.startsWith(STAGED_IMAGE_KEY_PREFIX);
}

/** Transient transport/timeout failures can be retried cleanly by the user. */
export function isRetryableImageLoadError(kind: ImageLoadErrorKind | null): boolean {
  return kind === 'network' || kind === 'timeout';
}

/**
 * Classify a native image fetch/decode error so authorization revocation and format
 * corruption are never masked behind a local preview, while transient handoff states
 * stay distinguishable.
 */
export function classifyImageLoadError(error: unknown): ImageLoadErrorKind {
  if (error && typeof error === 'object') {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403) return 'unauthorized';
    if (status === 404) return 'not-found';
    if (status === 413 || status === 415) return 'invalid-format';
    if (status === 408 || status === 504) return 'timeout';
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (
        code === 'unauthorized' ||
        code === 'forbidden' ||
        code === 'access_denied' ||
        code === 'share_scope_denied'
      ) {
        return 'unauthorized';
      }
      if (code === 'image_unavailable' || code === 'session_not_found') {
        return 'not-found';
      }
      if (
        code === 'image_format' ||
        code === 'image_too_large' ||
        code === 'invalid_image' ||
        code === 'artifact_invalid_image'
      ) {
        return 'invalid-format';
      }
      if (
        code === 'device_call_timeout' ||
        code === 'rpc_chunk_timeout' ||
        code === 'image_timeout'
      ) {
        return 'timeout';
      }
    }
    const name = (error as { name?: unknown }).name;
    if (name === 'ImageLoadTimeoutError' || name === 'TimeoutError') {
      return 'timeout';
    }
    if (name === 'EncodingError') {
      return 'invalid-format';
    }
  }
  if (
    error instanceof Error &&
    /unsupported image format|empty image|unable to decode|failed to decode|source image cannot be decoded/i.test(
      error.message,
    )
  ) {
    return 'invalid-format';
  }
  return 'network';
}

/**
 * Determine whether the local preview layer should remain visible.
 * - While loading/decoding or waiting for a staged key (`errorKind === null`), keep
 *   the local preview so handoff never flashes blank or "图片不可用".
 * - On ANY real server/decode error (404 deleted file, 401/403 revoked access,
 *   413/415 corrupt image, or network error), NEVER mask the failure behind a leaked
 *   local preview — surface "图片不可用" truthfully.
 */
export function shouldKeepLocalPreviewOnError(
  errorKind: ImageLoadErrorKind | null,
  hasPreview: boolean,
): boolean {
  return hasPreview && errorKind === null;
}

/**
 * Strictly resolve a local image preview for a transcript attachment message.
 * When `preview.sourceMessageId` is specified, it MUST match the message's proven
 * `operationId` or `sourceMessageId` — never binding local previews to unproven
 * or foreign native messages.
 */
export function resolveAttachmentPreview(
  message: Message,
  imagePreviews?: ReadonlyMap<string, LocalImagePreview>,
): { imageKey?: string; preview?: LocalImagePreview } {
  const presentation = message.presentation;
  if (presentation?.kind !== 'attachment') return {};
  const primaryKey = presentation.assetId ?? presentation.imageKey;
  const fallbackKey =
    presentation.imageKey && presentation.imageKey !== primaryKey
      ? presentation.imageKey
      : undefined;

  const rawPreview =
    (primaryKey ? imagePreviews?.get(primaryKey) : undefined) ??
    (fallbackKey ? imagePreviews?.get(fallbackKey) : undefined) ??
    imagePreviews?.get(message.id);

  if (!rawPreview) {
    return { ...(primaryKey && { imageKey: primaryKey }) };
  }

  if (rawPreview.sourceMessageId) {
    const matchesOperation =
      message.operationId !== undefined && message.operationId === rawPreview.sourceMessageId;
    const matchesSource =
      message.sourceMessageId !== undefined &&
      message.sourceMessageId === rawPreview.sourceMessageId;
    if (!matchesOperation && !matchesSource) {
      return { ...(primaryKey && { imageKey: primaryKey }) };
    }
  }

  return {
    imageKey: primaryKey ?? `${STAGED_IMAGE_KEY_PREFIX}${message.id}`,
    preview: rawPreview,
  };
}
