import { createHash } from 'node:crypto';
import { LRUCache } from 'lru-cache';

const DEFAULT_THUMB_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_THUMB_CACHE_MAX_ITEMS = 256;

/**
 * Bounded WebP thumbnail cache + concurrency-1 serializer for raster decoding/resizing.
 * Callers MUST authorize and read the authoritative source bytes BEFORE consulting
 * this cache so authorization revocation or file deletion always fails closed.
 */
export class BoundedImageThumbCache {
  private readonly cache: LRUCache<string, Buffer>;
  private readonly inflight = new Map<string, Promise<Buffer>>();
  private queueTail: Promise<void> = Promise.resolve();

  constructor(options?: { maxBytes?: number; maxItems?: number }) {
    this.cache = new LRUCache<string, Buffer>({
      max: options?.maxItems ?? DEFAULT_THUMB_CACHE_MAX_ITEMS,
      maxSize: options?.maxBytes ?? DEFAULT_THUMB_CACHE_MAX_BYTES,
      sizeCalculation: (value) => Math.max(1, value.byteLength),
    });
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.queueTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.queueTail = previous.then(() => gate);
    return previous.then(async () => {
      try {
        return await work();
      } finally {
        release();
      }
    });
  }

  async getOrRender(
    sourceBytes: Buffer,
    side: number,
    render: (bytes: Buffer) => Promise<Buffer>,
  ): Promise<Buffer> {
    const contentHash = createHash('sha256').update(sourceBytes).digest('hex');
    const cacheKey = `${side}:${contentHash}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const existing = this.inflight.get(cacheKey);
    if (existing) return existing;

    const pending = this.runSerialized(async () => {
      const hitAfterWait = this.cache.get(cacheKey);
      if (hitAfterWait) return hitAfterWait;
      const rendered = await render(sourceBytes);
      if (rendered.byteLength <= (this.cache.maxSize ?? DEFAULT_THUMB_CACHE_MAX_BYTES)) {
        this.cache.set(cacheKey, rendered);
      }
      return rendered;
    });
    this.inflight.set(cacheKey, pending);
    try {
      return await pending;
    } finally {
      if (this.inflight.get(cacheKey) === pending) {
        this.inflight.delete(cacheKey);
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }
}
