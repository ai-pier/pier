import assert from 'node:assert/strict';
import test from 'node:test';

// Minimal browser history double: one window, one session history, async traversals.
interface Entry {
  url: string;
  state: unknown;
}
const listeners = new Map<string, Set<(event: Event) => void>>();
let entries: Entry[] = [];
let index = 0;
let mobile = true;
const current = () => new URL(entries[index].url);

const fakeWindow = {
  matchMedia: (query: string) => ({
    matches: mobile && query === '(max-width: 760px)',
    addEventListener() {},
    removeEventListener() {},
  }),
  addEventListener(type: string, listener: (event: Event) => void) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(listener);
  },
  removeEventListener(type: string, listener: (event: Event) => void) {
    listeners.get(type)?.delete(listener);
  },
  dispatchEvent(event: Event) {
    for (const listener of listeners.get(event.type) ?? []) listener(event);
    return true;
  },
};
const fakeHistory = {
  get state() {
    return entries[index].state;
  },
  get length() {
    return entries.length;
  },
  pushState(state: unknown, _title: string, url?: string | URL) {
    entries = entries.slice(0, index + 1);
    entries.push({ state: structuredClone(state), url: url ? String(url) : entries[index].url });
    index += 1;
  },
  replaceState(state: unknown, _title: string, url?: string | URL) {
    entries[index] = { state: structuredClone(state), url: url ? String(url) : entries[index].url };
  },
  go(delta: number) {
    setTimeout(() => {
      index = Math.max(0, Math.min(entries.length - 1, index + delta));
      fakeWindow.dispatchEvent(new Event('popstate'));
    }, 0);
  },
};
const fakeLocation = {
  get href() {
    return current().href;
  },
  get search() {
    return current().search;
  },
  get hash() {
    return current().hash;
  },
};
class FakeHashChangeEvent extends Event {}
Object.assign(globalThis, {
  window: fakeWindow,
  history: fakeHistory,
  location: fakeLocation,
  HashChangeEvent: FakeHashChangeEvent,
});

const nav = await import('../apps/web/src/mobile/useMobileNavStack.ts');
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
function reset(url: string, state: unknown = null) {
  entries = [{ url: 'https://pier.test/' + url, state }];
  index = 0;
}
const hashes = () => entries.map((entry) => new URL(entry.url).hash);

test('mobile layer and workspace view are derived from the URL alone', () => {
  const layer = (url: string) => nav.mobileLayerOf(new URL('https://pier.test/' + url));
  assert.equal(layer(''), 'list');
  assert.equal(layer('#session=abc'), 'detail');
  assert.equal(layer('#compose=1'), 'compose');
  assert.equal(layer('#more=1'), 'more');
  assert.equal(layer('?view=settings#session=abc'), 'view');
  assert.equal(layer('?view=quick-config'), 'view');
  assert.equal(layer('?view=cron:jobs'), 'view');
  assert.equal(layer('?view=console#session=abc'), 'detail');
  assert.equal(layer('?view=Not%20Valid'), 'list');
  assert.equal(nav.workspaceViewOf('?view=quick-config'), 'quick-config');
  assert.equal(nav.workspaceViewOf('?view=plugins'), 'plugins');
  assert.equal(nav.workspaceViewOf('?view=bad'), 'console');
});

test('desktop writes keep the legacy one-entry-per-navigation history', () => {
  mobile = false;
  reset('');
  nav.commitNavigation('session=a', false);
  nav.commitNavigation('session=b', false);
  nav.commitNavigation('session=b', false);
  nav.commitNavigation('', false);
  assert.deepEqual(hashes(), ['', '#session=a', '#session=b', '']);
  assert.ok(entries.every((entry) => entry.state === null));
  assert.equal(nav.pushOverlay('sheet', () => assert.fail('desktop overlay closed'))(), undefined);
  assert.equal(entries.length, 4);
});

test('mobile keeps the list root one back step below detail and compose', async () => {
  mobile = true;
  reset('');
  nav.commitNavigation('compose=1', false);
  nav.commitNavigation('session=a', false);
  nav.commitNavigation('session=b', false);
  assert.deepEqual(hashes(), ['', '#session=b']);
  assert.deepEqual(fakeHistory.state, { pierBelow: 'list' });
  nav.backToList();
  await settle();
  assert.equal(fakeLocation.hash, '');
  // Without the list directly below (e.g. a desktop-origin entry) back pushes the list.
  reset('#session=a');
  nav.backToList();
  assert.deepEqual(hashes(), ['#session=a', '']);
  assert.deepEqual(fakeHistory.state, { pierBelow: 'detail' });
});

