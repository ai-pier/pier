import { useQuery } from '@tanstack/react-query';
import { draftImageOptions, draftImageUrl, type DraftImage } from './draft-images.ts';

export function DraftPhoto({
  image,
  disabled,
  remove,
  removable = true,
}: {
  image: DraftImage;
  disabled: boolean;
  remove(): void;
  removable?: boolean;
}) {
  const photo = useQuery(draftImageOptions(image));
  return (
    <div className="draft-photo">
      {photo.data && <img src={draftImageUrl(photo.data)} alt={image.name} />}
      {photo.error && <small role="alert">{photo.error.message}</small>}
      {removable && (
        <button
          type="button"
          aria-label={'移除 ' + image.name}
          title="移除图片"
          disabled={disabled}
          onClick={remove}
        >
          ×
        </button>
      )}
    </div>
  );
}
