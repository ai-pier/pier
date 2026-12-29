import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierClientError } from '@ai-pier/sdk';
import {
  CHUNK_RELOAD_GUARD_KEY,
  ChunkStaleError,
  clearAutoReloadLockOnBoot,
  extractWebBuildIdFromHtml,
  isChunkLoadError,
  loadWithChunkRecovery,
  resolveCurrentDocumentUrl,
  tryAcquireAutoReloadLock,
  type StorageLike,
} from '../src/chunk-recovery.ts';
import { createWebBuildIdReader, extractWebBuildId } from '../../daemon/src/server/web-static.ts';

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function throwingStorage(): StorageLike {
  return {
    getItem() {
      throw new Error('SecurityError: storage disabled');
    },
    setItem() {
      throw new Error('SecurityError: storage disabled');
    },
    removeItem() {
      throw new Error('SecurityError: storage disabled');
    },
  };
}

test('isChunkLoadError matches only real browser dynamic-import / chunk failures (P1-6)', () => {
  assert.equal(
    isChunkLoadError(
      new TypeError(
        'Failed to fetch dynamically imported module: http://127.0.0.1/assets/chunk-ABC.js',
      ),
    ),
    true,
  );
  assert.equal(isChunkLoadError(new TypeError('Importing a module script failed.')), true);
  assert.equal(
    isChunkLoadError(
      new TypeError(
        'error loading dynamically imported module: http://127.0.0.1/assets/chunk-ABC.js',
      ),
    ),
    true,
  );
  const chunkErr = new Error('Loading chunk 42 failed.');
  chunkErr.name = 'ChunkLoadError';
  assert.equal(isChunkLoadError(chunkErr), true);
  assert.equal(isChunkLoadError(new ChunkStaleError('stale-build', 'stale')), true);

  // Ordinary business errors — even those containing the phrase "dynamically imported module" — must NOT match.
  assert.equal(
    isChunkLoadError(new Error('Invalid dynamically imported module configuration')),
    false,
  );
  assert.equal(
    isChunkLoadError(new TypeError('Invalid dynamically imported module configuration')),
    false,
  );
  assert.equal(
    isChunkLoadError(new Error('Failed to fetch dynamically imported module: not a TypeError')),
    false,
  );
  assert.equal(isChunkLoadError(new Error('Invalid session payload')), false);
  assert.equal(
    isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'id')")),
    false,
  );
  assert.equal(isChunkLoadError(new ReferenceError('foo is not defined')), false);
  assert.equal(isChunkLoadError(new PierClientError('not_found', 'Not found', 404)), false);
  assert.equal(isChunkLoadError(null), false);
});

test('extractWebBuildIdFromHtml and resolveCurrentDocumentUrl handle sub-paths and demos (P1-5)', () => {
  assert.equal(
    extractWebBuildIdFromHtml(
      '<html><head><meta name="pier-web-build" content="69c3981f8d60" /></head></html>',
    ),
    '69c3981f8d60',
  );
  assert.equal(
    extractWebBuildIdFromHtml(
      "<html><head><meta content='build-2026_01' name='pier-web-build'></head></html>",
    ),
    'build-2026_01',
  );
  assert.equal(
    extractWebBuildIdFromHtml(
      '<html><head><meta name="pier-web-build" content="bad<script>" /><script type="module" src="/assets/main-ABCD1234.js"></script></head></html>',
    ),
    'main-ABCD1234.js',
  );
  assert.equal(
    extractWebBuildIdFromHtml(
      '<html><body><script type="module" src="/pier/assets/main-XYZ98765.js"></script></body></html>',
    ),
    'main-XYZ98765.js',
  );
  assert.equal(extractWebBuildIdFromHtml('<html><body>empty</body></html>'), undefined);

  assert.equal(
    resolveCurrentDocumentUrl({ origin: 'http://127.0.0.1:4477', pathname: '/pier/' }),
    'http://127.0.0.1:4477/pier/',
  );
  assert.equal(
    resolveCurrentDocumentUrl({ origin: 'https://example.test', pathname: '/pier/demo/' }),
    'https://example.test/pier/demo/',
  );
});

