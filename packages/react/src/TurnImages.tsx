import { useEffect, useRef, useState } from 'react';
import { ImageLightboxDialog } from './ImageLightbox.tsx';
import { ImageViewport } from './ImageViewport.tsx';
import { stepLightboxIndex } from './image-lightbox-helpers.ts';
import type { PierImageLoader, TurnImage } from './image-loader.ts';

export interface TurnImagesProps {
  client: PierImageLoader;
  sessionId: string;
  images: readonly TurnImage[];
}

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
  const [src, setSrc] = useState('');
  const [error, setError] = useState(false);
  const preview = full ? undefined : picture.preview;
  const justSubmitted = useRef(!!preview);
  useEffect(() => {
    const abort = new AbortController();
    let url = '';
    let watcher: IntersectionObserver | undefined;
    setSrc('');
    setError(false);
    async function load() {
      try {
        const blob = await client.image(sessionId, picture.imageKey, {
          size: full ? 'full' : 'thumb',
          signal: abort.signal,
        });
        const mime = blob.type.split(';', 1)[0].toLowerCase();
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'].includes(mime))
          throw new Error('Unsupported image format');
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        const decoded = new Image();
        decoded.src = url;
        await decoded.decode();
        if (abort.signal.aborted) return;
        setMime(mime);
        setSrc(url);
      } catch {
        if (!abort.signal.aborted) setError(true);
      }
    }
    if (full || justSubmitted.current || !('IntersectionObserver' in window)) void load();
    else if (box.current) {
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
  }, [client, sessionId, picture.imageKey, full]);
  const nativeSrc = !error && src;
  useEffect(() => {
    if (nativeSrc) preview?.onNativeReady?.();
  }, [nativeSrc, preview]);
  const displayed = nativeSrc || preview?.src;
  if (gallery && src)
    return (
      <ImageViewport
        src={src}
        mime={mime}
        name={picture.name || '会话图片'}
        page={gallery.page}
        close={gallery.close}
      />
    );
  return (
    <span ref={box} className={full ? 'turn-image-full' : 'turn-image-thumb'}>
      {displayed ? (
        <img
          src={displayed}
          alt={picture.name || '会话图片'}
          data-image-source={nativeSrc ? 'native' : 'local'}
          onError={nativeSrc ? () => setError(true) : undefined}
        />
      ) : (
        <span className="turn-image-status" role="status">
          {error ? '图片不可用' : '载入图片…'}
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
  const item = images[index];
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
