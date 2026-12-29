import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkForUpdates,
  fetchLatestRegistryVersion,
  type FetchLike,
} from '../apps/daemon/src/auto-update-checker.ts';
import {
  patchAutoUpdateConfig,
  readAutoUpdateState,
} from '../apps/daemon/src/auto-update-config.ts';
import { createAutoUpdateScheduler } from '../apps/daemon/src/auto-update-scheduler.ts';

const REGISTRY = 'https://registry.example.test/';
const TARBALL = 'https://registry.example.test/@ai-pier/cli/-/cli-0.16.46.tgz';

function packumentResponse(version: string, tarball?: string) {
  return {
    ok: true,
    status: 200,
    async json() {
      return tarball ? { version, dist: { tarball } } : { version };
    },
  };
}

test('dist.tarball HEAD 200 passes, and packument without dist.tarball remains backward-compatible', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const fetch200: FetchLike = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method });
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    if (url === TARBALL && init?.method === 'HEAD') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {};
        },
      };
    }
    return {
      ok: false,
      status: 404,
      async json() {
        return {};
      },
    };
  };

  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl: fetch200 }),
    '0.16.46',
  );
  assert.deepEqual(
    calls.map((c) => c.method ?? 'GET'),
    ['GET', 'HEAD'],
  );

  // Same-origin 302 redirect on tarball HEAD -> 200 is allowed
  const redirectTarget = 'https://registry.example.test/blobs/cli-0.16.46.tgz';
  const fetchSameOriginRedirect: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    if (url === TARBALL && init?.method === 'HEAD') {
      return {
        ok: false,
        status: 302,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? redirectTarget : null) },
        async json() {
          return {};
        },
      };
    }
    if (url === redirectTarget && init?.method === 'HEAD') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {};
        },
      };
    }
    return {
      ok: false,
      status: 404,
      async json() {
        return {};
      },
    };
  };
  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
      fetchImpl: fetchSameOriginRedirect,
    }),
    '0.16.46',
  );

  // Minimal packument without dist.tarball skips HEAD preflight
  let bareCalls = 0;
  const fetchBare: FetchLike = async () => {
    bareCalls += 1;
    return packumentResponse('0.16.46');
  };
  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl: fetchBare }),
    '0.16.46',
  );
  assert.equal(bareCalls, 1);
});

test('dist.tarball HEAD 404/5xx/network failure suppresses update advertisement without countdown or skippedVersions blacklisting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-tarball-404-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  const fetch404: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    assert.equal(init?.method, 'HEAD');
    return {
      ok: false,
      status: 404,
      async json() {
        return {};
      },
    };
  };

  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl: fetch404 }),
    null,
  );

  const checkRes = await checkForUpdates({
    stateDir: dir,
    currentVersion: '0.16.45',
    includeExtensions: false,
    cliRegistry: REGISTRY,
    fetchImpl: fetch404,
  });
  assert.equal(checkRes.cliLatest, null);
  assert.equal(checkRes.cliUpdateAvailable, false);
  assert.equal(checkRes.hasUpdate, false);
  assert.deepEqual(checkRes.errors, []);

  // Scheduler in countdown mode must NOT schedule countdown or blacklist 0.16.46!
  patchAutoUpdateConfig(dir, { enabled: true, mode: 'countdown', countdownSec: 60 });
  let upgradesTriggered = 0;
  let tarballReady = false;
  const scheduler = createAutoUpdateScheduler({
    stateDir: dir,
    currentVersion: '0.16.45',
    cliRegistry: REGISTRY,
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
      if (url === TARBALL && init?.method === 'HEAD') {
        return {
          ok: tarballReady,
          status: tarballReady ? 200 : 404,
          async json() {
            return {};
          },
        };
      }
      return {
        ok: false,
        status: 404,
        async json() {
          return {};
        },
      };
    },
    triggerUpgrade: async () => {
      upgradesTriggered += 1;
    },
  });
  t.after(() => scheduler.close());

  await scheduler.runCycleNow();
  const stateAfter404 = readAutoUpdateState(dir);
  assert.equal(stateAfter404.phase, 'idle');
  assert.equal(stateAfter404.lastKnownLatest, null);
  assert.equal(stateAfter404.scheduledApplyAt, null);
  assert.deepEqual(stateAfter404.skippedVersions, []);
  assert.equal(upgradesTriggered, 0);

  // Once the mirror finishes syncing the tarball, a subsequent check discovers 0.16.46 cleanly!
  tarballReady = true;
  const statusAfterReady = await scheduler.checkNow();
  assert.equal(statusAfterReady.hasUpdate, true);
  assert.equal(statusAfterReady.lastKnownLatest, '0.16.46');
  assert.deepEqual(statusAfterReady.skippedVersions, []);

  // 503 and network error during tarball HEAD also return null without throwing
  const fetch503: FetchLike = async (input, init) => {
    if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    assert.equal(init?.method, 'HEAD');
    return {
      ok: false,
      status: 503,
      async json() {
        return {};
      },
    };
  };
  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl: fetch503 }),
    null,
  );

  const fetchNetErr: FetchLike = async (input, init) => {
    if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    assert.equal(init?.method, 'HEAD');
    throw new Error('ECONNRESET');
  };
  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl: fetchNetErr }),
    null,
  );
});

