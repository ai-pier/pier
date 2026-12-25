import assert from 'node:assert/strict';
import test from 'node:test';
import type { PierEvent } from '../packages/core/src/index.ts';
import type { PierClient } from '../packages/sdk/src/client.ts';
import {
  createPierWebPluginHost,
  type BuiltinWebPlugin,
  type PierWebPluginClient,
} from '../packages/sdk/src/web-plugin-host.ts';
import type { SharedEventSubscriptionOptions } from '../packages/sdk/src/shared-event-stream.ts';

// Minimal browser environment double for overlay stack & returnable navigation tests
interface FakeHistoryEntry {
  url: string;
  state: unknown;
}
const winListeners = new Map<string, Set<(event: Event) => void>>();
let histEntries: FakeHistoryEntry[] = [
  { url: 'https://pier.test/?view=custom:board', state: null },
];
let histIndex = 0;
let isMobile = false;

const currentUrl = () => new URL(histEntries[histIndex].url);
const fakeWindow = {
  matchMedia: (query: string) => ({
    matches: isMobile && query === '(max-width: 760px)',
    addEventListener() {},
    removeEventListener() {},
  }),
  addEventListener(type: string, listener: (event: Event) => void) {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type)!.add(listener);
  },
  removeEventListener(type: string, listener: (event: Event) => void) {
    winListeners.get(type)?.delete(listener);
  },
  dispatchEvent(event: Event) {
    for (const listener of [...(winListeners.get(event.type) ?? [])]) listener(event);
    return true;
  },
};
const fakeHistory = {
  get state() {
    return histEntries[histIndex].state;
  },
  get length() {
    return histEntries.length;
  },
  pushState(state: unknown, _title: string, url?: string | URL) {
    histEntries = histEntries.slice(0, histIndex + 1);
    histEntries.push({
      state: structuredClone(state),
      url: url ? String(url) : histEntries[histIndex].url,
    });
    histIndex += 1;
  },
  replaceState(state: unknown, _title: string, url?: string | URL) {
    histEntries[histIndex] = {
      state: structuredClone(state),
      url: url ? String(url) : histEntries[histIndex].url,
    };
  },
  go(delta: number) {
    setTimeout(() => {
      histIndex = Math.max(0, Math.min(histEntries.length - 1, histIndex + delta));
      fakeWindow.dispatchEvent(new Event('popstate'));
    }, 0);
  },
};
const fakeLocation = {
  get href() {
    return currentUrl().href;
  },
  get search() {
    return currentUrl().search;
  },
  get hash() {
    return currentUrl().hash;
  },
};
class FakeHashChangeEvent extends Event {}
class FakePopStateEvent extends Event {
  state: unknown;
  constructor(type: string, init?: { state?: unknown }) {
    super(type);
    this.state = init?.state ?? null;
  }
}

Object.assign(globalThis, {
  window: fakeWindow,
  history: fakeHistory,
  location: fakeLocation,
  HashChangeEvent: FakeHashChangeEvent,
  PopStateEvent: FakePopStateEvent,
});

const nav = await import('../apps/web/src/mobile/useMobileNavStack.ts');
const overlayStackMod = await import('../apps/web/src/workspace/overlay-layer-stack.ts');
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function resetHistory(path: string, state: unknown = null) {
  histEntries = [{ url: `https://pier.test/${path}`, state }];
  histIndex = 0;
}

test('P0-2: pushOverlayLayer handles desktop Escape LIFO stack and mobile back stack cleanly without leaks', async () => {
  isMobile = false;
  resetHistory('?view=custom:board');
  const dismissed: string[] = [];

  const cleanupA = overlayStackMod.pushOverlayLayer(() => dismissed.push('A'));
  const cleanupB = overlayStackMod.pushOverlayLayer(() => dismissed.push('B'));
  assert.equal(winListeners.get('keydown')?.size, 1);

  const makeEsc = () => {
    let prevented = false;
    return {
      type: 'keydown',
      key: 'Escape',
      isComposing: false,
      get defaultPrevented() {
        return prevented;
      },
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    } as unknown as Event;
  };

  fakeWindow.dispatchEvent(makeEsc());
  assert.deepEqual(dismissed, ['B']);
  // Calling cleanup after dismiss is an idempotent no-op
  cleanupB();
  assert.equal(winListeners.get('keydown')?.size, 1);

  // Programmatic cleanup removes listener cleanly
  cleanupA();
  assert.equal(winListeners.get('keydown')?.size ?? 0, 0);
  fakeWindow.dispatchEvent(makeEsc());
  assert.deepEqual(dismissed, ['B']);

  // Mobile viewport: back pops topmost overlay and removes its cleanup entry (no closure accumulation)
  isMobile = true;
  resetHistory('?view=custom:board');
  const mobileDismissed: string[] = [];
  const scoped = overlayStackMod.createScopedOverlayStack();
  scoped.push(() => mobileDismissed.push('M1'));
  scoped.push(() => mobileDismissed.push('M2'));
  assert.equal(scoped.size(), 2);
  assert.equal(histEntries.length, 3);

  fakeHistory.go(-1);
  await settle();
  assert.deepEqual(mobileDismissed, ['M2']);
  assert.equal(scoped.size(), 1);

  // Desktop Escape also removes the dismissed entry from scoped cleanups immediately
  fakeWindow.dispatchEvent(makeEsc());
  await settle();
  assert.deepEqual(mobileDismissed, ['M2', 'M1']);
  assert.equal(scoped.size(), 0);

  // Unmount cleanup is a clean no-op with zero lingering entries
  scoped.disposeAll();
  await settle();
  assert.equal(scoped.size(), 0);
  assert.equal(winListeners.get('keydown')?.size ?? 0, 0);
});

