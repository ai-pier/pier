import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierClientError } from '@ai-pier/sdk';
import {
  CHUNK_RELOAD_GUARD_KEY,
  ChunkStaleError,
  extractWebBuildIdFromHtml,
  isChunkLoadError,
  loadWithChunkRecovery,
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
  };
}

test('isChunkLoadError matches dynamic import errors and rejects ordinary app errors', () => {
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

  // Ordinary synchronous business errors must never be swallowed or classified as chunk errors.
  assert.equal(isChunkLoadError(new Error('Invalid session payload')), false);
  assert.equal(
    isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'id')")),
    false,
  );
  assert.equal(isChunkLoadError(new ReferenceError('foo is not defined')), false);
  assert.equal(isChunkLoadError(new PierClientError('not_found', 'Not found', 404)), false);
  assert.equal(isChunkLoadError(null), false);
});

test('extractWebBuildIdFromHtml reads meta tag and falls back to main asset hash', () => {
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
});

test('tryAcquireAutoReloadLock enforces cooldown, burst guard, and storage failure fallback', () => {
  const storage = memoryStorage();
  let clock = 100_000;
  const now = () => clock;

  assert.equal(tryAcquireAutoReloadLock('build-v2', { storage, now }), true);
  assert.ok(storage.getItem(CHUNK_RELOAD_GUARD_KEY));
  // Same build within 30s cooldown is blocked.
  clock += 10_000;
  assert.equal(tryAcquireAutoReloadLock('build-v2', { storage, now }), false);
  // Different build after 5s minimum burst guard is allowed.
  assert.equal(tryAcquireAutoReloadLock('build-v3', { storage, now }), true);
  // Immediate back-to-back reload within 5s burst guard is blocked even for another buildId.
  clock += 2_000;
  assert.equal(tryAcquireAutoReloadLock('build-v4', { storage, now }), false);
  // Same build after 30s cooldown expires is allowed again.
  clock += 31_000;
  assert.equal(tryAcquireAutoReloadLock('build-v3', { storage, now }), true);

  // Disabled/unavailable storage fails closed to prevent reload loops.
  assert.equal(tryAcquireAutoReloadLock('build-v5', { storage: null, now }), false);
  assert.equal(tryAcquireAutoReloadLock('build-v5', { storage: throwingStorage(), now }), false);
});

test('loadWithChunkRecovery rethrows non-chunk errors untouched without fetching', async () => {
  let fetchCalls = 0;
  let reloadCalls = 0;
  const appError = new TypeError("Cannot read properties of null (reading 'title')");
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
        retryDelayMs: 0,
      },
    ),
    (err: unknown) => err === appError,
  );
  assert.equal(fetchCalls, 0);
  assert.equal(reloadCalls, 0);
});

test('loadWithChunkRecovery reloads once on confirmed upgrade, then surfaces stale-build error', async () => {
  const storage = memoryStorage();
  let clock = 50_000;
  const now = () => clock;
  let reloadCalls = 0;
  const upgradedHtml =
    '<html><head><meta name="pier-web-build" content="build-v2" /></head></html>';
  const fetchImpl = (async () => new Response(upgradedHtml, { status: 200 })) as typeof fetch;

  // First hit triggers a single reload and stays pending so ErrorBoundary does not flash.
  let settled = false;
  const pending = loadWithChunkRecovery(
    async () => {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/chunk-OLD.js');
    },
    {
      currentBuildId: 'build-v1',
      indexUrl: '/',
      storage,
      now,
      fetchImpl,
      reload: () => {
        reloadCalls += 1;
      },
      retryDelayMs: 0,
    },
  ).finally(() => {
    settled = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reloadCalls, 1);
  assert.equal(settled, false);
  void pending;

  // Second hit within cooldown window must NOT reload again; it throws ChunkStaleError('stale-build').
  clock += 5_000;
  await assert.rejects(
    loadWithChunkRecovery(
      async () => {
        throw new TypeError('Failed to fetch dynamically imported module: /assets/chunk-OLD.js');
      },
      {
        currentBuildId: 'build-v1',
        indexUrl: '/',
        storage,
        now,
        fetchImpl,
        reload: () => {
          reloadCalls += 1;
        },
        retryDelayMs: 0,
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

test('loadWithChunkRecovery retries transient same-build failure once and never reloads', async () => {
  const storage = memoryStorage();
  let reloadCalls = 0;
  let attempts = 0;
  const sameHtml = '<html><head><meta name="pier-web-build" content="build-v1" /></head></html>';
  const fetchImpl = (async () => new Response(sameHtml, { status: 200 })) as typeof fetch;

  const result = await loadWithChunkRecovery(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new TypeError('Failed to fetch dynamically imported module: /assets/chunk-TEMP.js');
      }
      return { ok: true };
    },
    {
      currentBuildId: 'build-v1',
      indexUrl: '/',
      storage,
      fetchImpl,
      reload: () => {
        reloadCalls += 1;
      },
      retryDelayMs: 0,
    },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(attempts, 2);
  assert.equal(reloadCalls, 0);

  // Persistent same-build failure surfaces ChunkStaleError('chunk-load') without reloading.
  await assert.rejects(
    loadWithChunkRecovery(
      async () => {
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
        retryDelayMs: 0,
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof ChunkStaleError);
      assert.equal(err.kind, 'chunk-load');
      return true;
    },
  );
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
  // Second read hits mtime/size cache.
  assert.equal(await reader(), 'gen-0001');

  // Rebuilt index.html with updated content & mtime invalidates cache automatically.
  await writeFile(
    indexFile,
    '<html><head><meta name="pier-web-build" content="gen-0002-new" /></head></html>',
  );
  const future = new Date(Date.now() + 5000);
  await utimes(indexFile, future, future);
  assert.equal(await reader(), 'gen-0002-new');

  // Deleting index.html clears cached fingerprint.
  await rm(indexFile);
  assert.equal(await reader(), undefined);
});