test('dist.tarball HEAD 405/501 falls back to GET Range: bytes=0-0 and cancels body immediately', async () => {
  const seen: Array<{ method?: string; range?: string }> = [];
  let cancelCalled = 0;

  const fetch405Fallback: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ method: init?.method, range: headers.range ?? headers.Range });
    if (init?.method === 'HEAD') {
      return {
        ok: false,
        status: 405,
        async json() {
          return {};
        },
      };
    }
    return {
      ok: true,
      status: 206,
      async json() {
        return {};
      },
      body: {
        cancel() {
          cancelCalled += 1;
        },
      },
    };
  };

  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl: fetch405Fallback }),
    '0.16.46',
  );
  assert.deepEqual(seen, [
    { method: 'HEAD', range: undefined },
    { method: 'GET', range: 'bytes=0-0' },
  ]);
  assert.equal(cancelCalled, 1, 'Range GET response body must be cancelled immediately');

  // When 501 fallback GET returns 404, version is withheld (null) and body is cancelled
  let cancelOn404 = 0;
  const fetch501Then404: FetchLike = async (input, init) => {
    if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    if (init?.method === 'HEAD') {
      return {
        ok: false,
        status: 501,
        async json() {
          return {};
        },
      };
    }
    return {
      ok: false,
      status: 404,
      async json() {
        return {};
      },
      body: {
        cancel() {
          cancelOn404 += 1;
        },
      },
    };
  };
  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl: fetch501Then404 }),
    null,
  );
  assert.equal(cancelOn404, 1);
});

test('dist.tarball preflight enforces SSRF guards: metadata IP, non-loopback HTTP, DNS rebind, cross-origin URL & redirect', async () => {
  // 1. Metadata IP in dist.tarball (http & https) must be rejected before issuing HEAD
  for (const badTarball of [
    'http://169.254.169.254/latest/meta-data/iam',
    'https://169.254.169.254/pkg.tgz',
    'http://registry.example.test/@ai-pier/cli/-/cli-0.16.46.tgz',
    'https://evil.other.test/@ai-pier/cli/-/cli-0.16.46.tgz',
  ]) {
    let headAttempted = false;
    const fetchImpl: FetchLike = async (input, init) => {
      if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', badTarball);
      if (init?.method === 'HEAD') headAttempted = true;
      return {
        ok: true,
        status: 200,
        async json() {
          return {};
        },
      };
    };
    await assert.rejects(
      () => fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, { fetchImpl }),
      /Unsafe registry host rejected|Insecure non-loopback HTTP registry rejected|Tarball cross-origin URL rejected/,
    );
    assert.equal(headAttempted, false, `must block ${badTarball} before HEAD request`);
  }

  // 2. Cross-origin redirect during tarball HEAD must be rejected
  await assert.rejects(
    () =>
      fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
        fetchImpl: async (input, init) => {
          if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
          assert.equal(init?.method, 'HEAD');
          return {
            ok: false,
            status: 302,
            headers: {
              get: (k) =>
                k.toLowerCase() === 'location' ? 'https://evil.other.test/payload.tgz' : null,
            },
            async json() {
              return {};
            },
          };
        },
      }),
    /Tarball cross-origin redirect rejected/,
  );

  // 3. Metadata IP redirect during tarball HEAD must be rejected
  await assert.rejects(
    () =>
      fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
        fetchImpl: async (input) => {
          if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
          return {
            ok: false,
            status: 302,
            headers: {
              get: (k) => (k.toLowerCase() === 'location' ? 'http://169.254.169.254/latest' : null),
            },
            async json() {
              return {};
            },
          };
        },
      }),
    /Unsafe registry host rejected/,
  );

  // 4. DNS rebinding on tarball HEAD probe (packument passes on lookup #1, tarball resolves to 169.254.169.254 on lookup #2)
  let lookupCount = 0;
  let headCalled = false;
  await assert.rejects(
    () =>
      fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
        lookupImpl: async () => {
          lookupCount += 1;
          return lookupCount === 1
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '169.254.169.254', family: 4 }];
        },
        fetchImpl: async (input, init) => {
          if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
          if (init?.method === 'HEAD') headCalled = true;
          return {
            ok: true,
            status: 200,
            async json() {
              return {};
            },
          };
        },
      }),
    /Unsafe registry DNS resolution rejected/,
  );
  assert.equal(headCalled, false, 'must block DNS-rebound tarball host before HEAD');
});
