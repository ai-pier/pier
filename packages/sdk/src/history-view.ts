import {
  historyLimits,
  type Detail,
  type HistoryPage,
  type HistoryRequest,
  type TranscriptPage,
} from '@ai-pier/core';
import { advanceTranscript, prependTranscript } from '@ai-pier/core/timeline';

export interface PierHistorySnapshot {
  sessionId?: string;
  page?: TranscriptPage;
  loadingEarlier: boolean;
  error?: unknown;
}

/** A mounted reading view. The latest page and older page requests can update independently. */
export function createPierHistoryView(
  readEarlier: (id: string, request: HistoryRequest) => Promise<HistoryPage>,
  options: Pick<HistoryRequest, 'turns' | 'toolBodies'> = { turns: historyLimits.recentTurns },
) {
  let head: Detail | undefined;
  let snapshot: PierHistorySnapshot = { loadingEarlier: false };
  let pending: { id: string; before: string } | undefined;
  const listeners = new Set<() => void>();

  function publish(next: PierHistorySnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function replaceHead(next: Detail | undefined) {
    if (head === next) return;
    const sameSession = !!next && head?.session.id === next.session.id;
    const page = sameSession && snapshot.page ? advanceTranscript(snapshot.page, next) : next;
    const sameBoundary = sameSession && page?.history?.before === snapshot.page?.history?.before;
    head = next;
    if (!sameBoundary) pending = undefined;
    publish({
      sessionId: next?.session.id,
      page,
      loadingEarlier: !!pending,
      error: sameBoundary ? snapshot.error : undefined,
    });
  }

  async function loadEarlier() {
    const before = snapshot.page?.history?.before;
    if (!head || !before || pending) return;
    const request = { id: head.session.id, before };
    pending = request;
    publish({ ...snapshot, loadingEarlier: true, error: undefined });
    try {
      const older = await readEarlier(request.id, { ...options, before });
      if (pending !== request) return;
      if (older.sessionId !== request.id) throw new Error('历史记录来自其他会话。');
      const page = prependTranscript(snapshot.page!, before, older);
      pending = undefined;
      publish({ ...snapshot, page, loadingEarlier: false });
    } catch (error) {
      if (pending !== request) return;
      pending = undefined;
      publish({ ...snapshot, loadingEarlier: false, error });
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    replaceHead,
    loadEarlier,
  };
}
