import {
  historyLimits,
  type Detail,
  type HistoryPage,
  type SessionHistoryRequest,
  type TranscriptPage,
} from '@ai-pier/core';
import { advanceTranscript, prependTranscript } from '@ai-pier/core/timeline';

export interface PierHistorySnapshot {
  sessionId?: string;
  page?: TranscriptPage;
  loadingEarlier: boolean;
  /** True when the mounted window is anchored at a historical turn rather than the latest head. */
  detached?: boolean;
  /** True while loading a cross-page aroundTurn window. */
  jumping?: boolean;
  error?: unknown;
}

function pageHasTarget(page: TranscriptPage | undefined, targetId: string): boolean {
  if (!page) return false;
  if (page.turns?.some((t) => t.id === targetId)) return true;
  return page.messages.some((m) => m.turnId === targetId || m.id === targetId);
}

/** A mounted reading view. The latest page and older page requests can update independently. */
export function createPierHistoryView(
  readEarlier: (id: string, request: SessionHistoryRequest) => Promise<HistoryPage>,
  options: Pick<SessionHistoryRequest, 'turns' | 'toolBodies'> = {
    turns: historyLimits.recentTurns,
  },
) {
  let head: Detail | undefined;
  let snapshot: PierHistorySnapshot = { loadingEarlier: false };
  let pending: { id: string; before: string } | undefined;
  let jumpToken = 0;
  const listeners = new Set<() => void>();

  function publish(next: PierHistorySnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function replaceHead(next: Detail | undefined) {
    if (head === next) return;
    const sameSession = !!next && head?.session.id === next.session.id;
    head = next;
    if (!sameSession) {
      pending = undefined;
      jumpToken += 1;
      publish({
        sessionId: next?.session.id,
        page: next,
        loadingEarlier: false,
        detached: false,
        jumping: false,
        error: undefined,
      });
      return;
    }
    if (snapshot.detached) {
      // Keep the user's historical jump window stable while fresh head updates arrive.
      return;
    }
    const page = snapshot.page ? advanceTranscript(snapshot.page, next) : next;
    const sameBoundary = page?.history?.before === snapshot.page?.history?.before;
    if (!sameBoundary) pending = undefined;
    publish({
      ...snapshot,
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

  async function jumpAroundTurn(targetId: string): Promise<boolean> {
    if (!head || !targetId) return false;
    if (pageHasTarget(snapshot.page, targetId)) return true;
    if (snapshot.detached && pageHasTarget(head, targetId)) {
      pending = undefined;
      jumpToken += 1;
      publish({
        sessionId: head.session.id,
        page: head,
        loadingEarlier: false,
        detached: false,
        jumping: false,
        error: undefined,
      });
      return true;
    }
    const sessionId = head.session.id;
    const token = ++jumpToken;
    pending = undefined;
    publish({ ...snapshot, loadingEarlier: false, jumping: true, error: undefined });
    try {
      const windowTurns = Math.min(historyLimits.maxTurns, Math.max(options.turns, 6));
      const around = await readEarlier(sessionId, {
        aroundTurn: targetId,
        turns: windowTurns,
        ...(options.toolBodies && { toolBodies: options.toolBodies }),
      });
      if (jumpToken !== token || head?.session.id !== sessionId) return false;
      if (around.sessionId !== sessionId) throw new Error('历史记录来自其他会话。');
      const isDetached = Boolean(around.history?.after);
      publish({
        sessionId,
        page: isDetached ? around : head && pageHasTarget(head, targetId) ? head : around,
        loadingEarlier: false,
        detached: isDetached,
        jumping: false,
        error: undefined,
      });
      return true;
    } catch (error) {
      if (jumpToken !== token) return false;
      publish({ ...snapshot, jumping: false, error });
      return false;
    }
  }

  function resetToLatest() {
    if (!head) return;
    if (!snapshot.detached && !snapshot.jumping) return;
    pending = undefined;
    jumpToken += 1;
    publish({
      sessionId: head.session.id,
      page: head,
      loadingEarlier: false,
      detached: false,
      jumping: false,
      error: undefined,
    });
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
    jumpAroundTurn,
    resetToLatest,
  };
}
