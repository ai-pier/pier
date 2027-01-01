import { useEffect, useRef, useSyncExternalStore } from 'react';
import { emitOverlayChange, overlays } from './overlay-presence.ts';

/**
 * URL is the sole fact source for the visible layer; this module owns every workspace
 * history write so system back walks the shown stack. Desktop widths add no entries.
 */
export type MobileLayer = 'list' | 'compose' | 'detail' | 'view' | 'more';
export const MOBILE_NAV_QUERY = '(max-width: 760px)';
const VIEW_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9._-]{0,63}$/;
const LAYER_PARAMS = ['session', 'compose', 'more'] as const;
const LAYERS: readonly string[] = ['list', 'compose', 'detail', 'view', 'more'];

/** Workspace keys stored in `history.state`; foreign keys are preserved untouched. */
interface NavState {
  below?: MobileLayer;
  overlayKey?: string;
  overlayDepth?: number;
  returnView?: string;
}

/** The workspace view named by `?view=`; unknown values fall back to the console. */
export function workspaceViewOf(search: string): string {
  const param = new URLSearchParams(search).get('view');
  if (param === 'settings' || param === 'plugins' || param === 'quick-config') return param;
  if (param && VIEW_PATTERN.test(param)) return param;
  return 'console';
}

export function mobileLayerOf(url: Pick<URL, 'search' | 'hash'>): MobileLayer {
  if (workspaceViewOf(url.search) !== 'console') return 'view';
  const hash = new URLSearchParams(url.hash.slice(1));
  if (hash.get('more') === '1') return 'more';
  if (hash.get('session')) return 'detail';
  if (hash.get('compose') === '1') return 'compose';
  return 'list';
}

export function isMobileNavViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.(MOBILE_NAV_QUERY).matches === true;
}

function isLayer(value: unknown): value is MobileLayer {
  return typeof value === 'string' && LAYERS.includes(value);
}

function readNavState(raw: unknown): NavState {
  if (!raw || typeof raw !== 'object') return {};
  const { pierBelow, pierOverlayKey, pierOverlayDepth, pierReturnView } = raw as Record<
    string,
    unknown
  >;
  const returnView =
    typeof pierReturnView === 'string' &&
    (pierReturnView === 'settings' ||
      pierReturnView === 'plugins' ||
      pierReturnView === 'quick-config' ||
      VIEW_PATTERN.test(pierReturnView))
      ? pierReturnView
      : undefined;
  const overlayDepth =
    typeof pierOverlayDepth === 'number' &&
    Number.isInteger(pierOverlayDepth) &&
    pierOverlayDepth > 0
      ? pierOverlayDepth
      : undefined;
  return {
    below: isLayer(pierBelow) ? pierBelow : undefined,
    overlayKey: typeof pierOverlayKey === 'string' ? pierOverlayKey : undefined,
    overlayDepth,
    returnView,
  };
}

function baseState(): Record<string, unknown> {
  const raw: unknown = history.state;
  if (!raw || typeof raw !== 'object') return {};
  const {
    pierOverlay: _overlay,
    pierOverlayKey: _key,
    pierOverlayDepth: _depth,
    ...rest
  } = raw as Record<string, unknown>;
  return rest;
}

// Traversals we start ourselves; writes issued meanwhile wait for them to land.
let pendingTraversals = 0;
const deferred: Array<() => void> = [];
const committedStack: Array<(typeof overlays)[number]> = [];
const releaseKeyMap = new WeakMap<() => void, string>();
let overlaySeq = 0;
let listening = false;

function drainDeferred() {
  while (pendingTraversals === 0 && deferred.length > 0) {
    deferred.shift()!();
  }
}

function onPopState() {
  if (pendingTraversals > 0) {
    pendingTraversals -= 1;
    if (pendingTraversals === 0) drainDeferred();
    return;
  }
  const current = readNavState(history.state).overlayKey;
  while (committedStack.length && committedStack[committedStack.length - 1].key !== current) {
    committedStack.pop();
  }
  while (overlays.length && overlays[overlays.length - 1].key !== current) {
    overlays.pop()!.onClose();
  }
  // Snapshot subscribers bail out themselves when the count did not change.
  emitOverlayChange();
}

