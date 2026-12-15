import { useEffect, useRef, useState } from 'react';
import { ImageViewport } from './ImageViewport.tsx';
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
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = open !== null && !!images[open];
  useEffect(() => {
    if (visible && !dialog.current?.open) dialog.current?.showModal();
  }, [visible]);
  if (!images.length) return null;
  const index = open ?? 0;
  const item = images[index];
  function close() {
    dialog.current?.close();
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
      {visible && (
        <dialog
          className="turn-image-dialog"
          ref={dialog}
          aria-label="图片预览"
          onClose={() => setOpen(null)}
          onClick={(e) => {
            if (e.target === dialog.current) close();
          }}
          onCancel={(e) => {
            e.preventDefault();
            e.stopPropagation();
            close();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              close();
              return;
            }
            if (e.key === 'ArrowLeft' && index > 0) {
              e.preventDefault();
              setOpen(index - 1);
            }
            if (e.key === 'ArrowRight' && index < images.length - 1) {
              e.preventDefault();
              setOpen(index + 1);
            }
          }}
        >
          <div className="turn-image-panel">
            <div className="turn-image-bar">
              <strong>{item.name || '图片'}</strong>
              <span>
                {index + 1} / {images.length}
              </span>
              <button type="button" onClick={close} aria-label="关闭图片预览" autoFocus>
                关闭
              </button>
            </div>
            <NativeImage
              key={item.imageKey}
              client={client}
              sessionId={sessionId}
              picture={item}
              gallery={{
                page: (delta) =>
                  setOpen((i) => Math.min(images.length - 1, Math.max(0, (i ?? 0) + delta))),
                close,
              }}
            />
            {images.length > 1 && (
              <div className="turn-image-nav">
                <button type="button" disabled={index === 0} onClick={() => setOpen(index - 1)}>
                  上一张
                </button>
                <button
                  type="button"
                  disabled={index === images.length - 1}
                  onClick={() => setOpen(index + 1)}
                >
                  下一张
                </button>
              </div>
            )}
          </div>
        </dialog>
      )}
    </div>
  );
}
