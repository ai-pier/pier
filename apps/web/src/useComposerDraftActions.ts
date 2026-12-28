import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { CLEARED_REQUEST_ENVELOPE, type Draft } from './draft-schema.ts';
import type { DraftImage } from './draft-images.ts';
import { partitionSelectedFiles, type PersistedDraftAttachment } from './draft-attachments.ts';
import { useDraftAttachments } from './useDraftAttachments.ts';
import {
  applyDraftMention,
  attachDraftImages,
  removeDraftMention,
  writeComposerDraft,
} from './composer-draft.ts';
import { loadDraft, loadDraftSnapshot, problem } from './environment.ts';
import type { ActiveMentionRange } from './mention-candidates.ts';
import type { EditorHandle } from './MarkdownEditor.tsx';

export function useComposerDraftActions({
  id,
  client,
  isEn,
  acceptsImages,
  persistedAttachments,
  editorRef,
}: {
  id: string;
  client: PierClient;
  isEn: boolean;
  acceptsImages: boolean;
  persistedAttachments?: readonly PersistedDraftAttachment[];
  editorRef: React.RefObject<EditorHandle | null>;
}) {
  const attaching = useRef(false);
  const [choosing, setChoosing] = useState(false);
  const [fileError, setFileError] = useState('');

  useEffect(() => {
    setFileError('');
  }, [id]);

  const handlePersistedAttachments = useCallback(
    (nextAttachments: PersistedDraftAttachment[] | undefined) => {
      const current = loadDraft(id);
      writeComposerDraft(id, {
        ...current,
        attachments: nextAttachments,
        forkRequestId: undefined,
        ...CLEARED_REQUEST_ENVELOPE,
      });
    },
    [id],
  );

  const uploadSessionFile = useCallback(
    (file: File, signal: AbortSignal) => client.uploadSessionAttachment(id, file, { signal }),
    [client, id],
  );

  const fileAttachments = useDraftAttachments({
    scopeKey: `session:${id}`,
    initialPersisted: persistedAttachments,
    isEn,
    upload: uploadSessionFile,
    onPersistedChange: handlePersistedAttachments,
    onError: setFileError,
  });

  useEffect(() => {
    fileAttachments.syncPersisted(persistedAttachments);
  }, [persistedAttachments, fileAttachments.syncPersisted]);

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
    if (!files.length || attaching.current || locked) return;
    attaching.current = true;
    setChoosing(true);
    setFileError('');
    try {
      const { images, attachments } = partitionSelectedFiles(files, acceptsImages);
      const errors: string[] = [];
      if (images.length) {
        try {
          await attachDraftImages(id, images);
        } catch (err) {
          errors.push(problem(err, isEn ? 'en' : 'zh'));
        }
      }
      if (attachments.length) {
        try {
          fileAttachments.addFiles(attachments);
        } catch (err) {
          errors.push(problem(err, isEn ? 'en' : 'zh'));
        }
      }
      if (errors.length) {
        setFileError(errors.join(' '));
      }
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

  function removeAttachment(key: string) {
    fileAttachments.removeAttachment(key);
    setFileError('');
  }

  function retryAttachment(key: string) {
    setFileError('');
    fileAttachments.retryAttachment(key);
  }

  return {
    attaching,
    choosing,
    fileError,
    setFileError,
    attachments: fileAttachments.attachments,
    attachmentsUploading: fileAttachments.uploading,
    attachmentsHasError: fileAttachments.hasError,
    readyAttachments: fileAttachments.readyAttachments,
    readyPersistedAttachments: fileAttachments.readyPersistedAttachments,
    updateText,
    attach,
    pickMention,
    removeMention,
    removePhoto,
    removeAttachment,
    retryAttachment,
  };
}