test('overlays close on system back and remove their own step when closed in code', async () => {
  mobile = true;
  reset('#session=a', { pierBelow: 'list' });
  let closed = 0;
  nav.pushOverlay('share', () => (closed += 1));
  assert.equal(entries.length, 2);
  fakeHistory.go(-1);
  await settle();
  assert.equal(closed, 1);
  assert.equal(fakeLocation.hash, '#session=a');

  const release = nav.pushOverlay('share', () => assert.fail('code close must not re-close'));
  assert.equal(index, 1);
  release();
  // A navigation issued before the traversal lands waits for it instead of racing it.
  nav.commitNavigation('session=b', false);
  await settle();
  assert.equal(index, 0);
  assert.equal(fakeLocation.hash, '#session=b');
  assert.deepEqual(fakeHistory.state, { pierBelow: 'list' });
});

test('a fresh mobile deep link synthesizes the list root exactly once', async () => {
  mobile = true;
  reset('?view=cron:jobs#session=a&x=1');
  nav.synthesizeMobileBackStack();
  assert.deepEqual(
    entries.map((entry) => entry.url),
    ['https://pier.test/#x=1', 'https://pier.test/?view=cron:jobs#session=a&x=1'],
  );
  assert.deepEqual(fakeHistory.state, { pierBelow: 'list' });
  nav.synthesizeMobileBackStack();
  assert.equal(entries.length, 2);
});

test('multi-layer stacked overlays persist overlayDepth and clean up atomically on reload', async () => {
  mobile = true;
  reset('', null);
  nav.commitNavigation('session=a', false);
  assert.equal(index, 1);

  const r1 = nav.pushOverlay('side-pane-0', () => {});
  const r2 = nav.pushOverlay('side-pane-1', () => {});
  const r3 = nav.pushOverlay('side-pane-2', () => {});
  await settle();
  assert.equal(index, 4);
  assert.equal((fakeHistory.state as Record<string, unknown>).pierOverlayDepth, 3);

  // Simulate full page reload at depth 3 (fresh module instance with preserved browser history).
  const reloaded = (await import(
    `../apps/web/src/mobile/useMobileNavStack.ts?reload=${Date.now()}`
  )) as typeof nav;
  reloaded.synthesizeMobileBackStack();
  await settle();
  assert.equal(index, 1, 'reload at overlay depth 3 must unwind all 3 stale overlay entries');
  assert.deepEqual(fakeHistory.state, { pierBelow: 'list' });
  assert.equal(fakeLocation.hash, '#session=a');

  // Clean up test closures on original module without mutating unwound history.
  r3();
  r2();
  r1();
});

test('dismissing a lower launcher overlay preserves higher overlay and normalizes history depth', async () => {
  mobile = true;
  reset('', null);
  nav.commitNavigation('session=a', false);
  assert.equal(index, 1);

  let lowerClosed = 0;
  let higherClosed = 0;
  const releaseTools = nav.pushOverlay('tools', () => {
    lowerClosed += 1;
  });
  const releaseSidePane = nav.pushOverlay('side-pane-step-0', () => {
    higherClosed += 1;
  });
  await settle();
  assert.equal(index, 3);
  assert.equal((fakeHistory.state as Record<string, unknown>).pierOverlayDepth, 2);

  // Launcher dialog closes asynchronously AFTER opening side pane above it.
  releaseTools();
  await settle();
  assert.equal(lowerClosed, 0);
  assert.equal(higherClosed, 0, 'releasing lower launcher must NOT close higher side pane');
  assert.equal(index, 2, 'history should hold only the surviving side-pane overlay');
  assert.equal((fakeHistory.state as Record<string, unknown>).pierOverlay, 'side-pane-step-0');
  assert.equal((fakeHistory.state as Record<string, unknown>).pierOverlayDepth, 1);

  // One system Back closes the surviving side pane cleanly.
  fakeHistory.go(-1);
  await settle();
  assert.equal(higherClosed, 1);
  assert.equal(index, 1);
  assert.deepEqual(fakeHistory.state, { pierBelow: 'list' });
  releaseSidePane();
});

test('releaseOverlays unwinds multi-layer stack atomically in one traversal', async () => {
  mobile = true;
  reset('', null);
  nav.commitNavigation('session=a', false);
  const r1 = nav.pushOverlay('side-pane-step-0', () => assert.fail('must not invoke onClose'));
  const r2 = nav.pushOverlay('side-pane-step-1', () => assert.fail('must not invoke onClose'));
  const r3 = nav.pushOverlay('side-pane-step-2', () => assert.fail('must not invoke onClose'));
  await settle();
  assert.equal(index, 4);

  nav.releaseOverlays([r1, r2, r3]);
  await settle();
  assert.equal(index, 1);
  assert.deepEqual(fakeHistory.state, { pierBelow: 'list' });
});
