import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { buildDaemonMaintenanceHtml } from '../../daemon/src/lifecycle/maintenance-page.ts';
import {
  classifyRefreshFailure,
  refreshWebSession,
  resetAuthSessionForTests,
} from '../src/auth-session.ts';
import {
  clearAccessToken,
  clearLegacyAuthKeys,
  consumeLegacySessionTokenFlag,
  readToken,
} from '../src/environment.ts';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function installBrowserGlobals(
  t: test.TestContext,
  options: {
    locationHref?: string;
    pierBase?: string;
    fetchImpl?: typeof fetch;
    locks?: unknown;
    broadcastChannel?: unknown;
  } = {},
) {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const prevFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevBC = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');

  const parsedUrl = new URL(options.locationHref ?? 'http://127.0.0.1:4477/');
  const define = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  };
  define('localStorage', local);
  define('sessionStorage', session);
  define('location', {
    href: parsedUrl.href,
    origin: parsedUrl.origin,
    protocol: parsedUrl.protocol,
    hostname: parsedUrl.hostname,
    pathname: parsedUrl.pathname,
    search: parsedUrl.search,
    hash: parsedUrl.hash,
  });
  define('document', {
    querySelector(selector: string) {
      if (selector === 'meta[name="pier-base"]' && options.pierBase) {
        return { content: options.pierBase };
      }
      return null;
    },
  });
  if (options.fetchImpl) define('fetch', options.fetchImpl);
  if (options.locks !== undefined) {
    define('navigator', { locks: options.locks, onLine: true });
  }
  if (options.broadcastChannel !== undefined) {
    define('BroadcastChannel', options.broadcastChannel);
  }

  t.after(() => {
    clearAccessToken();
    resetAuthSessionForTests();
    const restore = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    };
    restore('localStorage', prevLocal);
    restore('sessionStorage', prevSession);
    restore('location', prevLocation);
    restore('document', prevDocument);
    restore('fetch', prevFetch);
    restore('navigator', prevNavigator);
    restore('BroadcastChannel', prevBC);
  });

  return { local, session };
}

test('P1-3: classifyRefreshFailure treats deterministic 4xx as unauthorized without wiping legacy localStorage credentials', async (t) => {
  for (const status of [400, 401, 403, 404, 405]) {
    assert.deepEqual(classifyRefreshFailure(status), { kind: 'unauthorized', maintenance: false });
  }
  for (const status of [408, 429, 502, 504]) {
    assert.deepEqual(classifyRefreshFailure(status), { kind: 'transient', maintenance: false });
  }
  assert.deepEqual(classifyRefreshFailure(503), { kind: 'transient', maintenance: true });
  assert.deepEqual(classifyRefreshFailure(403, new Headers({ 'x-pier-maintenance': '1' })), {
    kind: 'transient',
    maintenance: true,
  });

  const legacyPw = 'P'.repeat(43);
  const legacyGrant = 'G'.repeat(43);
  let nextStatus = 403;
  let nextCode = 'origin_denied';
  const { local } = installBrowserGlobals(t, {
    locationHref: 'http://127.0.0.1:4477/',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { code: nextCode, message: 'origin check failed' } }), {
        status: nextStatus,
        headers: { 'content-type': 'application/json' },
      }),
  });

  local.setItem('ai-pier.password-session', legacyPw);
  local.setItem('ai-pier.local-browser-grant', legacyGrant);

  // 403 origin_denied -> unauthorized (exits retry to AccessGate) AND keeps legacy credentials intact.
  const res403 = await refreshWebSession({ allowLegacyMigration: true });
  assert.equal(res403.status, 'unauthorized');
  if (res403.status === 'unauthorized') {
    assert.equal(res403.httpStatus, 403);
    assert.equal(res403.code, 'origin_denied');
  }
  assert.equal(local.getItem('ai-pier.password-session'), legacyPw);
  assert.equal(local.getItem('ai-pier.local-browser-grant'), legacyGrant);

  // 400 / 404 / 405 -> unauthorized AND preserves legacy credentials.
  for (const code of [400, 404, 405]) {
    nextStatus = code;
    nextCode = `err_${code}`;
    const res = await refreshWebSession({ allowLegacyMigration: true });
    assert.equal(res.status, 'unauthorized');
    assert.equal(local.getItem('ai-pier.password-session'), legacyPw);
  }

  // Explicit 401 -> unauthorized AND clears rejected legacy credentials.
  nextStatus = 401;
  nextCode = 'session_missing';
  const res401 = await refreshWebSession({ allowLegacyMigration: true });
  assert.equal(res401.status, 'unauthorized');
  assert.equal(local.getItem('ai-pier.password-session'), null);
  assert.equal(local.getItem('ai-pier.local-browser-grant'), null);
  clearLegacyAuthKeys();
});

