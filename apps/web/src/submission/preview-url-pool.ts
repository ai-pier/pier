import type { ReplyImage } from '@ai-pier/core';
import { draftImageUrl } from '../draft-images.ts';

interface PoolEntry {
  readonly url: string;
  readonly isObjectUrl: boolean;
  readonly signature: string;
}

function imageSignature(image: ReplyImage): string {
  const len = image.data.length;
  const head = image.data.slice(0, 24);
  const tail = len > 24 ? image.data.slice(-24) : '';
  return `${image.mediaType}:${len}:${head}:${tail}`;
}

function base64ToBlob(mediaType: string, base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mediaType });
}

function canUseObjectUrls(): boolean {
  return (
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    typeof URL.revokeObjectURL === 'function' &&
    typeof Blob !== 'undefined' &&
    typeof atob === 'function'
  );
}

/**
 * Lifecycle-managed pool of `blob:` object URLs for local image handoff previews.
 * Ensures each active draft photo allocates at most one object URL across renders
 * and deterministically revokes every URL upon settlement, session switch, scope change,
 * or unmount so object URL count drops cleanly back to 0.
 */
export class LocalPreviewUrlPool {
  private readonly entries = new Map<string, PoolEntry>();
  private scopeTag = '';

  resolve(scopeTag: string, photoKey: string, image: ReplyImage): string {
    if (this.scopeTag && this.scopeTag !== scopeTag) {
      this.dispose();
    }
    this.scopeTag = scopeTag;

    const sig = imageSignature(image);
    const existing = this.entries.get(photoKey);
    if (existing && existing.signature === sig) {
      return existing.url;
    }
    if (existing?.isObjectUrl) {
      URL.revokeObjectURL(existing.url);
    }

    if (canUseObjectUrls()) {
      const blob = base64ToBlob(image.mediaType, image.data);
      const url = URL.createObjectURL(blob);
      this.entries.set(photoKey, { url, isObjectUrl: true, signature: sig });
      return url;
    }

    const fallback = draftImageUrl(image);
    this.entries.set(photoKey, { url: fallback, isObjectUrl: false, signature: sig });
    return fallback;
  }

  /** Revoke all object URLs whose `photoKey` is no longer referenced by an active preview slot. */
  retainOnly(activeKeys: ReadonlySet<string>): number {
    let revoked = 0;
    for (const [key, entry] of this.entries) {
      if (activeKeys.has(key)) continue;
      if (entry.isObjectUrl) {
        URL.revokeObjectURL(entry.url);
        revoked += 1;
      }
      this.entries.delete(key);
    }
    return revoked;
  }

  dispose(): number {
    let revoked = 0;
    for (const entry of this.entries.values()) {
      if (entry.isObjectUrl) {
        URL.revokeObjectURL(entry.url);
        revoked += 1;
      }
    }
    this.entries.clear();
    return revoked;
  }

  get size(): number {
    return this.entries.size;
  }
}