test('tryAcquireAutoReloadLock enforces permanent per-build target history (prevents A->B->C->B loops, P1-4)', () => {
  const storage = memoryStorage();

  assert.equal(tryAcquireAutoReloadLock('build-A', 'build-B', { storage }), true);
  assert.ok(storage.getItem(CHUNK_RELOAD_GUARD_KEY));
  // Repeated attempts for the same A -> B transition stay blocked permanently (no TTL expiry).
  assert.equal(tryAcquireAutoReloadLock('build-A', 'build-B', { storage }), false);
  // Alternating target sequence A -> B -> C -> B must never re-allow A -> B, and caps distinct targets at 2.
  assert.equal(tryAcquireAutoReloadLock('build-A', 'build-C', { storage }), true);
  assert.equal(tryAcquireAutoReloadLock('build-A', 'build-B', { storage }), false);
  assert.equal(tryAcquireAutoReloadLock('build-A', 'build-D', { storage }), false);

  // Booting while STILL stuck on old build-A must NOT clear the transition lock.
  clearAutoReloadLockOnBoot('build-A', { storage });
  assert.equal(tryAcquireAutoReloadLock('build-A', 'build-B', { storage }), false);
  assert.equal(tryAcquireAutoReloadLock('build-A', 'build-C', { storage }), false);

  // Once the browser genuinely boots into build-B, clearAutoReloadLockOnBoot clears the lock.
  clearAutoReloadLockOnBoot('build-B', { storage });
  assert.equal(storage.getItem(CHUNK_RELOAD_GUARD_KEY), null);
  assert.equal(tryAcquireAutoReloadLock('build-B', 'build-C', { storage }), true);

  // Legacy single-target record format remains recognized.
  storage.setItem(
    CHUNK_RELOAD_GUARD_KEY,
    JSON.stringify({ fromBuild: 'legacy-1', toBuild: 'legacy-2' }),
  );
  assert.equal(tryAcquireAutoReloadLock('legacy-1', 'legacy-2', { storage }), false);

  // Disabled/unavailable storage fails closed to prevent reload loops.
  assert.equal(tryAcquireAutoReloadLock('build-v3', 'build-v4', { storage: null }), false);
  assert.equal(
    tryAcquireAutoReloadLock('build-v3', 'build-v4', { storage: throwingStorage() }),
    false,
  );
});

test('loadWithChunkRecovery rethrows ordinary app errors untouched without fetching (P1-6)', async () => {
  let fetchCalls = 0;
  let reloadCalls = 0;
  const appError = new Error('Invalid dynamically imported module configuration');
  await assert.rejects(
    loadWithChunkRecovery(
      async () => {
        throw appError;
      },
      {
        currentBuildId: 'build-v1',
        indexUrl: '/',
        fetchImpl: (async () => {
          fetchCalls += 1;
          return new Response('');
        }) as typeof fetch,
        reload: () => {
          reloadCalls += 1;
        },
        hasUnsavedDrafts: () => false,
        flushDrafts: () => {},
      },
    ),
    (err: unknown) => err === appError,
  );
  assert.equal(fetchCalls, 0);
  assert.equal(reloadCalls, 0);
});

test('loadWithChunkRecovery skips auto-reload when unsaved ephemeral drafts exist (P1-1)', async () => {
  const storage = memoryStorage();
  let reloadCalls = 0;
  let flushed = 0;
  const upgradedHtml =
    '<html><head><meta name="pier-web-build" content="build-v2" /></head></html>';
  const fetchImpl = (async () => new Response(upgradedHtml, { status: 200 })) as typeof fetch;

  await assert.rejects(
    loadWithChunkRecovery(
      async () => {
        throw new TypeError('Failed to fetch dynamically imported module: /assets/chunk-OLD.js');
      },
      {
        currentBuildId: 'build-v1',
        indexUrl: '/',
        storage,
        fetchImpl,
        reload: () => {
          reloadCalls += 1;
        },
        flushDrafts: () => {
          flushed += 1;
        },
        hasUnsavedDrafts: () => true,
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof ChunkStaleError);
      assert.equal(err.kind, 'stale-build');
      assert.equal(err.hasUnsavedDrafts, true);
      assert.equal(err.currentBuildId, 'build-v1');
      assert.equal(err.latestBuildId, 'build-v2');
      return true;
    },
  );
  assert.equal(flushed, 1);
  assert.equal(reloadCalls, 0);
  assert.equal(storage.getItem(CHUNK_RELOAD_GUARD_KEY), null);
});

