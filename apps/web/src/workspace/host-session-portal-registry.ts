import type {
  HostSessionBeforeSendHandler,
  HostSessionMountHandle,
  HostSessionMountOptions,
  HostSessionScrollToMessageOptions,
  HostSessionTranscriptScrollMetrics,
} from '@ai-pier/core/plugin';
import { requestComposerFocus } from '../composer-draft.ts';

export interface HostSessionPortalEntry {
  readonly id: string;
  readonly pluginId: string;
  readonly container: HTMLElement;
  sessionId: string;
  aboveComposerContainer: HTMLElement | null;
  headerExtraContainer: HTMLElement | null;
  composerPlaceholder?: string;
  titleOverride?: string;
  hideComposerCwd?: boolean;
  onBeforeSend?: HostSessionBeforeSendHandler;
  readonly scrollListeners: Set<(metrics: HostSessionTranscriptScrollMetrics) => void>;
  scrollToBottomImpl: ((behavior?: 'auto' | 'smooth') => void) | null;
  scrollToMessageImpl:
    | ((
        messageId: string,
        options?: HostSessionScrollToMessageOptions,
      ) => boolean | Promise<boolean>)
    | null;
  focusComposerImpl: (() => void) | null;
  version: number;
  disposed: boolean;
}

export interface HostSessionPortalRegistry {
  mount(options: HostSessionMountOptions, context?: { pluginId: string }): HostSessionMountHandle;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly HostSessionPortalEntry[];
  disposeAll(): void;
}

function scrollContainerFallback(container: HTMLElement, behavior: 'auto' | 'smooth'): void {
  const viewport = container.querySelector<HTMLElement>('[data-testid="transcript"]');
  if (!viewport) return;
  const top = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  if (behavior === 'smooth' && typeof viewport.scrollTo === 'function') {
    viewport.scrollTo({ top, behavior: 'smooth' });
  } else {
    viewport.scrollTop = top;
  }
}

function scrollMessageFallback(
  container: HTMLElement,
  messageId: string,
  options?: HostSessionScrollToMessageOptions,
): boolean {
  const trimmed = messageId.trim();
  if (!trimmed) return false;
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(trimmed) : trimmed;
  const target = container.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
  if (!target) return false;
  target.scrollIntoView({ block: options?.align ?? 'center' });
  if (options?.highlight !== false) {
    target.dataset.searchJumpHighlight = 'true';
    setTimeout(() => {
      if (target.dataset.searchJumpHighlight === 'true') {
        delete target.dataset.searchJumpHighlight;
      }
    }, 1600);
  }
  return true;
}

export function createHostSessionPortalRegistry(): HostSessionPortalRegistry {
  const entries = new Map<string, HostSessionPortalEntry>();
  const listeners = new Set<() => void>();
  let snapshot: readonly HostSessionPortalEntry[] = [];
  let seq = 0;

  function emit(): void {
    snapshot = [...entries.values()];
    for (const fn of [...listeners]) fn();
  }

  function mount(
    options: HostSessionMountOptions,
    context?: { pluginId: string },
  ): HostSessionMountHandle {
    if (!options || !options.container) {
      throw new Error('mountHostSession requires a valid container element');
    }
    const id = `host-session-${++seq}`;
    const entry: HostSessionPortalEntry = {
      id,
      pluginId: context?.pluginId ?? 'plugin',
      container: options.container,
      sessionId: options.sessionId,
      aboveComposerContainer: options.aboveComposerContainer ?? null,
      headerExtraContainer: options.headerExtraContainer ?? null,
      composerPlaceholder: options.composerPlaceholder,
      titleOverride: options.titleOverride,
      hideComposerCwd: options.hideComposerCwd,
      onBeforeSend: options.onBeforeSend,
      scrollListeners: new Set(),
      scrollToBottomImpl: null,
      scrollToMessageImpl: null,
      focusComposerImpl: null,
      version: 0,
      disposed: false,
    };
    entries.set(id, entry);
    emit();

    return {
      update(next) {
        if (entry.disposed || !next) return;
        let changed = false;
        if (
          'sessionId' in next &&
          next.sessionId !== undefined &&
          next.sessionId !== entry.sessionId
        ) {
          entry.sessionId = next.sessionId;
          changed = true;
        }
        if ('aboveComposerContainer' in next) {
          const nextEl = next.aboveComposerContainer ?? null;
          if (nextEl !== entry.aboveComposerContainer) {
            entry.aboveComposerContainer = nextEl;
            changed = true;
          }
        }
        if ('headerExtraContainer' in next) {
          const nextEl = next.headerExtraContainer ?? null;
          if (nextEl !== entry.headerExtraContainer) {
            entry.headerExtraContainer = nextEl;
            changed = true;
          }
        }
        if (
          'composerPlaceholder' in next &&
          next.composerPlaceholder !== entry.composerPlaceholder
        ) {
          entry.composerPlaceholder = next.composerPlaceholder;
          changed = true;
        }
        if ('titleOverride' in next && next.titleOverride !== entry.titleOverride) {
          entry.titleOverride = next.titleOverride;
          changed = true;
        }
        if ('hideComposerCwd' in next && next.hideComposerCwd !== entry.hideComposerCwd) {
          entry.hideComposerCwd = next.hideComposerCwd;
          changed = true;
        }
        if ('onBeforeSend' in next && next.onBeforeSend !== entry.onBeforeSend) {
          entry.onBeforeSend = next.onBeforeSend;
          changed = true;
        }
        if (changed) {
          entry.version += 1;
          emit();
        }
      },
      scrollToBottom(behavior = 'auto') {
        if (entry.disposed) return;
        if (entry.scrollToBottomImpl) {
          entry.scrollToBottomImpl(behavior);
          return;
        }
        scrollContainerFallback(entry.container, behavior);
      },
      scrollToMessage(messageId, options) {
        if (entry.disposed) return false;
        if (entry.scrollToMessageImpl) {
          return entry.scrollToMessageImpl(messageId, options);
        }
        return scrollMessageFallback(entry.container, messageId, options);
      },
      onTranscriptScroll(listener) {
        if (entry.disposed) return () => {};
        entry.scrollListeners.add(listener);
        return () => {
          entry.scrollListeners.delete(listener);
        };
      },
      focusComposer() {
        if (entry.disposed) return;
        entry.focusComposerImpl?.();
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (!active || !entry.container.contains(active)) {
          requestComposerFocus(entry.sessionId);
        }
      },
      dispose() {
        if (entry.disposed) return;
        entry.disposed = true;
        entry.scrollListeners.clear();
        entry.scrollToBottomImpl = null;
        entry.scrollToMessageImpl = null;
        entry.focusComposerImpl = null;
        if (entries.delete(id)) emit();
      },
    };
  }

  return {
    mount,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    disposeAll() {
      if (!entries.size) return;
      for (const entry of entries.values()) {
        entry.disposed = true;
        entry.scrollListeners.clear();
        entry.scrollToBottomImpl = null;
        entry.scrollToMessageImpl = null;
        entry.focusComposerImpl = null;
      }
      entries.clear();
      emit();
    },
  };
}
