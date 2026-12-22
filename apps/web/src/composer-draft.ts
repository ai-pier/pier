import type { Session, SessionMention } from '@ai-pier/core';
import { sessionMentionLimits } from '@ai-pier/core';
import type { PierComposerContextImage, PierComposerContextPayload } from '@ai-pier/core/plugin';
import { discardImages, storeImages, validateImages, type DraftImage } from './draft-images.ts';
import {
  DRAFT_PREFIX,
  getDraftStorageNamespace,
  loadDraft,
  readToken,
  type Draft,
} from './environment.ts';
import {
  combineDraftText,
  composerFocusEvent,
  draftEvent,
  MAX_CONTEXT_TEXT_LENGTH,
  writeComposerDraft,
} from './draft-events.ts';
import type { ActiveMentionRange } from './mention-candidates.ts';
import { insertMentionIntoText, sessionToMention } from './mention-text.ts';

export {
  combineDraftText,
  composerFocusEvent,
  draftEvent,
  MAX_CONTEXT_TEXT_LENGTH,
  writeComposerDraft,
} from './draft-events.ts';

const supportedImageMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const dataUrlPattern = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;

let storageListeners = 0;
let pendingFocusSessionId: string | undefined;

export function hasUnconfirmedComposerSend(sessionId: string): boolean {
  const id = sessionId.trim();
  if (!id) return false;
  const draft = loadDraft(id);
  return Boolean(draft.requestId || draft.failedSend);
}

/**
 * Request focus on a session's composer reliably even if the target view is
 * mounting or emerging from `<Activity mode="hidden">`.
 */
export function requestComposerFocus(sessionId: string): void {
  const id = sessionId.trim();
  if (!id) return;
  pendingFocusSessionId = id;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(composerFocusEvent, { detail: { sessionId: id } }));
  }
}

function onWindowStorage(event: StorageEvent) {
  if (event.key !== null && !event.key.startsWith(DRAFT_PREFIX)) return;
  window.dispatchEvent(new Event(draftEvent));
}

export function subscribeComposerDraft(listener: () => void) {
  if (storageListeners === 0) {
    window.addEventListener('storage', onWindowStorage);
  }
  storageListeners += 1;
  window.addEventListener(draftEvent, listener);
  return () => {
    window.removeEventListener(draftEvent, listener);
    storageListeners = Math.max(0, storageListeners - 1);
    if (storageListeners === 0) {
      window.removeEventListener('storage', onWindowStorage);
    }
  };
}

export async function attachDraftImages(id: string, files: readonly File[]): Promise<void> {
  const initialCredential = readToken();
  const initialNamespace = getDraftStorageNamespace();
  validateImages(loadDraft(id).images ?? [], files);
  const added = await storeImages(files);
  if (readToken() !== initialCredential || getDraftStorageNamespace() !== initialNamespace) {
    await discardImages(added);
    return;
  }
  const current = loadDraft(id);
  try {
    writeComposerDraft(id, {
      ...current,
      images: [...(current.images ?? []), ...added],
      requestId: undefined,
      requestSettings: undefined,
      requestDelivery: undefined,
      failedSend: undefined,
    });
  } catch (err) {
    await discardImages(added);
    throw err;
  }
}

export function applyDraftMention(
  id: string,
  target: Session,
  mentionRange: ActiveMentionRange | null,
  caret: number,
): number {
  const current = loadDraft(id);
  const { nextText, nextCaret } = insertMentionIntoText(
    current.text,
    mentionRange,
    caret,
    target.title || target.id,
  );
  const existing = current.mentions ?? [];
  const nextMentions = existing.some((m) => m.sessionId === target.id)
    ? existing
    : [...existing, sessionToMention(target)].slice(0, sessionMentionLimits.count);
  writeComposerDraft(id, {
    ...current,
    text: nextText,
    mentions: nextMentions,
    requestId: undefined,
    requestSettings: undefined,
    requestDelivery: undefined,
    failedSend: undefined,
  });
  return nextCaret;
}

