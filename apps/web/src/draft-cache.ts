import type { TurnDelivery } from '@ai-pier/core';
import type { ReplySettings, SessionMention } from '@ai-pier/sdk';
import type { DraftImage } from './draft-images.ts';
import { hasDraftContent, type Draft, type FailedSendRecord } from './draft-schema.ts';

export const DEFAULT_DEFER_PERSIST_MS = 280;
export const DEFAULT_MAINTENANCE_INTERVAL_MS = 60_000;

export const EMPTY_DRAFT: Draft = Object.freeze({ text: '' });

export interface SaveDraftOptions {
  /**
   * When true, ordinary text-only edits stay in the hot memory cache and
   * persist asynchronously after a trailing debounce timer instead of hitting
   * `localStorage` synchronously on every keystroke. Critical state changes
   * (requestId, forkRequestId, failedSend, images, mentions, settings, or
   * clearing the draft) always persist synchronously.
   */
  deferPersist?: boolean;
}

export interface CachedDraftEntry {
  draft: Draft;
  /** Last known persisted JSON string in primary storage, or null when dirty / empty. */
  serialized: string | null;
  dirty: boolean;
}

export interface DirtyDraftEntry {
  draft: Draft;
  scopePrefix: string;
}

export function mentionsEqual(
  a: readonly SessionMention[] | undefined,
  b: readonly SessionMention[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.sessionId !== right.sessionId ||
      left.title !== right.title ||
      left.agent !== right.agent ||
      left.deviceName !== right.deviceName ||
      left.cwd !== right.cwd ||
      left.mode !== right.mode
    ) {
      return false;
    }
  }
  return true;
}

export function imagesEqual(
  a: readonly DraftImage[] | undefined,
  b: readonly DraftImage[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.key !== right.key || left.name !== right.name || left.size !== right.size) {
      return false;
    }
  }
  return true;
}

export function replySettingsEqual(
  a: ReplySettings | null | undefined,
  b: ReplySettings | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.model === b.model &&
    a.effort === b.effort &&
    a.serviceTier === b.serviceTier &&
    a.permissionMode === b.permissionMode &&
    a.provider === b.provider
  );
}

export function deliveryEqual(a: TurnDelivery | undefined, b: TurnDelivery | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.mode === b.mode && a.turnId === b.turnId;
}

export function failedSendEqual(
  a: FailedSendRecord | undefined,
  b: FailedSendRecord | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.message === b.message &&
    a.code === b.code &&
    a.at === b.at &&
    a.requestId === b.requestId &&
    a.boundCwd === b.boundCwd &&
    a.agent === b.agent &&
    a.deviceId === b.deviceId &&
    a.details === b.details
  );
}

/**
 * Produce a structurally stabilized Draft snapshot that preserves references for
 * unchanged nested arrays/objects (`mentions`, `images`, `failedSend`,
 * `settings`, `requestSettings`, `requestDelivery`). When every field is
 * identical to `prev`, returns `prev` directly.
 */
export function stabilizeDraftSnapshot(prev: Draft | undefined, next: Draft): Draft {
  if (!prev) return next;
  const mentions = mentionsEqual(prev.mentions, next.mentions) ? prev.mentions : next.mentions;
  const images = imagesEqual(prev.images, next.images) ? prev.images : next.images;
  const failedSend = failedSendEqual(prev.failedSend, next.failedSend)
    ? prev.failedSend
    : next.failedSend;
  const settings = replySettingsEqual(prev.settings, next.settings) ? prev.settings : next.settings;
  const requestSettings = replySettingsEqual(prev.requestSettings, next.requestSettings)
    ? prev.requestSettings
    : next.requestSettings;
  const requestDelivery = deliveryEqual(prev.requestDelivery, next.requestDelivery)
    ? prev.requestDelivery
    : next.requestDelivery;

  if (
    prev.text === next.text &&
    prev.receiptClientId === next.receiptClientId &&
    prev.receiptTurnId === next.receiptTurnId &&
    prev.deliveryMode === next.deliveryMode &&
    prev.queued === next.queued &&
    prev.queuedId === next.queuedId &&
    prev.submittedAt === next.submittedAt &&
    prev.acceptedAt === next.acceptedAt &&
    prev.requestId === next.requestId &&
    prev.forkRequestId === next.forkRequestId &&
    prev.requestSendNowIfBusy === next.requestSendNowIfBusy &&
    prev.standalone === next.standalone &&
    prev.enableMcp === next.enableMcp &&
    prev.draftVersion === next.draftVersion &&
    prev.updatedAt === next.updatedAt &&
    mentions === prev.mentions &&
    images === prev.images &&
    failedSend === prev.failedSend &&
    settings === prev.settings &&
    requestSettings === prev.requestSettings &&
    requestDelivery === prev.requestDelivery
  ) {
    return prev;
  }

  return {
    ...next,
    ...(mentions !== undefined ? { mentions } : { mentions: undefined }),
    ...(images !== undefined ? { images } : { images: undefined }),
    ...(failedSend !== undefined ? { failedSend } : { failedSend: undefined }),
    ...(settings !== undefined ? { settings } : { settings: undefined }),
    ...(requestSettings !== undefined ? { requestSettings } : { requestSettings: undefined }),
    ...(requestDelivery !== undefined ? { requestDelivery } : { requestDelivery: undefined }),
  };
}