test('P0-2: commitReturnableSessionNavigation returns to originating plugin view on back', async () => {
  isMobile = true;
  resetHistory('?view=custom:board');

  nav.commitReturnableSessionNavigation('claude.aaaaaaaaaaaaaaaaaaaaaaaa.s1', 'custom:board');
  assert.equal(fakeLocation.search, '');
  assert.equal(fakeLocation.hash, '#session=claude.aaaaaaaaaaaaaaaaaaaaaaaa.s1');
  assert.equal(histEntries.length, 2);

  // Mobile header back pops directly back to ?view=custom:board
  nav.backToList();
  await settle();
  assert.equal(fakeLocation.search, '?view=custom:board');
  assert.equal(fakeLocation.hash, '');

  // Desktop mode: backToList restores ?view=custom:board
  isMobile = false;
  resetHistory('?view=custom:board');
  nav.commitReturnableSessionNavigation('claude.aaaaaaaaaaaaaaaaaaaaaaaa.s1', 'custom:board');
  assert.equal(fakeLocation.search, '');
  nav.backToList();
  assert.equal(nav.workspaceViewOf(fakeLocation.search), 'custom:board');
  assert.equal(fakeLocation.hash, '');
});

test('P0-2 + P1-5: createPierWebPluginHost exposes createSdkClient and multiplexes SSE events with isolation', async () => {
  const subscribers = new Set<{
    onEvent: (event: PierEvent) => void;
    options?: SharedEventSubscriptionOptions;
  }>();
  const fakeStream = {
    subscribe(onEvent: (event: PierEvent) => void, options?: SharedEventSubscriptionOptions) {
      const entry = { onEvent, options };
      subscribers.add(entry);
      return () => {
        subscribers.delete(entry);
      };
    },
  };

  const fakeSdkClient = { baseUrl: 'https://pier.test' } as unknown as PierClient;
  const pluginClient: PierWebPluginClient = {
    baseUrl: 'https://pier.test',
    plugins: async () => [],
    requestJson: async <T>() => ({}) as T,
    readArtifact: async () => {
      throw new Error('unused');
    },
    withBaseUrl: () => pluginClient,
    createSdkClient: () => fakeSdkClient,
  };

  const receivedAll: string[] = [];
  const receivedPlugin: string[] = [];
  const selectedCalls: Array<{ id: string; returnToCurrentView?: boolean }> = [];

  const throwingPlugin: BuiltinWebPlugin = {
    id: 'plugin-throws',
    register(host) {
      host.onEvent?.(() => {
        throw new Error('boom from plugin A');
      });
    },
  };

  const healthyPlugin: BuiltinWebPlugin = {
    id: 'plugin-healthy',
    register(host) {
      host.onEvent?.((event) => {
        receivedAll.push(event.type);
      });
      host.onPluginEvent?.('plugin-healthy', (event) => {
        receivedPlugin.push(event.type);
      });
      host.selectSession('sess-1', { returnToCurrentView: true });
    },
  };

  const host = createPierWebPluginHost(pluginClient, {
    eventStream: fakeStream,
    builtinPlugins: [throwingPlugin, healthyPlugin],
    actions: {
      selectSession(id, options) {
        selectedCalls.push({ id, returnToCurrentView: options?.returnToCurrentView });
      },
    },
  });

  await host.ready;

  // Single shared SSE subscription regardless of plugin count
  assert.equal(subscribers.size, 1);
  assert.equal(host.createSdkClient(), fakeSdkClient);
  assert.deepEqual(selectedCalls, [{ id: 'sess-1', returnToCurrentView: true }]);

  const [sub] = [...subscribers];
  const makeEvent = (overrides: Partial<PierEvent>): PierEvent => ({
    cursor: 1,
    type: 'turn.completed',
    sessionId: 'sess-1',
    agent: 'claude',
    source: 'native',
    observedAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  });

  // Even though plugin-throws throws, plugin-healthy still receives every event
  sub.onEvent(makeEvent({ type: 'turn.completed' }));
  sub.onEvent(makeEvent({ type: 'session.read_cursors.updated' }));
  sub.onEvent(makeEvent({ type: 'session.queue.changed' }));
  sub.options?.onPluginEvent?.(
    makeEvent({
      type: 'plugin.custom.ping',
      source: 'plugin',
      pluginId: 'plugin-healthy',
    }),
  );
  sub.options?.onPluginEvent?.(
    makeEvent({
      type: 'plugin.other.ping',
      source: 'plugin',
      pluginId: 'other-plugin',
    }),
  );

  assert.deepEqual(receivedAll, [
    'turn.completed',
    'session.read_cursors.updated',
    'session.queue.changed',
    'plugin.custom.ping',
    'plugin.other.ping',
  ]);
  assert.deepEqual(receivedPlugin, ['plugin.custom.ping']);

  // Dispose unsubscribes from shared stream and prevents further deliveries
  host.dispose();
  assert.equal(subscribers.size, 0);
});
