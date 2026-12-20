/** The preset requests thumbnails when visible or replacing a local preview,
 * and full images only after an explicit open.
 * The host owns authentication, resource lookup, and cancellation. */
export interface PierImageLoader {
  image(
    sessionId: string,
    imageKey: string,
    options: { size: 'thumb' | 'full'; signal: AbortSignal },
  ): Promise<Blob>;
}

export interface TurnImage {
  imageKey: string;
  name?: string;
  preview?: LocalImagePreview;
}

export interface LocalImagePreview {
  /** Limit the handoff to this input if other messages reuse the same image key. */
  sourceMessageId?: string;
  src: string;
  onNativeReady?(): void;
}
