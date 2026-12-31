import { useCallback, useEffect, useRef, useState } from 'react';
import { ImageLightboxDialog } from './ImageLightbox.tsx';
import { ImageViewport } from './ImageViewport.tsx';
import { stepLightboxIndex } from './image-lightbox-helpers.ts';
import type { PierImageLoader, TurnImage } from './image-loader.ts';
import {
  classifyImageLoadError,
  isRetryableImageLoadError,
  isUnmaterializedImageKey,
  shouldKeepLocalPreviewOnError,
  type ImageLoadErrorKind,
} from './attachment-handoff/handoff-state.ts';
import { waitForImageDecodeAndPaint } from './attachment-handoff/decode.ts';
import {
  createTimedAbortController,
  decodeObjectUrlWithAbort,
  DEFAULT_FULL_LOAD_TIMEOUT_MS,
  DEFAULT_THUMB_LOAD_TIMEOUT_MS,
  ImageLoadTimeoutError,
  observeImageVisibility,
} from './turn-image-visibility.ts';
import type { PierLocale } from './primitives/shared.ts';

export interface TurnImagesProps {
  client: PierImageLoader;
  sessionId: string;
  images: readonly TurnImage[];
  /** Optional UI locale (default `'zh'`). */
  locale?: PierLocale;
  /** Optional per-image load deadline override in ms (primarily for tests). */
  loadTimeoutMs?: number;
}

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

function describeStatusText(
  errorKind: ImageLoadErrorKind | null,
  locale: PierLocale,
  full: boolean,
): { label: string; hint?: string } {
  const isEn = locale === 'en';
  if (!errorKind) {
    return { label: isEn ? 'Loading image…' : '载入图片…' };
  }
  if (errorKind === 'timeout') {
    return full
      ? { label: isEn ? 'Image load timed out' : '图片加载超时，请重试' }
      : { label: isEn ? 'Timed out' : '加载超时', hint: isEn ? 'Retry' : '点击重试' };
  }
  if (errorKind === 'network') {
    return full
      ? { label: isEn ? 'Failed to load image' : '图片加载失败，请重试' }
      : { label: isEn ? 'Load failed' : '加载失败', hint: isEn ? 'Retry' : '点击重试' };
  }
  return { label: isEn ? 'Image unavailable' : '图片不可用' };
}