export function removeDraftMention(id: string, targetSessionId: string): void {
  const current = loadDraft(id);
  const next = (current.mentions ?? []).filter((m) => m.sessionId !== targetSessionId);
  writeComposerDraft(id, {
    ...current,
    mentions: next.length ? next : undefined,
    requestId: undefined,
    requestSettings: undefined,
    requestDelivery: undefined,
    failedSend: undefined,
  });
}

export function subscribeComposerFocus(
  id: string,
  getEditor: () => {
    getElement(): HTMLElement | null;
    focus(): void;
    getValue(): string;
    setCaret(pos: number): void;
    scrollToBottom(): void;
  } | null,
): () => void {
  let cancelled = false;
  const tryFocus = (attemptsRemaining: number) => {
    if (cancelled) return;
    const editor = getEditor();
    const el = editor?.getElement();
    const visible = Boolean(el && el.isConnected && el.getClientRects().length > 0);
    if (!editor || !el || !visible) {
      if (attemptsRemaining > 0 && pendingFocusSessionId === id) {
        requestAnimationFrame(() => tryFocus(attemptsRemaining - 1));
      }
      return;
    }
    if (
      el instanceof HTMLTextAreaElement ? el.disabled : el.getAttribute('aria-disabled') === 'true'
    ) {
      if (pendingFocusSessionId === id) pendingFocusSessionId = undefined;
      return;
    }
    if (pendingFocusSessionId === id) pendingFocusSessionId = undefined;
    // Never steal focus or collapse an active transcript text selection that the
    // user started before this delayed animation frame fired.
    const activeSelection = typeof window !== 'undefined' ? window.getSelection() : null;
    if (
      activeSelection &&
      !activeSelection.isCollapsed &&
      activeSelection.toString().trim().length > 0 &&
      activeSelection.anchorNode &&
      !el.contains(activeSelection.anchorNode)
    ) {
      return;
    }
    editor.focus();
    editor.setCaret(editor.getValue().length);
    editor.scrollToBottom();
  };

  const onFocusRequest = (event: Event) => {
    const targetId = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
    if (targetId && targetId !== id) return;
    requestAnimationFrame(() => tryFocus(12));
  };
  window.addEventListener(composerFocusEvent, onFocusRequest);
  if (pendingFocusSessionId === id) {
    requestAnimationFrame(() => tryFocus(12));
  }
  return () => {
    cancelled = true;
    window.removeEventListener(composerFocusEvent, onFocusRequest);
  };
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
        requestDelivery: undefined,
        failedSend: undefined,
      });
    }
  } catch (err) {
    if (addedImages.length) await discardImages(addedImages);
    throw err;
  }

  if (payload.focus !== false) {
    requestComposerFocus(id);
  }
}

/**
 * Append forwarded message text and an optional source-session mention anchor
 * into a target session's local draft without ever auto-sending.
 */
export function appendForwardDraft(
  sessionId: string,
  options: { text: string; mention?: SessionMention; focus?: boolean },
): void {
  const id = sessionId.trim();
  if (!id) throw new Error('未选择目标会话，无法写入转发草稿。');
  const text = options.text.trim();
  if (!text) return;
  if (text.length > MAX_CONTEXT_TEXT_LENGTH) {
    throw new Error('转发草稿内容超过长度限制。');
  }
  const latest = loadDraft(id);
  const nextText = combineDraftText(latest.text, text);
  const existingMentions = latest.mentions ?? [];
  const nextMentions =
    options.mention && !existingMentions.some((m) => m.sessionId === options.mention!.sessionId)
      ? [...existingMentions, options.mention].slice(0, sessionMentionLimits.count)
      : existingMentions;
  writeComposerDraft(id, {
    ...latest,
    text: nextText,
    ...(nextMentions.length ? { mentions: nextMentions } : {}),
    requestId: undefined,
    requestSettings: undefined,
    requestDelivery: undefined,
    failedSend: undefined,
  });
  if (options.focus) {
    requestComposerFocus(id);
  }
}