function ensureListener() {
  if (listening) return;
  listening = true;
  window.addEventListener('popstate', onPopState);
}

function traverse(delta: number) {
  ensureListener();
  pendingTraversals += 1;
  history.go(-delta);
}

/** Navigation actions must run on the entry revealed by closing an overlay. */
export function afterMobileTraversal(run: () => void): void {
  if (pendingTraversals > 0) deferred.push(run);
  else run();
}

/**
 * Write a workspace hash. On mobile, swapping between non-root layers replaces
 * the entry so the list root always stays exactly one back step away.
 */
export function commitNavigation(hash: string, replace: boolean, search?: string): void {
  afterMobileTraversal(() => {
    const url = new URL(location.href);
    url.hash = hash;
    if (search !== undefined) url.search = search;
    if (url.href === location.href) return;
    const oldURL = location.href;
    let mode: 'push' | 'replace' = replace ? 'replace' : 'push';
    let state: { pierBelow: MobileLayer } | null = null;
    if (isMobileNavViewport()) {
      const current = readNavState(history.state);
      const from = mobileLayerOf(location);
      const to = mobileLayerOf(url);
      let below: MobileLayer | undefined = from;
      if (current.overlayKey) mode = 'replace';
      else if (mode === 'replace' || (to !== 'list' && (from === 'detail' || from === 'compose'))) {
        mode = 'replace';
        below = current.below;
      }
      if (below) state = { pierBelow: below };
    }
    if (mode === 'replace') history.replaceState(state, '', url);
    else history.pushState(state, '', url);
    window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: url.href }));
  });
}

/**
 * Navigate from a workspace view (such as a plugin view) into a console session in a single
 * history entry so system back or header back returns to the originating view.
 */
export function commitReturnableSessionNavigation(sessionId: string, returnView: string): void {
  afterMobileTraversal(() => {
    const url = new URL(location.href);
    url.searchParams.delete('view');
    url.hash = sessionId ? `session=${encodeURIComponent(sessionId)}` : '';
    if (url.href === location.href) return;
    const oldURL = location.href;
    const state: Record<string, unknown> = {
      pierBelow: 'view' as MobileLayer,
      pierReturnView: returnView,
    };
    history.pushState(state, '', url);
    window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: url.href }));
  });
}

/** Leave a detail/compose layer: pop back to originating view or list root when directly below. */
export function backToList(): void {
  const state = readNavState(history.state);
  if (state.returnView) {
    if (isMobileNavViewport() && state.below === 'view' && !state.overlayKey) {
      traverse(1);
      return;
    }
    const url = new URL(location.href);
    url.searchParams.set('view', state.returnView);
    commitNavigation('', false, url.search);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    return;
  }
  if (isMobileNavViewport() && state.below === 'list' && !state.overlayKey) traverse(1);
  else commitNavigation('', false);
}

function removeOverlayKeys(keys: ReadonlySet<string>): void {
  if (!keys.size) return;
  let removedAny = false;
  for (let i = overlays.length - 1; i >= 0; i -= 1) {
    if (keys.has(overlays[i].key)) {
      overlays.splice(i, 1);
      removedAny = true;
    }
  }
  if (!removedAny) return;
  emitOverlayChange();
  afterMobileTraversal(() => {
    const earliest = committedStack.findIndex((entry) => keys.has(entry.key));
    if (earliest < 0) return;
    const top = committedStack[committedStack.length - 1];
    if (readNavState(history.state).overlayKey !== top.key) return;
    const popped = committedStack.splice(earliest);
    const survivors = popped.filter((entry) => !keys.has(entry.key) && overlays.includes(entry));
    traverse(popped.length);
    if (survivors.length > 0) {
      afterMobileTraversal(() => {
        for (const survivor of survivors) {
          if (!overlays.includes(survivor) || committedStack.includes(survivor)) continue;
          committedStack.push(survivor);
          history.pushState(
            {
              ...baseState(),
              pierOverlay: survivor.id,
              pierOverlayKey: survivor.key,
              pierOverlayDepth: committedStack.length,
            },
            '',
          );
        }
      });
    }
  });
}