test('loadWithChunkRecovery reloads once, rejects if navigation is cancelled, and never loops (P1-4, P2-2)', async () => {
  const storage = memoryStorage();
  let reloadCalls = 0;
  const upgradedHtml =
    '<html><head><meta name="pier-web-build" content="build-v2" /></head></html>';
  const fetchImpl = (async () => new Response(upgradedHtml, { status: 200 })) as typeof fetch;

  // First hit triggers reload; if browser/beforeunload cancels navigation, timeout rejects cleanly.
  await assert.rejects(
    loadWithChunkRecovery(
      async () => {
        throw new TypeError('Failed to fetch dynamically imported module: /assets/chunk-OLD.js');
      },
      {
        currentBuildId: 'build-v1',
        indexUrl: '/',
        storage,
        fetchImpl,
        reload: () => {
          reloadCalls += 1;
        },
        reloadTimeoutMs: 25,
        hasUnsavedDrafts: () => false,
        flushDrafts: () => {},
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof ChunkStaleError);
      assert.equal(err.kind, 'stale-build');
      return true;
    },
  );
  assert.equal(reloadCalls, 1);

  // Second hit on the same v1 -> v2 transition must NEVER reload again (even after arbitrary time).
  await assert.rejects(
    loadWithChunkRecovery(
      async () => {
        throw new TypeError('Failed to fetch dynamically imported module: /assets/chunk-OLD.js');
      },
      {
        currentBuildId: 'build-v1',
        indexUrl: '/',
        storage,
        fetchImpl,
        reload: () => {
          reloadCalls += 1;
        },
        reloadTimeoutMs: 25,
        hasUnsavedDrafts: () => false,
        flushDrafts: () => {},
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof ChunkStaleError);
      assert.equal(err.kind, 'stale-build');
      assert.equal(err.currentBuildId, 'build-v1');
      assert.equal(err.latestBuildId, 'build-v2');
      return true;
    },
  );
  assert.equal(reloadCalls, 1);
});

test('loadWithChunkRecovery surfaces chunk-load immediately on same-build failure without futile ESM retry (P1-2)', async () => {
  const storage = memoryStorage();
  let reloadCalls = 0;
  let attempts = 0;
  const sameHtml = '<html><head><meta name="pier-web-build" content="build-v1" /></head></html>';
  const fetchImpl = (async () => new Response(sameHtml, { status: 200 })) as typeof fetch;

  await assert.rejects(
    loadWithChunkRecovery(
      async () => {
        attempts += 1;
        throw new TypeError('Failed to fetch dynamically imported module: /assets/chunk-BROKEN.js');
      },
      {
        currentBuildId: 'build-v1',
        indexUrl: '/',
        storage,
        fetchImpl,
        reload: () => {
          reloadCalls += 1;
        },
        hasUnsavedDrafts: () => false,
        flushDrafts: () => {},
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof ChunkStaleError);
      assert.equal(err.kind, 'chunk-load');
      return true;
    },
  );
  assert.equal(attempts, 1);
  assert.equal(reloadCalls, 0);
});

test('daemon extractWebBuildId and createWebBuildIdReader cache and invalidate on rebuild', async (t) => {
  assert.equal(
    extractWebBuildId('<head><meta name="pier-web-build" content="abc123def456" /></head>'),
    'abc123def456',
  );
  assert.equal(
    extractWebBuildId('<head><meta name="pier-web-build" content="invalid space" /></head>'),
    undefined,
  );

  const dir = await mkdtemp(join(tmpdir(), 'pier-web-build-id-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const indexFile = join(dir, 'index.html');
  const reader = createWebBuildIdReader(dir);

  assert.equal(await reader(), undefined);

  await writeFile(
    indexFile,
    '<html><head><meta name="pier-web-build" content="gen-0001" /></head></html>',
  );
  assert.equal(await reader(), 'gen-0001');
  assert.equal(await reader(), 'gen-0001');

  await writeFile(
    indexFile,
    '<html><head><meta name="pier-web-build" content="gen-0002-new" /></head></html>',
  );
  const future = new Date(Date.now() + 5000);
  await utimes(indexFile, future, future);
  assert.equal(await reader(), 'gen-0002-new');

  await rm(indexFile);
  assert.equal(await reader(), undefined);
});
