import { useEffect, useMemo, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { ImageLightbox, type ImageLightboxItem } from '@ai-pier/react';
import { draftImageOptions, draftImageUrl, type DraftImage } from './draft-images.ts';
import { useLocale } from './i18n.tsx';

export function DraftPhoto({
  image,
  disabled,
  remove,
  removable = true,
  onPreview,
}: {
  image: DraftImage;
  disabled: boolean;
  remove(): void;
  removable?: boolean;
  onPreview?: () => void;
}) {
  const { isEn } = useLocale();
  const photo = useQuery(draftImageOptions(image));
  const previewSrc = photo.data ? draftImageUrl(photo.data) : undefined;
  return (
    <div className="draft-photo">
      {previewSrc ? (
        onPreview ? (
          <button
            type="button"
            className="draft-photo-preview"
            aria-label={isEn ? `Preview ${image.name}` : `查看 ${image.name}`}
            title={isEn ? `Click to zoom: ${image.name}` : `点击放大查看 ${image.name}`}
            onClick={onPreview}
          >
            <img src={previewSrc} alt={image.name} />
          </button>
        ) : (
          <img src={previewSrc} alt={image.name} />
        )
      ) : null}
      {photo.error && <small role="alert">{photo.error.message}</small>}
      {removable && (
        <button
          type="button"
          className="draft-photo-remove"
          aria-label={isEn ? `Remove ${image.name}` : `移除 ${image.name}`}
          title={isEn ? 'Remove image' : '移除图片'}
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation();
            remove();
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

export function DraftPhotoStrip({
  images,
  className = 'draft-photos',
  variant = 'tile',
  disabled = false,
  removable = true,
  onRemove,
}: {
  images: readonly DraftImage[];
  className?: string;
  variant?: 'tile' | 'chip';
  disabled?: boolean;
  removable?: boolean;
  onRemove?: (photo: DraftImage) => void;
}) {
  const { locale, isEn } = useLocale();
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const queries = useQueries({
    queries: images.map((image) => draftImageOptions(image)),
  });

  useEffect(() => {
    setPreviewIndex((current) => {
      if (current === null) return null;
      if (images.length === 0) return null;
      return current >= images.length ? images.length - 1 : current;
    });
  }, [images.length]);

  const lightboxItems = useMemo<ImageLightboxItem[]>(
    () =>
      images.map((image, i) => {
        const result = queries[i];
        return {
          key: image.key,
          src: result?.data ? draftImageUrl(result.data) : undefined,
          mime: result?.data?.mediaType,
          name: image.name,
          error: result?.error instanceof Error ? result.error.message : undefined,
        };
      }),
    [images, queries],
  );

  if (!images.length) return null;

  return (
    <>
      {variant === 'chip' ? (
        <ul className={className}>
          {images.map((photo, i) => {
            const result = queries[i];
            const previewSrc = result?.data ? draftImageUrl(result.data) : undefined;
            return (
              <li key={photo.key}>
                <button
                  type="button"
                  className="new-session-photo-preview"
                  aria-label={isEn ? `Preview ${photo.name}` : `查看 ${photo.name}`}
                  title={isEn ? `Click to zoom: ${photo.name}` : `点击放大查看 ${photo.name}`}
                  onClick={() => setPreviewIndex(i)}
                >
                  {previewSrc && <img src={previewSrc} alt={photo.name} />}
                  <span className="new-session-photo-name">{photo.name}</span>
                </button>
                {removable && onRemove && (
                  <button
                    type="button"
                    className="new-session-photo-remove"
                    disabled={disabled}
                    aria-label={isEn ? `Remove ${photo.name}` : `移除 ${photo.name}`}
                    title={isEn ? 'Remove image' : '移除图片'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(photo);
                    }}
                  >
                    ×
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className={className}>
          {images.map((photo, i) => (
            <DraftPhoto
              key={photo.key}
              image={photo}
              disabled={disabled}
              removable={removable}
              remove={() => onRemove?.(photo)}
              onPreview={() => setPreviewIndex(i)}
            />
          ))}
        </div>
      )}
      <ImageLightbox
        images={lightboxItems}
        index={previewIndex}
        onIndexChange={setPreviewIndex}
        onClose={() => setPreviewIndex(null)}
        locale={locale}
      />
    </>
  );
}