function NativeImage({
  client,
  sessionId,
  picture,
  gallery,
  locale = 'zh',
  loadTimeoutMs,
  retryNonce = 0,
  onRetry,
  onErrorKindChange,
}: {
  client: PierImageLoader;
  sessionId: string;
  picture: TurnImage;
  gallery?: { page: (delta: number) => void; close: () => void };
  locale?: PierLocale;
  loadTimeoutMs?: number;
  retryNonce?: number;
  onRetry?: () => void;
  onErrorKindChange?: (imageKey: string, kind: ImageLoadErrorKind | null) => void;
}) {
  const full = !!gallery;
  const [mime, setMime] = useState('');
  const box = useRef<HTMLSpanElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const activeUrlRef = useRef('');
  const [src, setSrc] = useState('');
  const [errorKind, setErrorKind] = useState<ImageLoadErrorKind | null>(null);
  const [localRetryNonce, setLocalRetryNonce] = useState(0);
  const preview = full ? undefined : picture.preview;
  const unmaterialized = isUnmaterializedImageKey(picture.imageKey);
  const justSubmitted = useRef(!!preview);
  const effectiveRetryNonce = retryNonce + localRetryNonce;

  const effectiveErrorKind: ImageLoadErrorKind | null =
    unmaterialized && !preview?.src ? 'not-found' : errorKind;

  useEffect(() => {
    onErrorKindChange?.(picture.imageKey, effectiveErrorKind);
  }, [picture.imageKey, effectiveErrorKind, onErrorKindChange]);

  useEffect(() => {
    const abort = new AbortController();
    let url = '';
    let cleanupVisibility: (() => void) | undefined;
    let activeTimedAbort: ReturnType<typeof createTimedAbortController> | undefined;
    activeUrlRef.current = '';
    setSrc('');
    setErrorKind(null);

    // Unmaterialized/staged attachment slots without a server key yet stay on the
    // local preview layer without issuing a doomed HTTP GET.
    if (unmaterialized) {
      return () => {
        abort.abort();
      };
    }

    const timeoutMs =
      loadTimeoutMs ?? (full ? DEFAULT_FULL_LOAD_TIMEOUT_MS : DEFAULT_THUMB_LOAD_TIMEOUT_MS);

    async function load() {
      const timed = createTimedAbortController(abort.signal, timeoutMs);
      activeTimedAbort = timed;
      try {
        const blob = await client.image(sessionId, picture.imageKey, {
          size: full ? 'full' : 'thumb',
          signal: timed.signal,
        });
        if (!(blob instanceof Blob) || blob.size === 0) {
          throw new Error('Empty image payload');
        }
        const detectedMime = blob.type.split(';', 1)[0]?.trim().toLowerCase() ?? '';
        if (!SUPPORTED_IMAGE_MIMES.has(detectedMime)) {
          throw new Error('Unsupported image format');
        }
        if (timed.signal.aborted) {
          if (timed.didTimeout() && !abort.signal.aborted) {
            throw new ImageLoadTimeoutError(timeoutMs);
          }
          return;
        }
        url = URL.createObjectURL(blob);
        await decodeObjectUrlWithAbort(url, timed.signal);
        if (timed.signal.aborted) {
          URL.revokeObjectURL(url);
          url = '';
          if (timed.didTimeout() && !abort.signal.aborted) {
            throw new ImageLoadTimeoutError(timeoutMs);
          }
          return;
        }
        activeUrlRef.current = url;
        setMime(detectedMime);
        setSrc(url);
      } catch (err) {
        if (url) {
          URL.revokeObjectURL(url);
          url = '';
        }
        if (abort.signal.aborted) return;
        const normalizedError = timed.didTimeout() ? new ImageLoadTimeoutError(timeoutMs) : err;
        setErrorKind(classifyImageLoadError(normalizedError));
      } finally {
        timed.dispose();
        if (activeTimedAbort === timed) activeTimedAbort = undefined;
      }
    }

    if (full || justSubmitted.current || effectiveRetryNonce > 0) {
      void load();
    } else {
      cleanupVisibility = observeImageVisibility(box.current, () => {
        if (!abort.signal.aborted) void load();
      });
    }

    return () => {
      abort.abort();
      activeTimedAbort?.dispose();
      cleanupVisibility?.();
      activeUrlRef.current = '';
      if (url) {
        URL.revokeObjectURL(url);
        url = '';
      }
    };
  }, [
    client,
    sessionId,
    picture.imageKey,
    unmaterialized,
    full,
    loadTimeoutMs,
    effectiveRetryNonce,
  ]);

  const nativeSrc = !effectiveErrorKind && src && activeUrlRef.current === src ? src : '';
  const allowLocalFallback = shouldKeepLocalPreviewOnError(
    effectiveErrorKind,
    Boolean(preview?.src),
  );
  const displayed = nativeSrc || (allowLocalFallback ? preview?.src : undefined);

  useEffect(() => {
    if (!nativeSrc || !preview?.onNativeReady) return;
    const abort = new AbortController();
    void waitForImageDecodeAndPaint(imgRef.current, abort.signal).then((ready) => {
      if (ready && !abort.signal.aborted) {
        preview.onNativeReady?.();
      }
    });
    return () => abort.abort();
  }, [nativeSrc, preview]);

  if (gallery && nativeSrc) {
    return (
      <ImageViewport
        src={nativeSrc}
        mime={mime}
        name={picture.name || (locale === 'en' ? 'Session image' : '会话图片')}
        locale={locale}
        page={gallery.page}
        close={gallery.close}
      />
    );
  }

  const retryable = isRetryableImageLoadError(effectiveErrorKind);
  const statusCopy = describeStatusText(effectiveErrorKind, locale, full);
  const triggerRetry = () => {
    if (onRetry) onRetry();
    else setLocalRetryNonce((n) => n + 1);
  };

  return (
    <span ref={box} className={full ? 'turn-image-full' : 'turn-image-thumb'}>
      {displayed ? (
        <img
          ref={imgRef}
          src={displayed}
          alt={picture.name || (locale === 'en' ? 'Session image' : '会话图片')}
          data-image-source={nativeSrc ? 'native' : 'local'}
          data-image-key={picture.imageKey}
          onError={(event) => {
            if (nativeSrc && event.currentTarget.getAttribute('src') === activeUrlRef.current) {
              setErrorKind('invalid-format');
            }
          }}
        />
      ) : full && effectiveErrorKind ? (
        <span
          className="turn-image-full-error"
          role="alert"
          data-image-error={effectiveErrorKind}
          data-image-retryable={retryable ? 'true' : undefined}
        >
          <span className="turn-image-status is-error">{statusCopy.label}</span>
          {retryable && (
            <button
              type="button"
              className="turn-image-retry"
              data-testid="turn-image-retry"
              onClick={triggerRetry}
            >
              {locale === 'en' ? 'Retry' : '重试'}
            </button>
          )}
        </span>
      ) : (
        <span
          className={
            'turn-image-status' +
            (effectiveErrorKind ? ' is-error' : '') +
            (retryable ? ' is-retryable' : '')
          }
          role="status"
          data-image-error={effectiveErrorKind ?? undefined}
          data-image-retryable={retryable ? 'true' : undefined}
        >
          <span>{statusCopy.label}</span>
          {statusCopy.hint && <span className="turn-image-retry-hint">{statusCopy.hint}</span>}
        </span>
      )}
    </span>
  );
}

