import { useEffect, useRef, useState } from 'react';
import { CLEARED_REQUEST_ENVELOPE, type Draft } from './draft-schema.ts';
import type { DraftImage } from './draft-images.ts';
import { attachDraftImages, applyDraftMention, removeDraftMention } from './composer-draft.ts';
import { loadDraft, loadDraftSnapshot, problem } from './environment.ts';
import { writeComposerDraft } from './composer-draft.ts';
import type { ActiveMentionRange } from './mention-candidates.ts';
import type { EditorHandle } from './MarkdownEditor.tsx';
import type { Session } from '@ai-pier/core';

export function useComposerDraftActions({
  id,
  acceptsImages,
  editorRef,
}: {
  id: string;
  acceptsImages: boolean;
  editorRef: React.RefObject<EditorHandle | null>;
}) {
  const attaching = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [fileError, setFileError] = useState('');

  useEffect(() => {
    setFileError('');
  }, [id]);

  function updateText(text: string) {
    try {
      writeComposerDraft(
        id,
        {
          ...loadDraftSnapshot(id),
          text,
          forkRequestId: undefined,
          ...CLEARED_REQUEST_ENVELOPE,
        },
        { deferPersist: true },
      );
      setFileError((prev) => (prev ? '' : prev));
    } catch (err) {
      setFileError(problem(err));
      throw err;
    }
  }

  async function attach(files: File[], locked: boolean) {
    if (!files.length || attaching.current || !acceptsImages || locked) return;
    attaching.current = true;
    setChoosing(true);
    setFileError('');
    try {
      await attachDraftImages(id, files);
    } catch (err) {
      setFileError(problem(err));
    } finally {
      attaching.current = false;
      setChoosing(false);
    }
  }

  function pickMention(target: Session, mentionRange: ActiveMentionRange | null) {
    const caret = editorRef.current?.getCaret() ?? loadDraft(id).text.length;
    const nextCaret = applyDraftMention(id, target, mentionRange, caret);
    editorRef.current?.queueCaret(nextCaret);
    editorRef.current?.focus();
  }

  function removeMention(targetSessionId: string) {
    removeDraftMention(id, targetSessionId);
  }

  function removePhoto(draft: Draft, photo: DraftImage, discard: (imgs: DraftImage[]) => unknown) {
    const nextImages = draft.images?.filter((i) => i.key !== photo.key);
    writeComposerDraft(id, {
      ...draft,
      images: nextImages?.length ? nextImages : undefined,
      forkRequestId: undefined,
      ...CLEARED_REQUEST_ENVELOPE,
    });
    void discard([photo]);
    setFileError('');
  }

  return {
    attaching,
    choosing,
    fileError,
    setFileError,
    updateText,
    attach,
    pickMention,
    removeMention,
    removePhoto,
  };
}