/**
 * Distinguish ordinary text typing from critical draft state transitions that
 * must be persisted synchronously to guarantee zero data loss.
 */
export function isCriticalDraftChange(prev: Draft | undefined, next: Draft): boolean {
  if (!hasDraftContent(next)) return true;
  if (next.requestId || next.forkRequestId || next.failedSend) return true;
  if (prev?.requestId !== next.requestId) return true;
  if (prev?.forkRequestId !== next.forkRequestId) return true;
  if (prev?.standalone !== next.standalone || prev?.enableMcp !== next.enableMcp) return true;
  if (!failedSendEqual(prev?.failedSend, next.failedSend)) return true;
  if (!imagesEqual(prev?.images, next.images)) return true;
  if (!mentionsEqual(prev?.mentions, next.mentions)) return true;
  if (!replySettingsEqual(prev?.settings, next.settings)) return true;
  if (!replySettingsEqual(prev?.requestSettings, next.requestSettings)) return true;
  if (!deliveryEqual(prev?.requestDelivery, next.requestDelivery)) return true;
  if (prev?.requestSendNowIfBusy !== next.requestSendNowIfBusy) return true;
  return false;
}

export interface CachedSentDraftsEntry {
  ids: string[];
  earliestExpiryAt: number;
}

export interface DraftHotCache {
  entries: Map<string, CachedDraftEntry>;
  dirty: Map<string, DirtyDraftEntry>;
  knownPersisted: Set<string>;
  sentByPrefix: Map<string, CachedSentDraftsEntry>;
  scheduleFlush(flush: () => void, delayMs: number): void;
  cancelFlushTimer(): void;
  ensurePageFlushListeners(flush: () => void): void;
  shouldRunMaintenance(key: string, currentNow: number, intervalMs: number): boolean;
  markMaintenanceRun(currentNow: number): void;
  clearSent(): void;
  deleteKey(key: string): void;
  invalidate(storageKey?: string): void;
  invalidateClean(): void;
  resetAll(): void;
}

export function createDraftHotCache(): DraftHotCache {
  const entries = new Map<string, CachedDraftEntry>();
  const dirty = new Map<string, DirtyDraftEntry>();
  const knownPersisted = new Set<string>();
  const sentByPrefix = new Map<string, CachedSentDraftsEntry>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastMaintenanceAt: number | null = null;
  let boundWindow: object | null = null;
  let boundDocument: object | null = null;

  function cancelFlushTimer(): void {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function scheduleFlush(flush: () => void, delayMs: number): void {
    cancelFlushTimer();
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, delayMs);
    if (typeof flushTimer === 'object' && flushTimer !== null && 'unref' in flushTimer) {
      (flushTimer as { unref?: () => void }).unref?.();
    }
  }

  function ensurePageFlushListeners(flush: () => void): void {
    if (typeof window !== 'undefined' && boundWindow !== window) {
      boundWindow = window;
      const onUnload = () => {
        flush();
      };
      window.addEventListener?.('pagehide', onUnload);
      window.addEventListener?.('beforeunload', onUnload);
    }
    if (typeof document !== 'undefined' && boundDocument !== document) {
      boundDocument = document;
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') {
          flush();
        }
      };
      document.addEventListener?.('visibilitychange', onVisibility);
    }
  }

  function shouldRunMaintenance(key: string, currentNow: number, intervalMs: number): boolean {
    if (!knownPersisted.has(key)) return true;
    if (lastMaintenanceAt === null) return true;
    return currentNow - lastMaintenanceAt >= intervalMs;
  }

  function markMaintenanceRun(currentNow: number): void {
    lastMaintenanceAt = currentNow;
  }

  function clearSent(): void {
    sentByPrefix.clear();
  }

  function deleteKey(key: string): void {
    entries.delete(key);
    dirty.delete(key);
    knownPersisted.delete(key);
    if (key.includes('sent:')) sentByPrefix.clear();
    if (dirty.size === 0) cancelFlushTimer();
  }

  function invalidate(storageKey?: string): void {
    if (storageKey) {
      deleteKey(storageKey);
      return;
    }
    entries.clear();
    dirty.clear();
    knownPersisted.clear();
    sentByPrefix.clear();
    cancelFlushTimer();
  }

  function invalidateClean(): void {
    for (const [key, entry] of entries) {
      if (!entry.dirty) {
        entries.delete(key);
        knownPersisted.delete(key);
      }
    }
    sentByPrefix.clear();
  }

  function resetAll(): void {
    invalidate();
    lastMaintenanceAt = null;
  }

  return {
    entries,
    dirty,
    knownPersisted,
    sentByPrefix,
    scheduleFlush,
    cancelFlushTimer,
    ensurePageFlushListeners,
    shouldRunMaintenance,
    markMaintenanceRun,
    clearSent,
    deleteKey,
    invalidate,
    invalidateClean,
    resetAll,
  };
}
