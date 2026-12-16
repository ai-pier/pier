import type { PierComposerContextImage, PierComposerContextPayload } from '@ai-pier/core/plugin';
import { discardImages, storeImages, validateImages, type DraftImage } from './draft-images.ts';
import { loadDraft, saveDraft, type Draft } from './environment.ts';

export const draftEvent = 'pier-draft';
export const composerFocusEvent = 'pier-composer-focus';

const MAX_CONTEXT_TEXT_LENGTH = 64_000;
const supportedImageMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const dataUrlPattern = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;

export function subscribeComposerDraft(listener: () => void) {
  window.addEventListener(draftEvent, listener);
  return () => window.removeEventListener(draftEvent, listener);
}

export function writeComposerDraft(id: string, draft: Draft) {
  saveDraft(id, draft);
  window.dispatchEvent(new Event(draftEvent));
}

function decodeContextImage(image: PierComposerContextImage, index: number): File {
  if (!image || typeof image !== 'object' || typeof image.dataUrl !== 'string') {
    throw new Error('草稿图片必须提供有效的 dataUrl。');
  }
  const match = dataUrlPattern.exec(image.dataUrl.trim());
  if (!match) {
    throw new Error('草稿图片 dataUrl 必须是合法的 base64 图片数据。');
  }
  const dataMime = match[1].toLowerCase();
  const declaredMime =
    typeof image.mimeType === 'string' && image.mimeType.trim()
      ? image.mimeType.trim().toLowerCase()
      : dataMime;
  if (declaredMime !== dataMime || !supportedImageMimes.has(declaredMime)) {
    throw new Error('草稿图片仅支持 PNG、JPEG、WebP 或 GIF 格式。');
  }
  const binary = atob(match[2].replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const safeName =
    typeof image.name === 'string' && image.name.trim()
      ? image.name.trim().slice(0, 128)
      : `attachment-${index + 1}.${declaredMime.split('/')[1] || 'png'}`;
  return new File([bytes], safeName, { type: declaredMime });
}

function combineDraftText(existing: string, addition: string): string {
  if (!addition) return existing;
  if (!existing) return addition;
  if (existing.endsWith('\n\n')) return existing + addition;
  if (existing.endsWith('\n')) return existing + '\n' + addition;
  return existing + '\n\n' + addition;
}

/**
 * Safely append draft text/markdown and/or draft image attachments to a session's Composer.
 * Strictly updates the local draft and optionally focuses the input — NEVER auto-sends.
 */
export async function appendComposerDraft(
  sessionId: string,
  payload: PierComposerContextPayload,
): Promise<void> {
  const id = sessionId.trim();
  if (!id) throw new Error('未选择目标会话，无法追加草稿上下文。');
  if (!payload || typeof payload !== 'object') {
    throw new Error('草稿上下文负载无效。');
  }

  const textParts: string[] = [];
  if (typeof payload.text === 'string' && payload.text.length > 0) {
    textParts.push(payload.text);
  }
  if (typeof payload.markdown === 'string' && payload.markdown.length > 0) {
    textParts.push(payload.markdown);
  }
  const addition = textParts.join('\n\n');
  if (addition.length > MAX_CONTEXT_TEXT_LENGTH) {
    throw new Error('追加的草稿内容超过长度限制。');
  }

  let addedImages: DraftImage[] = [];
  if (payload.images?.length) {
    const files = payload.images.map((item, idx) => decodeContextImage(item, idx));
    const currentBeforeStore = loadDraft(id);
    validateImages(currentBeforeStore.images ?? [], files);
    addedImages = await storeImages(files);
  }

  try {
    const latest = loadDraft(id);
    const nextText = combineDraftText(latest.text, addition);
    const nextImages = addedImages.length
      ? [...(latest.images ?? []), ...addedImages]
      : latest.images;
    if (addition || addedImages.length) {
      writeComposerDraft(id, {
        ...latest,
        text: nextText,
        ...(nextImages?.length ? { images: nextImages } : {}),
        requestId: undefined,
        requestSettings: undefined,
      });
    }
  } catch (err) {
    if (addedImages.length) await discardImages(addedImages);
    throw err;
  }

  if (payload.focus !== false) {
    window.dispatchEvent(new CustomEvent(composerFocusEvent, { detail: { sessionId: id } }));
  }
}
