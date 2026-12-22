import type { Session } from '@ai-pier/core';
import { matterLimits, type BootstrapMatterResult } from '../model.ts';
import type { MattersClient } from '../client.ts';
import type { MatterErrorTitle } from './web-errors.ts';

const QUICK_PROMOTE_TOAST_MS = 10_000;

export interface QuickPromoteToastState {
  id: number;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  expectedUpdatedAt: string;
  undoing: boolean;
}

/**
 * Single source of truth for deriving the initial matter title when promoting
 * an unbound session (shared by one-click quick promote and PromoteSessionModal).
 */
export function derivePromoteMatterTitle(session: Session, isEn: boolean): string {
  const trimmed = (session.title || '').trim();
  const fallback = isEn ? 'New Matter' : '新事项';
  return (trimmed || fallback).slice(0, matterLimits.titleChars);
}

function isMatterNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: unknown; code?: unknown };
  return candidate.status === 404 || candidate.code === 'matter_not_found';
}

function isUndoNotEmptyConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: unknown; code?: unknown };
  return candidate.status === 409 || candidate.code === 'matter_undo_not_empty';
}

export type QuickPromoteController = ReturnType<typeof createQuickPromoteController>;

/**
 * Coordinates one-click zero-form session promotion, duplicate-click guards,
 * status toast lifecycle, and server-verified atomic non-destructive undo.
 */
export function createQuickPromoteController({
  client,
  resolveIsEn,
  focusBootstrappedMatter,
  refreshWorkspaceNow,
  onUndoRestored,
  clearActionError,
  showActionError,
  invalidate,
}: {
  client: MattersClient;
  resolveIsEn(): boolean;
  focusBootstrappedMatter(result: BootstrapMatterResult): Promise<void>;
  refreshWorkspaceNow(): Promise<void>;
  onUndoRestored(): void;
  clearActionError(): void;
  showActionError(error: unknown, title: MatterErrorTitle): void;
  invalidate(): void;
}) {
  const promotingIds = new Set<string>();
  let toast: QuickPromoteToastState | null = null;
  let toastSeq = 0;
  let dismissTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function clearDismissTimer() {
    if (dismissTimer !== undefined) {
      clearTimeout(dismissTimer);
      dismissTimer = undefined;
    }
  }

  function scheduleDismiss(toastId: number) {
    clearDismissTimer();
    dismissTimer = setTimeout(() => {
      dismissTimer = undefined;
      if (disposed || toast?.id !== toastId || toast.undoing) return;
      toast = null;
      invalidate();
    }, QUICK_PROMOTE_TOAST_MS);
  }

  function dismissToast() {
    clearDismissTimer();
    if (!toast) return;
    toast = null;
    invalidate();
  }

  function isPromoting(sessionId: string): boolean {
    return promotingIds.has(sessionId);
  }

  function getToast(): QuickPromoteToastState | null {
    return toast;
  }

  async function quickPromote(session: Session, isEnOverride?: boolean): Promise<void> {
    if (disposed || promotingIds.has(session.id)) return;
    const isEn = isEnOverride ?? resolveIsEn();
    promotingIds.add(session.id);
    invalidate();
    try {
      const title = derivePromoteMatterTitle(session, isEn);
      const result = await client.bootstrapMatter({
        title,
        coordinatorSessionId: session.id,
      });
      clearActionError();
      await focusBootstrappedMatter(result);
      if (disposed) return;
      const id = ++toastSeq;
      toast = {
        id,
        matterId: result.matter.id,
        matterTitle: result.matter.title,
        sessionId: session.id,
        expectedUpdatedAt: result.matter.updatedAt,
        undoing: false,
      };
      scheduleDismiss(id);
      invalidate();
    } catch (err) {
      showActionError(err, {
        zh: '升格为事项主控失败',
        en: 'Failed to promote to Matter Lead',
      });
    } finally {
      promotingIds.delete(session.id);
      if (!disposed) invalidate();
    }
  }

  async function undoQuickPromote(): Promise<void> {
    const current = toast;
    if (disposed || !current || current.undoing) return;
    const isEn = resolveIsEn();
    clearDismissTimer();
    toast = { ...current, undoing: true };
    invalidate();

    try {
      await client.deleteMatter(current.matterId, {
        ifUnusedForSession: current.sessionId,
        expectedUpdatedAt: current.expectedUpdatedAt,
      });
      if (toast?.id === current.id) toast = null;
      clearActionError();
      onUndoRestored();
      await refreshWorkspaceNow();
    } catch (err) {
      if (isMatterNotFoundError(err)) {
        if (toast?.id === current.id) toast = null;
        clearActionError();
        onUndoRestored();
        await refreshWorkspaceNow();
        return;
      }
      if (isUndoNotEmptyConflict(err)) {
        if (toast?.id === current.id) toast = null;
        showActionError(
          new Error(
            isEn
              ? 'This matter has new changes. Nothing was deleted; manage it in the matter drawer.'
              : '该事项已产生新变更或数据；为避免误删未删除事项，请前往事项面板手动管理或移出。',
          ),
          {
            zh: '无法自动撤销新建事项',
            en: 'Cannot undo matter creation',
          },
        );
        await refreshWorkspaceNow();
        return;
      }
      if (!disposed && toast?.id === current.id) {
        toast = { ...current, undoing: false };
        scheduleDismiss(current.id);
      }
      showActionError(err, {
        zh: '撤销升格失败',
        en: 'Failed to undo promotion',
      });
    } finally {
      if (!disposed) invalidate();
    }
  }

  return {
    isPromoting,
    getToast,
    dismissToast,
    quickPromote,
    undoQuickPromote,
    dispose() {
      disposed = true;
      clearDismissTimer();
    },
  };
}
