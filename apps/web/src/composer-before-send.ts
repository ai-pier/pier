import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { appendAttachmentsToText } from '@ai-pier/core';
import type {
  HostSessionBeforeSendHandler,
  HostSessionBeforeSendImage,
} from '@ai-pier/core/plugin';
import { writeComposerDraft } from './composer-draft.ts';
import type { PersistedDraftAttachment } from './draft-attachments.ts';
import { discardImages, draftImageUrl, encodeImages } from './draft-images.ts';
import { CLEARED_REQUEST_ENVELOPE, type Draft } from './draft-schema.ts';
import { loadDraft, problem } from './environment.ts';
import type { EditorHandle } from './MarkdownEditor.tsx';

export interface ComposerBeforeSendParams {
  id: string;
  onBeforeSend: HostSessionBeforeSendHandler;
  current: Draft;
  readyPersisted: readonly PersistedDraftAttachment[];
  isEn: boolean;
}

/**
 * Invokes a host-session `onBeforeSend` intercept hook with full text, attachments,
 * and encoded draft images. When the hook returns `{ handled: true }`, consumes and
 * clears only the submitted draft content while preserving settings and any concurrent
 * user edits made while awaiting the hook.
 */
export async function runComposerBeforeSend({
  id,
  onBeforeSend,
  current,
  readyPersisted,
  isEn,
}: ComposerBeforeSendParams): Promise<{ handled: boolean }> {
  const text = appendAttachmentsToText(current.text, readyPersisted, isEn ? 'en' : 'zh');
  let images: HostSessionBeforeSendImage[] | undefined;
  if (current.images?.length) {
    const encoded = await encodeImages(current.images);
    images = encoded.map((img, index) => {
      const ref = current.images![index];
      return {
        ...(ref?.key ? { id: ref.key } : {}),
        ...(ref?.name ? { name: ref.name } : {}),
        mimeType: img.mediaType,
        dataUrl: draftImageUrl(img),
      };
    });
  }

  const result = await onBeforeSend({
    text,
    ...(images?.length ? { images } : {}),
  });

  if (!result?.handled) {
    return { handled: false };
  }

  const latest = loadDraft(id);
  const consumedImageKeys = new Set((current.images ?? []).map((img) => img.key));
  const remainingImages = latest.images?.filter((img) => !consumedImageKeys.has(img.key));
  const consumedAttachmentIds = new Set(readyPersisted.map((att) => att.id));
  const remainingAttachments = latest.attachments?.filter(
    (att) => !consumedAttachmentIds.has(att.id),
  );
  writeComposerDraft(id, {
    ...latest,
    text: latest.text === current.text ? '' : latest.text,
    images: remainingImages?.length ? remainingImages : undefined,
    attachments: remainingAttachments?.length ? remainingAttachments : undefined,
    mentions: undefined,
    forkRequestId: undefined,
    ...CLEARED_REQUEST_ENVELOPE,
  });
  if (current.images?.length) {
    void discardImages(current.images);
  }
  return { handled: true };
}

export function useComposerBeforeSend({
  id,
  onBeforeSend,
  isEn,
  onError,
}: {
  id: string;
  onBeforeSend?: HostSessionBeforeSendHandler;
  isEn: boolean;
  onError(message: string): void;
}) {
  const [intercepting, setIntercepting] = useState(false);
  const interceptingRef = useRef(false);
  const hookRef = useRef(onBeforeSend);
  hookRef.current = onBeforeSend;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const tryIntercept = useCallback(
    (
      current: Draft,
      readyPersisted: readonly PersistedDraftAttachment[],
      onNotHandled: (latestDraft: Draft) => void,
    ): boolean => {
      const hook = hookRef.current;
      if (!hook) return false;
      interceptingRef.current = true;
      setIntercepting(true);
      void runComposerBeforeSend({ id, onBeforeSend: hook, current, readyPersisted, isEn })
        .then((res) => {
          if (!res.handled) onNotHandled(loadDraft(id));
        })
        .catch((err: unknown) => {
          onErrorRef.current(problem(err, isEn ? 'en' : 'zh'));
        })
        .finally(() => {
          interceptingRef.current = false;
          setIntercepting(false);
        });
      return true;
    },
    [id, isEn],
  );

  return {
    intercepting,
    isIntercepting: () => interceptingRef.current,
    tryIntercept,
  };
}

export function useRegisterComposerFocus(
  registerFocusComposer: ((fn: (() => void) | null) => void) | undefined,
  editorRef: RefObject<EditorHandle | null>,
): void {
  useLayoutEffect(() => {
    if (!registerFocusComposer) return;
    registerFocusComposer(() => {
      const editor = editorRef.current;
      const el = editor?.getElement();
      if (!editor || !el || !el.isConnected || el.getClientRects().length === 0) return;
      editor.focus();
      editor.setCaret(editor.getValue().length);
      editor.scrollToBottom();
    });
    return () => registerFocusComposer(null);
  }, [registerFocusComposer, editorRef]);
}