test('P1-4: readToken lifts legacy sessionStorage token and marks one-time background migration flag', (t) => {
  const { session } = installBrowserGlobals(t);
  const legacyToken = 'L'.repeat(43);
  session.setItem('ai-pier.token', legacyToken);

  assert.equal(readToken(), legacyToken);
  assert.equal(session.getItem('ai-pier.token'), null);
  assert.equal(consumeLegacySessionTokenFlag(), true);
  assert.equal(consumeLegacySessionTokenFlag(), false);
});

test('P1-1: refreshWebSession coordinates cross-tab refresh via navigator.locks + BroadcastChannel without redundant fetches', async (t) => {
  const listeners = new Set<(event: { data: unknown }) => void>();
  class MockBroadcastChannel {
    private readonly localListeners = new Set<(event: { data: unknown }) => void>();
    postMessage(data: unknown) {
      for (const listener of [...listeners]) {
        if (!this.localListeners.has(listener)) {
          listener({ data });
        }
      }
    }
    addEventListener(_type: string, fn: (event: { data: unknown }) => void) {
      this.localListeners.add(fn);
      listeners.add(fn);
    }
    removeEventListener(_type: string, fn: (event: { data: unknown }) => void) {
      this.localListeners.delete(fn);
      listeners.delete(fn);
    }
    close() {
      for (const fn of this.localListeners) listeners.delete(fn);
      this.localListeners.clear();
    }
  }

  // Simulate another tab holding the Web Lock right now and broadcasting a refreshed token just before releasing.
  let lockHeld = true;
  const waiters: Array<() => void> = [];
  const mockLocks = {
    async request<T>(
      _name: string,
      optionsOrCb: { ifAvailable?: boolean } | ((lock: unknown) => Promise<T>),
      maybeCb?: (lock: unknown) => Promise<T>,
    ): Promise<T> {
      const hasOpts = typeof optionsOrCb === 'object' && optionsOrCb !== null;
      const cb = hasOpts ? maybeCb! : optionsOrCb;
      if (hasOpts && optionsOrCb.ifAvailable) {
        if (lockHeld) return cb(null);
        lockHeld = true;
        try {
          return await cb({ name: 'ai-pier.auth.refresh' });
        } finally {
          lockHeld = false;
          waiters.shift()?.();
        }
      }
      if (lockHeld) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      lockHeld = true;
      try {
        return await cb({ name: 'ai-pier.auth.refresh' });
      } finally {
        lockHeld = false;
        waiters.shift()?.();
      }
    },
  };

  let fetchCalls = 0;
  installBrowserGlobals(t, {
    locks: mockLocks,
    broadcastChannel: MockBroadcastChannel,
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ token: 'unexpected-fetch-token' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const refreshPromise = refreshWebSession({ allowLegacyMigration: false });
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Tab 1 completes its refresh, broadcasts the new token, and releases the Web Lock.
  const tab1Channel = new MockBroadcastChannel();
  tab1Channel.postMessage({
    type: 'token',
    token: 'tab1-refreshed-token',
    expiresAt: '2026-12-31T00:00:00.000Z',
    sessionId: 'sess-tab1',
  });
  tab1Channel.close();
  lockHeld = false;
  waiters.shift()?.();

  const result = await refreshPromise;
  assert.equal(result.status, 'ok');
  if (result.status === 'ok') {
    assert.equal(result.token, 'tab1-refreshed-token');
    assert.equal(result.sessionId, 'sess-tab1');
  }
  assert.equal(
    fetchCalls,
    0,
    'waiting tab must reuse BroadcastChannel token with zero extra fetches',
  );
});

function runMaintenanceInlineScript(params: {
  scriptSource: string;
  metaScope: string;
  locationHref: string;
  preSeededGuard?: { gen: string; at: number; count: number };
}) {
  const probedUrls: string[] = [];
  const replacedUrls: string[] = [];
  const clickHandlers: Array<() => void> = [];
  const scheduledTimers: Array<() => void> = [];
  const session = createMemoryStorage();
  const local = createMemoryStorage();
  if (params.preSeededGuard) {
    session.setItem('ai-pier.maintenance-reload-guard', JSON.stringify(params.preSeededGuard));
  }
  const elements: Record<
    string,
    { textContent: string; hidden: boolean; addEventListener?: (e: string, fn: () => void) => void }
  > = {
    'm-title': { textContent: '', hidden: false },
    'm-sub': { textContent: '', hidden: false },
    'm-status': { textContent: '', hidden: false },
    'm-diag': { textContent: '', hidden: true },
    'm-retry': {
      textContent: '立即重试',
      hidden: false,
      addEventListener(event: string, fn: () => void) {
        if (event === 'click') clickHandlers.push(fn);
      },
    },
  };
  const parsedLoc = new URL(params.locationHref);
  const sandbox = {
    URL,
    URLSearchParams,
    Date,
    Math,
    Number,
    JSON,
    Boolean,
    localStorage: local,
    sessionStorage: session,
    navigator: { language: 'en-US' },
    location: {
      href: parsedLoc.href,
      origin: parsedLoc.origin,
      protocol: parsedLoc.protocol,
      pathname: parsedLoc.pathname,
      search: parsedLoc.search,
      replace(href: string) {
        replacedUrls.push(href);
      },
      reload() {
        replacedUrls.push('reload');
      },
    },
    window: {
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
    },
    matchMedia: () => ({ matches: false }),
    document: {
      title: '',
      hidden: false,
      documentElement: { dataset: {} as Record<string, string>, style: { colorScheme: '' } },
      getElementById(id: string) {
        return elements[id] ?? null;
      },
      querySelector(sel: string) {
        if (sel === 'meta[name="pier-scope"]') return { content: params.metaScope };
        return null;
      },
      addEventListener() {},
    },
    setTimeout(fn: () => void) {
      scheduledTimers.push(fn);
      return scheduledTimers.length;
    },
    clearTimeout() {},
    async fetch(url: string) {
      probedUrls.push(url);
      return new Response(JSON.stringify({ ok: true, status: 'ready' }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-pier-instance-id': 'gen-1',
        },
      });
    },
  };
  vm.runInNewContext(params.scriptSource, sandbox);
  return {
    probedUrls,
    replacedUrls,
    elements,
    session,
    async flushInitialTimer() {
      const fn = scheduledTimers.shift();
      if (fn) await fn();
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
    async clickRetry() {
      for (const fn of clickHandlers) fn();
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
}

test('P1-17: daemon and SW maintenance pages probe subpath /readyz and Retry Now bypasses 15s auto-reload guard', async () => {
  const daemonPage = buildDaemonMaintenanceHtml({ basePath: '/pier/' });
  const daemonScriptMatch = /<script>([\s\S]*?)<\/script>/.exec(daemonPage.html);
  assert.ok(daemonScriptMatch && daemonScriptMatch[1]);
  const daemonScript = daemonScriptMatch[1];

  const swPath = fileURLToPath(new URL('../src/pwa/sw.js', import.meta.url));
  const swSource = readFileSync(swPath, 'utf8');
  const swScriptMatch = /const MAINTENANCE_INLINE_SCRIPT = ("(?:[^"\\]|\\.)*");/.exec(swSource);
  assert.ok(swScriptMatch && swScriptMatch[1]);
  const swScript = JSON.parse(swScriptMatch[1]) as string;

  for (const [label, scriptSource] of [
    ['daemon', daemonScript],
    ['service-worker', swScript],
  ] as const) {
    // 1. Subpath with explicit pier-scope="/pier/" + active 15s guard:
    //    auto probe hits /pier/readyz and is held by 15s guard; manual click Retry Now bypasses guard and reloads.
    const guarded = runMaintenanceInlineScript({
      scriptSource,
      metaScope: '/pier/',
      locationHref: 'https://example.com/pier/',
      preSeededGuard: { gen: 'gen-1', at: Date.now(), count: 1 },
    });
    await guarded.flushInitialTimer();
    assert.deepEqual(
      guarded.probedUrls,
      ['https://example.com/pier/readyz'],
      `${label}: must probe subpath /pier/readyz`,
    );
    assert.deepEqual(
      guarded.replacedUrls,
      [],
      `${label}: automatic probe must still honor 15s reload loop guard`,
    );
    assert.match(guarded.elements['m-status']!.textContent, /click retry/i);

    await guarded.clickRetry();
    assert.deepEqual(
      guarded.replacedUrls,
      ['https://example.com/pier/'],
      `${label}: manual Retry Now must bypass 15s reload guard and reload immediately`,
    );

    // 2. Subpath fallback when proxy stripped prefix without X-Forwarded-Prefix (pier-scope="/" at /sub/app/).
    const derived = runMaintenanceInlineScript({
      scriptSource,
      metaScope: '/',
      locationHref: 'https://example.com/sub/app/',
    });
    await derived.flushInitialTimer();
    assert.deepEqual(
      derived.probedUrls,
      ['https://example.com/sub/app/readyz'],
      `${label}: must derive subpath /sub/app/readyz from location.pathname when pier-scope is /`,
    );
    assert.deepEqual(derived.replacedUrls, ['https://example.com/sub/app/']);
  }
});
