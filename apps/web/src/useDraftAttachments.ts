import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UploadedAttachment } from '@ai-pier/core';
import {
  toDraftAttachments,
  toPersistedDraftAttachments,
  validateDraftAttachments,
  type DraftAttachment,
  type PersistedDraftAttachment,
} from './draft-attachments.ts';
import { problem } from './environment.ts';

interface AttachmentFileRecord {
  file: File;
  controller?: AbortController;
}

interface ScopedAttachmentState {
  scopeKey: string;
  items: DraftAttachment[];
}

export interface UseDraftAttachmentsOptions {
  scopeKey: string;
  initialPersisted?: readonly PersistedDraftAttachment[];
  isEn: boolean;
  upload: (file: File, signal: AbortSignal) => Promise<UploadedAttachment>;
  onPersistedChange?: (persisted: PersistedDraftAttachment[] | undefined) => void;
  onError?: (message: string) => void;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === 'AbortError' || candidate.code === 'upload_aborted';
}

export function useDraftAttachments({
  scopeKey,
  initialPersisted,
  isEn,
  upload,
  onPersistedChange,
  onError,
}: UseDraftAttachmentsOptions) {
  const [scopedState, setScopedState] = useState<ScopedAttachmentState>(() => ({
    scopeKey,
    items: toDraftAttachments(initialPersisted),
  }));

  // Synchronously derive the active items for the current scopeKey so a scope
  // switch (e.g. remote device -> local) NEVER leaks even one frame of stale
  // attachments into persistence effects or submit handlers.
  const scopeMatched = scopedState.scopeKey === scopeKey;
  const attachments = useMemo(
    () => (scopeMatched ? scopedState.items : toDraftAttachments(initialPersisted)),
    [scopeMatched, scopedState.items, initialPersisted],
  );

  const scopeRef = useRef(scopeKey);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const recordsRef = useRef(new Map<string, AttachmentFileRecord>());
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  const onPersistedChangeRef = useRef(onPersistedChange);
  onPersistedChangeRef.current = onPersistedChange;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const cancelAllInflight = useCallback(() => {
    for (const record of recordsRef.current.values()) {
      record.controller?.abort();
    }
    recordsRef.current.clear();
  }, []);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    cancelAllInflight();
    const nextItems = toDraftAttachments(initialPersisted);
    attachmentsRef.current = nextItems;
    setScopedState({ scopeKey, items: nextItems });
  }, [scopeKey, initialPersisted, cancelAllInflight]);

  useEffect(() => cancelAllInflight, [cancelAllInflight]);

  const applyUpdate = useCallback(
    (updater: (prev: DraftAttachment[]) => DraftAttachment[], notifyPersisted = true) => {
      const currentScope = scopeRef.current;
      const next = updater(attachmentsRef.current);
      attachmentsRef.current = next;
      setScopedState({ scopeKey: currentScope, items: next });
      if (notifyPersisted) {
        onPersistedChangeRef.current?.(toPersistedDraftAttachments(next));
      }
    },
    [],
  );

  const startUpload = useCallback(
    (key: string, file: File, expectedScope: string) => {
      const controller = new AbortController();
      recordsRef.current.set(key, { file, controller });
      void uploadRef
        .current(file, controller.signal)
        .then((uploaded) => {
          if (scopeRef.current !== expectedScope) return;
          const record = recordsRef.current.get(key);
          if (!record || record.controller !== controller) return;
          recordsRef.current.delete(key);
          applyUpdate((prev) =>
            prev.map((item) =>
              item.key === key
                ? {
                    ...item,
                    name: uploaded.name,
                    size: uploaded.size,
                    mediaType: uploaded.mediaType,
                    status: 'ready',
                    uploaded,
                    error: undefined,
                  }
                : item,
            ),
          );
        })
        .catch((err: unknown) => {
          if (scopeRef.current !== expectedScope) return;
          const record = recordsRef.current.get(key);
          if (!record || record.controller !== controller) return;
          if (controller.signal.aborted || isAbortError(err)) return;
          record.controller = undefined;
          const msg = problem(err, isEn ? 'en' : 'zh');
          applyUpdate(
            (prev) =>
              prev.map((item) =>
                item.key === key ? { ...item, status: 'error', error: msg } : item,
              ),
            false,
          );
          onErrorRef.current?.(msg);
        });
    },
    [applyUpdate, isEn],
  );

  const addFiles = useCallback(
    (files: readonly File[]) => {
      if (!files.length) return;
      validateDraftAttachments(attachmentsRef.current.length, files, isEn);
      const currentScope = scopeRef.current;
      const created: Array<{ item: DraftAttachment; file: File }> = files.map((file) => ({
        file,
        item: {
          key: 'att-' + crypto.randomUUID(),
          name: file.name || 'attachment',
          size: file.size,
          mediaType: file.type || 'application/octet-stream',
          status: 'uploading',
        },
      }));
      applyUpdate((prev) => [...prev, ...created.map((entry) => entry.item)], false);
      for (const entry of created) {
        startUpload(entry.item.key, entry.file, currentScope);
      }
    },
    [applyUpdate, isEn, startUpload],
  );

  const removeAttachment = useCallback(
    (key: string) => {
      const record = recordsRef.current.get(key);
      if (record) {
        record.controller?.abort();
        recordsRef.current.delete(key);
      }
      applyUpdate((prev) => prev.filter((item) => item.key !== key));
    },
    [applyUpdate],
  );

  const retryAttachment = useCallback(
    (key: string) => {
      const record = recordsRef.current.get(key);
      if (!record) return;
      const currentScope = scopeRef.current;
      applyUpdate(
        (prev) =>
          prev.map((item) =>
            item.key === key ? { ...item, status: 'uploading', error: undefined } : item,
          ),
        false,
      );
      startUpload(key, record.file, currentScope);
    },
    [applyUpdate, startUpload],
  );

  const clearAttachments = useCallback(() => {
    cancelAllInflight();
    applyUpdate(() => []);
  }, [applyUpdate, cancelAllInflight]);

  const syncPersisted = useCallback((persisted?: readonly PersistedDraftAttachment[]) => {
    const hasInflight = attachmentsRef.current.some((item) => item.status !== 'ready');
    if (hasInflight) return;
    const next = toDraftAttachments(persisted);
    attachmentsRef.current = next;
    setScopedState({ scopeKey: scopeRef.current, items: next });
  }, []);

  const summary = useMemo(() => {
    let uploading = false;
    let failed = false;
    const ready: UploadedAttachment[] = [];
    const readyPersisted: PersistedDraftAttachment[] = [];
    for (const item of attachments) {
      if (item.status === 'uploading') uploading = true;
      else if (item.status === 'error') failed = true;
      else if (item.uploaded) {
        ready.push(item.uploaded);
        readyPersisted.push({ key: item.key, ...item.uploaded });
      }
    }
    return { uploading, failed, ready, readyPersisted };
  }, [attachments]);

  return {
    scopeKey,
    attachments,
    uploading: summary.uploading,
    hasError: summary.failed,
    readyAttachments: summary.ready,
    readyPersistedAttachments: summary.readyPersisted,
    persistedAttachments: summary.readyPersisted.length ? summary.readyPersisted : undefined,
    addFiles,
    removeAttachment,
    retryAttachment,
    clearAttachments,
    syncPersisted,
  };
}
