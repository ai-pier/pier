import { delMany, get, setMany } from 'idb-keyval';
import { replyImageLimits, type ReplyImage } from '@ai-pier/sdk';
import { getDraftAccountScope, isUnverifiedAccountScope } from './draft-scope.ts';

const EPHEMERAL_PHOTO_PREFIX = 'ephemeral-photo-';
const ephemeralImages = new Map<string, { file: File; scope: string }>();
const ephemeralImageListeners = new Set<() => void>();

function notifyEphemeralImagesChanged(): void {
  for (const listener of ephemeralImageListeners) listener();
}

export function hasEphemeralImages(scope?: string): boolean {
  if (scope === undefined) return ephemeralImages.size > 0;
  for (const entry of ephemeralImages.values()) {
    if (entry.scope === scope) return true;
  }
  return false;
}

export function clearEphemeralImages(scope?: string): void {
  if (!ephemeralImages.size) return;
  let removed = false;
  if (scope === undefined) {
    ephemeralImages.clear();
    removed = true;
  } else {
    for (const [key, entry] of ephemeralImages) {
      if (entry.scope === scope) {
        ephemeralImages.delete(key);
        removed = true;
      }
    }
  }
  if (removed) notifyEphemeralImagesChanged();
}

export function subscribeEphemeralImages(listener: () => void): () => void {
  ephemeralImageListeners.add(listener);
  return () => {
    ephemeralImageListeners.delete(listener);
  };
}

export interface DraftImage {
  key: string;
  name: string;
  size: number;
}
const supported: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
export const acceptImages = [...supported].join(',');

export function validateImages(existing: readonly DraftImage[], files: readonly File[]) {
  if (files.some((f) => !supported.has(f.type)))
    throw new Error('请选择 PNG、JPEG、WebP 或 GIF 图片。');
  if (existing.length + files.length > replyImageLimits.count)
    throw new Error('一次最多发送 ' + replyImageLimits.count + ' 张图片。');
  if (files.some((f) => !f.size || f.size > replyImageLimits.bytesPerImage))
    throw new Error(
      '每张图片须大于 0 且不超过 ' + replyImageLimits.bytesPerImage / 1048576 + ' MiB。',
    );
  if ([...existing, ...files].reduce((s, f) => s + f.size, 0) > replyImageLimits.totalBytes)
    throw new Error('图片合计最多 ' + replyImageLimits.totalBytes / 1048576 + ' MiB。');
}
export async function storeImages(files: readonly File[]): Promise<DraftImage[]> {
  if (isUnverifiedAccountScope()) {
    const scope = getDraftAccountScope();
    const images = files.map((f) => ({
      key: EPHEMERAL_PHOTO_PREFIX + crypto.randomUUID(),
      name: f.name,
      size: f.size,
    }));
    for (let i = 0; i < images.length; i++) {
      ephemeralImages.set(images[i]!.key, { file: files[i]!, scope });
    }
    if (images.length) notifyEphemeralImagesChanged();
    return images;
  }
  const images = files.map((f) => ({
    key: 'photo-' + crypto.randomUUID(),
    name: f.name,
    size: f.size,
  }));
  await setMany(images.map((ref, i) => [ref.key, files[i]]));
  return images;
}
export async function loadImage(ref: DraftImage): Promise<File> {
  const inMemory = ephemeralImages.get(ref.key);
  if (inMemory && inMemory.scope === getDraftAccountScope()) return inMemory.file;
  if (ref.key.startsWith(EPHEMERAL_PHOTO_PREFIX) || isUnverifiedAccountScope()) {
    throw new Error('浏览器已清除图片草稿，请重新选择 ' + ref.name + '。');
  }
  const photo = await get<File>(ref.key);
  if (!photo) throw new Error('浏览器已清除图片草稿，请重新选择 ' + ref.name + '。');
  return photo;
}
export function discardImages(images: readonly DraftImage[]): Promise<void> {
  if (!images.length) return Promise.resolve();
  let removedEphemeral = false;
  const persistedKeys: string[] = [];
  for (const ref of images) {
    if (ephemeralImages.delete(ref.key)) {
      removedEphemeral = true;
    } else if (!ref.key.startsWith(EPHEMERAL_PHOTO_PREFIX)) {
      persistedKeys.push(ref.key);
    }
  }
  if (removedEphemeral) notifyEphemeralImagesChanged();
  if (!persistedKeys.length || isUnverifiedAccountScope() || typeof indexedDB === 'undefined') {
    return Promise.resolve();
  }
  return delMany(persistedKeys);
}
async function encodeImage(ref: DraftImage): Promise<ReplyImage> {
  const blob = await loadImage(ref);
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
  return {
    mediaType: blob.type as ReplyImage['mediaType'],
    data: dataUrl.slice(dataUrl.indexOf(',') + 1),
  };
}

export function encodeImages(images: readonly DraftImage[]) {
  return Promise.all(images.map(encodeImage));
}

export function draftImageOptions(ref: DraftImage) {
  return {
    queryKey: ['draft-image', ref.key],
    queryFn: () => encodeImage(ref),
    staleTime: Infinity,
    retry: false,
  };
}

export function draftImageUrl(image: ReplyImage) {
  return `data:${image.mediaType};base64,${image.data}`;
}
