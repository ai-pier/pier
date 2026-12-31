import { useEffect, useRef, useState } from 'react';
import { ImageLightboxDialog } from './ImageLightbox.tsx';
import { ImageViewport } from './ImageViewport.tsx';
import { stepLightboxIndex } from './image-lightbox-helpers.ts';
import type { PierImageLoader, TurnImage } from './image-loader.ts';
import {
  classifyImageLoadError,
  isUnmaterializedImageKey,
  shouldKeepLocalPreviewOnError,
  type ImageLoadErrorKind,
} from './attachment-handoff/handoff-state.ts';
import { waitForImageDecodeAndPaint } from './attachment-handoff/decode.ts';

export interface TurnImagesProps {
  client: PierImageLoader;
  sessionId: string;
  images: readonly TurnImage[];
}

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

function NativeImage({
  client,
  sessionId,
  picture,
  gallery,
}: {
  client: PierImageLoader;
  sessionId: string;
  picture: TurnImage;
  gallery?: { page: (delta: number) => void; close: () => void };
}) {
  const full = !!gallery;
  const [mime, setMime] = useState('');
  const box = useRef<HTMLSpanElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [src, setSrc] = useState('');
  const [errorKind, setErrorKind] = useState<ImageLoadErrorKind | null>(null);
  const preview = full ? undefined : picture.preview;
  const unmaterialized = isUnmaterializedImageKey(picture.imageKey);
  const justSubmitted = useRef(!!preview);

  useEffect(() => {
    const abort = new AbortController();
    let url = '';
    let watcher: IntersectionObserver | undefined;
    setSrc('');
    setErrorKind(null);

    // Unmaterialized/staged attachment slots without a server key yet stay on the
    // local preview layer without issuing a doomed HTTP GET.
    if (unmaterialized) {
      if (!preview?.src) setErrorKind('not-found');
      return () => {
        abort.abort();
      };
    }

    async function load() {
      try {
        const blob = await client.image(sessionId, picture.imageKey, {
          size: full ? 'full' : 'thumb',
          signal: abort.signal,
        });
        const detectedMime = blob.type.split(';', 1)[0]!.toLowerCase();
        if (!SUPPORTED_IMAGE_MIMES.has(detectedMime)) {
          throw new Error('Unsupported image format');
        }
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        const decoded = new Image();
        decoded.src = url;
        await decoded.decode();
        if (abort.signal.aborted) {
          URL.revokeObjectURL(url);
          url = '';
          return;
        }
        setMime(detectedMime);
        setSrc(url);
      } catch (err) {
        if (url) {
          URL.revokeObjectURL(url);
          url = '';
        }
        if (!abort.signal.aborted) {
          setErrorKind(classifyImageLoadError(err));
        }
      }
    }

    if (full || justSubmitted.current || !('IntersectionObserver' in window)) {
      void load();
    } else if (box.current) {
      watcher = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            watcher?.disconnect();
            void load();
          }
        },
        { rootMargin: '180px' },
      );
      watcher.observe(box.current);
    }

    return () => {
      abort.abort();
      watcher?.disconnect();
      if (url) URL.revokeObjectURL(url);
    };
  }, [client, sessionId, picture.imageKey, unmaterialized, full]);

  const nativeSrc = !errorKind && src ? src : '';
  const allowLocalFallback = shouldKeepLocalPreviewOnError(errorKind, Boolean(preview?.src));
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
        name={picture.name || '会话图片'}
        page={gallery.page}
        close={gallery.close}
      />
    );
  }

  return (
    <span ref={box} className={full ? 'turn-image-full' : 'turn-image-thumb'}>
      {displayed ? (
        <img
          ref={imgRef}
          src={displayed}
          alt={picture.name || '会话图片'}
          data-image-source={nativeSrc ? 'native' : 'local'}
          data-image-key={picture.imageKey}
          onError={nativeSrc ? () => setErrorKind('invalid-format') : undefined}
        />
      ) : (
        <span className="turn-image-status" role="status" data-image-error={errorKind ?? undefined}>
          {errorKind ? '图片不可用' : '载入图片…'}
        </span>
      )}
    </span>
  );
}

export function TurnImages({ client, sessionId, images }: TurnImagesProps) {
  const [open, setOpen] = useState<number | null>(null);
  const visible = open !== null && !!images[open];
  if (!images.length) return null;
  const index = open ?? 0;
  const item = images[index]!;
  function close() {
    setOpen(null);
  }
  return (
    <div data-pier-ui="" className="turn-images" aria-label="本轮图片" data-testid="turn-images">
      <div className="turn-image-strip">
        {images.map((image, i) => (
          <button
            type="button"
            key={image.imageKey}
            onClick={() => setOpen(i)}
            aria-label={'查看 ' + (image.name || '图片 ' + (i + 1))}
            title={image.name}
          >
            <NativeImage client={client} sessionId={sessionId} picture={image} />
          </button>
        ))}
      </div>
      <ImageLightboxDialog
        open={visible}
        title={item.name || '图片'}
        index={index}
        total={images.length}
        onNavigate={(nextIndex) => setOpen(nextIndex)}
        onClose={close}
      >
        <NativeImage
          key={item.imageKey}
          client={client}
          sessionId={sessionId}
          picture={item}
          gallery={{
            page: (delta) => setOpen((i) => stepLightboxIndex(i ?? 0, delta, images.length)),
            close,
          }}
        />
      </ImageLightboxDialog>
    </div>
  );
}