/**
 * Release a batch of overlay handles atomically in one history traversal without
 * cascade-closing unrelated sibling overlays stacked above them.
 */
export function releaseOverlays(releases: ReadonlyArray<() => void>): void {
  const keys = new Set<string>();
  for (const fn of releases) {
    const key = releaseKeyMap.get(fn);
    if (key) keys.add(key);
  }
  removeOverlayKeys(keys);
}

/**
 * Register a mobile drawer, sheet or dialog. System back closes the topmost
 * overlay only; calling the returned release after closing in code removes the
 * history entry again so no stale step remains.
 */
export function pushOverlay(id: string, onClose: () => void): () => void {
  if (!isMobileNavViewport()) return () => {};
  ensureListener();
  const key = `${performance.timeOrigin}:${(overlaySeq += 1)}`;
  const entry = { id, key, onClose };
  overlays.push(entry);
  emitOverlayChange();
  afterMobileTraversal(() => {
    if (!overlays.includes(entry) || committedStack.includes(entry)) return;
    committedStack.push(entry);
    history.pushState(
      {
        ...baseState(),
        pierOverlay: id,
        pierOverlayKey: key,
        pierOverlayDepth: committedStack.length,
      },
      '',
    );
  });
  const release = () => removeOverlayKeys(new Set([key]));
  releaseKeyMap.set(release, key);
  return release;
}

let synthesized = false;

/**
 * A mobile deep link opened in a fresh tab (notification, shared URL) gets the
 * list root inserted beneath it, so one back step lands on the list instead of
 * leaving the app. Reloads keep their history state and are left untouched.
 */
export function synthesizeMobileBackStack(): void {
  if (synthesized || !isMobileNavViewport()) return;
  synthesized = true;
  const state = readNavState(history.state);
  if (state.overlayKey) {
    // A reload dropped all overlays owning this entry; remove every stale step atomically.
    traverse(state.overlayDepth ?? 1);
    return;
  }
  if (state.below || mobileLayerOf(location) === 'list') return;
  const deep = location.href;
  const root = new URL(deep);
  root.searchParams.delete('view');
  const hash = new URLSearchParams(root.hash.slice(1));
  for (const name of LAYER_PARAMS) hash.delete(name);
  root.hash = hash.toString();
  history.replaceState(null, '', root);
  history.pushState({ ...baseState(), pierBelow: 'list' }, '', deep);
}

function subscribeViewport(callback: () => void) {
  const query = window.matchMedia?.(MOBILE_NAV_QUERY);
  query?.addEventListener('change', callback);
  return () => query?.removeEventListener('change', callback);
}

function subscribeLocation(callback: () => void) {
  const events = ['hashchange', 'popstate'] as const;
  for (const name of events) window.addEventListener(name, callback);
  return () => events.forEach((name) => window.removeEventListener(name, callback));
}

const currentLayer = () => mobileLayerOf(location);

/** Close a mobile overlay through history while `open` is true. */
export function useMobileOverlay(open: boolean, id: string, onClose: () => void): void {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (!open) return;
    return pushOverlay(id, () => close.current());
  }, [open, id]);
}

export function useMobileNavStack() {
  const isMobile = useSyncExternalStore(subscribeViewport, isMobileNavViewport, () => false);
  const mobileLayer = useSyncExternalStore(subscribeLocation, currentLayer, () => 'list' as const);
  useEffect(() => {
    synthesizeMobileBackStack();
  }, []);
  return { isMobile, mobileLayer, pushOverlay, backToList };
}
