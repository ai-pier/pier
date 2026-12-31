import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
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

export interface BeforeSendControllerDeps {
  run(
    sessionId: string,
    hook: HostSessionBeforeSendHandler,
    current: Draft,
    readyPersisted: readonly PersistedDraftAttachment[],
    isEn: boolean,
  ): Promise<{ handled: boolean }>;
  loadLatestDraft(sessionId: string): Draft;
  onInterceptingSessionsChange(sessionIds: ReadonlySet<string>): void;
  onError(message: string): void;
  onFallbackSubmit(latestDraft: Draft): void;
  formatError(error: unknown, locale: 'en' | 'zh'): string;
}

export interface BeforeSendAttemptInput {
  sessionId: string;
  hook?: HostSessionBeforeSendHandler;
  current: Draft;
  readyPersisted: readonly PersistedDraftAttachment[];
  isEn: boolean;
}

/**
 * Per-session state machine for asynchronous `onBeforeSend` interception.
 * Tracks in-flight intercepts per session ID so switching sessions never wedges
 * another composer, releases the lock before fallback dispatch, and suppresses
 * stale fallback or error callbacks after unmount or session switches.
 */
export function createBeforeSendController(deps: BeforeSendControllerDeps) {
  let activeSessionId = '';
  let mounted = true;
  let seqCounter = 0;
  const inFlightBySession = new Map<string, number>();

  function emitSessions() {
    if (mounted) deps.onInterceptingSessionsChange(new Set(inFlightBySession.keys()));
  }

  function release(sessionId: string, seq: number) {
    if (inFlightBySession.get(sessionId) === seq) {
      inFlightBySession.delete(sessionId);
      emitSessions();
    }
  }

  return {
    setActiveSession(sessionId: string) {
      activeSessionId = sessionId;
    },
    setMounted(value: boolean) {
      mounted = value;
    },
    isIntercepting(sessionId: string = activeSessionId): boolean {
      return inFlightBySession.has(sessionId);
    },
    tryIntercept({
      sessionId,
      hook,
      current,
      readyPersisted,
      isEn,
    }: BeforeSendAttemptInput): boolean {
      if (!hook) return false;
      if (inFlightBySession.has(sessionId)) return true;
      const seq = ++seqCounter;
      inFlightBySession.set(sessionId, seq);
      emitSessions();
      void Promise.resolve()
        .then(() => deps.run(sessionId, hook, current, readyPersisted, isEn))
        .then((res) => {
          release(sessionId, seq);
          if (!res.handled && mounted && activeSessionId === sessionId) {
            deps.onFallbackSubmit(deps.loadLatestDraft(sessionId));
          }
        })
        .catch((err: unknown) => {
          release(sessionId, seq);
          if (mounted && activeSessionId === sessionId) {
            deps.onError(deps.formatError(err, isEn ? 'en' : 'zh'));
          }
        });
      return true;
    },
  };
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
  const [interceptingSessions, setInterceptingSessions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const hookRef = useRef(onBeforeSend);
  hookRef.current = onBeforeSend;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onFallbackRef = useRef<((latestDraft: Draft) => void) | undefined>(undefined);
  const controllerRef = useRef<ReturnType<typeof createBeforeSendController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createBeforeSendController({
      run: (sessionId, hook, current, readyPersisted, english) =>
        runComposerBeforeSend({
          id: sessionId,
          onBeforeSend: hook,
          current,
          readyPersisted,
          isEn: english,
        }),
      loadLatestDraft: loadDraft,
      onInterceptingSessionsChange: setInterceptingSessions,
      onError: (message) => onErrorRef.current(message),
      onFallbackSubmit: (latestDraft) => onFallbackRef.current?.(latestDraft),
      formatError: problem,
    });
  }
  const controller = controllerRef.current;
  controller.setActiveSession(id);
  useEffect(() => {
    controller.setMounted(true);
    return () => controller.setMounted(false);
  }, [controller]);

  const tryIntercept = useCallback(
    (
      current: Draft,
      readyPersisted: readonly PersistedDraftAttachment[],
      onNotHandled?: (latestDraft: Draft) => void,
    ): boolean => {
      if (onNotHandled) {
        onFallbackRef.current = onNotHandled;
      }
      return controller.tryIntercept({
        sessionId: id,
        hook: hookRef.current,
        current,
        readyPersisted,
        isEn,
      });
    },
    [controller, id, isEn],
  );

  return {
    intercepting: interceptingSessions.has(id),
    isIntercepting: () => controller.isIntercepting(id),
    tryIntercept,
    onFallbackRef,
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