export function TurnImages({
  client,
  sessionId,
  images,
  locale = 'zh',
  loadTimeoutMs,
}: TurnImagesProps) {
  const [open, setOpen] = useState<number | null>(null);
  const [retryMap, setRetryMap] = useState<Record<string, number>>({});
  const [errorMap, setErrorMap] = useState<Record<string, ImageLoadErrorKind | null>>({});

  const updateErrorKind = useCallback((imageKey: string, kind: ImageLoadErrorKind | null) => {
    setErrorMap((prev) => (prev[imageKey] === kind ? prev : { ...prev, [imageKey]: kind }));
  }, []);

  const visible = open !== null && !!images[open];
  if (!images.length) return null;
  const index = open ?? 0;
  const item = images[index]!;
  const isEn = locale === 'en';
  function close() {
    setOpen(null);
  }
  function bumpRetry(imageKey: string) {
    setRetryMap((prev) => ({ ...prev, [imageKey]: (prev[imageKey] ?? 0) + 1 }));
  }

  return (
    <div
      data-pier-ui=""
      className="turn-images"
      aria-label={isEn ? 'Turn images' : '本轮图片'}
      data-testid="turn-images"
    >
      <div className="turn-image-strip">
        {images.map((image, i) => {
          const itemError = errorMap[image.imageKey] ?? null;
          const retryable = isRetryableImageLoadError(itemError);
          const fallbackName = image.name || (isEn ? `Image ${i + 1}` : `图片 ${i + 1}`);
          return (
            <button
              type="button"
              key={image.imageKey}
              className={retryable ? 'is-retryable' : undefined}
              onClick={() => {
                if (retryable) bumpRetry(image.imageKey);
                else setOpen(i);
              }}
              aria-label={
                retryable
                  ? (isEn ? 'Retry loading ' : '重试加载 ') + fallbackName
                  : (isEn ? 'View ' : '查看 ') + fallbackName
              }
              title={
                retryable ? (isEn ? 'Click to retry: ' : '点击重试：') + fallbackName : image.name
              }
            >
              <NativeImage
                client={client}
                sessionId={sessionId}
                picture={image}
                locale={locale}
                loadTimeoutMs={loadTimeoutMs}
                retryNonce={retryMap[image.imageKey] ?? 0}
                onErrorKindChange={updateErrorKind}
              />
            </button>
          );
        })}
      </div>
      <ImageLightboxDialog
        open={visible}
        title={item.name || (isEn ? 'Image' : '图片')}
        index={index}
        total={images.length}
        locale={locale}
        onNavigate={(nextIndex) => setOpen(nextIndex)}
        onClose={close}
      >
        <NativeImage
          key={item.imageKey}
          client={client}
          sessionId={sessionId}
          picture={item}
          locale={locale}
          loadTimeoutMs={loadTimeoutMs}
          gallery={{
            page: (delta) => setOpen((i) => stepLightboxIndex(i ?? 0, delta, images.length)),
            close,
          }}
        />
      </ImageLightboxDialog>
    </div>
  );
}
