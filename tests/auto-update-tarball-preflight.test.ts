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
const CDN_TARBALL = 'https://cdn.example.test/packages/@ai-pier/cli/-/cli-0.16.46.tgz';
const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function packumentResponse(version: string, tarball?: string) {
  return {
    ok: true,
    status: 200,
    async json() {
      return tarball ? { version, dist: { tarball } } : { version };
    },
  };
}

test('dist.tarball HEAD 200 passes (same-origin & external HTTPS CDN), HEAD 206 is rejected, and packument without dist.tarball remains compatible', async () => {
  const calls: Array<{ url: string; method?: string; headers?: Record<string, string> }> = [];
  const fetch200: FetchLike = async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method, headers });
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    if (url === TARBALL && init?.method === 'HEAD') {
      assert.equal(headers.authorization ?? headers.Authorization, undefined);
      assert.equal(headers.cookie ?? headers.Cookie, undefined);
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
      fetchImpl: fetch200,
      lookupImpl: PUBLIC_DNS,
    }),
    '0.16.46',
  );
  assert.deepEqual(
    calls.map((c) => c.method ?? 'GET'),
    ['GET', 'HEAD'],
  );

  // External HTTPS CDN tarball URL (e.g. mirror registry -> CDN) passes with public DNS and zero credential headers
  const fetchCdnDirect: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', CDN_TARBALL);
    if (url === CDN_TARBALL && init?.method === 'HEAD') {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(
        Object.keys(headers).length,
        0,
        'tarball HEAD must not carry auth/cookie headers',
      );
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
      fetchImpl: fetchCdnDirect,
      lookupImpl: PUBLIC_DNS,
    }),
    '0.16.46',
  );

  // HTTPS redirect from registry -> external HTTPS CDN -> 200 is allowed
  const fetchCdnRedirect: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    if (url === TARBALL && init?.method === 'HEAD') {
      return {
        ok: false,
        status: 302,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? CDN_TARBALL : null) },
        async json() {
          return {};
        },
      };
    }
    if (url === CDN_TARBALL && init?.method === 'HEAD') {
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
      fetchImpl: fetchCdnRedirect,
      lookupImpl: PUBLIC_DNS,
    }),
    '0.16.46',
  );

  // HEAD 206 must NOT be falsely accepted (only HEAD 200 passes; 206 is only valid on Range GET fallback)
  const fetchHead206: FetchLike = async (input, init) => {
    if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
    assert.equal(init?.method, 'HEAD');
    return {
      ok: true,
      status: 206,
      async json() {
        return {};
      },
    };
  };
  assert.equal(
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
      fetchImpl: fetchHead206,
      lookupImpl: PUBLIC_DNS,
    }),
    null,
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

  tarballReady = true;
  const statusAfterReady = await scheduler.checkNow();
  assert.equal(statusAfterReady.hasUpdate, true);
  assert.equal(statusAfterReady.lastKnownLatest, '0.16.46');
  assert.deepEqual(statusAfterReady.skippedVersions, []);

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
    if (url.endsWith('/latest')) return packumentResponse('0.16.46', CDN_TARBALL);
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
    await fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
      fetchImpl: fetch405Fallback,
      lookupImpl: PUBLIC_DNS,
    }),
    '0.16.46',
  );
  assert.deepEqual(seen, [
    { method: 'HEAD', range: undefined },
    { method: 'GET', range: 'bytes=0-0' },
  ]);
  assert.equal(cancelCalled, 1, 'Range GET response body must be cancelled immediately');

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

test('dist.tarball preflight enforces strict SSRF guards: protocol downgrade, metadata/loopback/RFC1918/IPv4-mapped IPv6, redirects, DNS rebind, and loopback same-origin', async () => {
  // 1. Direct tarball URL blocks for remote HTTPS registry
  for (const badTarball of [
    'http://cdn.example.test/pkg.tgz',
    'http://127.0.0.1:8080/pkg.tgz',
    'https://127.0.0.1/pkg.tgz',
    'https://localhost/pkg.tgz',
    'https://[::1]/pkg.tgz',
    'http://169.254.169.254/latest/meta-data/iam',
    'https://169.254.169.254/pkg.tgz',
    'https://[::ffff:169.254.169.254]/pkg.tgz',
    'https://[::ffff:a9fe:a9fe]/pkg.tgz',
    'https://10.0.0.1/pkg.tgz',
    'https://172.16.0.1/pkg.tgz',
    'https://192.168.1.5/pkg.tgz',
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
      /Unsafe registry host rejected|Insecure non-loopback HTTP registry rejected|Insecure non-HTTPS tarball URL rejected|Unsafe tarball host rejected/,
    );
    assert.equal(headAttempted, false, `must block ${badTarball} before HEAD request`);
  }

  // 2. Illegal redirect hops (HTTPS -> HTTP downgrade, metadata, loopback, RFC1918, IPv4-mapped IPv6)
  for (const badLocation of [
    'http://cdn.example.test/downgraded.tgz',
    'http://169.254.169.254/latest',
    'https://127.0.0.1/local.tgz',
    'https://10.1.2.3/private.tgz',
    'https://[::ffff:169.254.169.254]/mapped.tgz',
  ]) {
    await assert.rejects(
      () =>
        fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
          lookupImpl: PUBLIC_DNS,
          fetchImpl: async (input) => {
            if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', TARBALL);
            return {
              ok: false,
              status: 302,
              headers: {
                get: (k) => (k.toLowerCase() === 'location' ? badLocation : null),
              },
              async json() {
                return {};
              },
            };
          },
        }),
      /Unsafe registry host rejected|Insecure non-loopback HTTP registry rejected|Insecure non-HTTPS tarball URL rejected|Unsafe tarball host rejected/,
      `redirect to ${badLocation} must be blocked`,
    );
  }

  // 3. DNS rebinding on external CDN host (resolving to metadata / loopback / RFC1918 / IPv4-mapped IPv6)
  for (const badIp of ['169.254.169.254', '127.0.0.1', '10.0.0.5', '::ffff:169.254.169.254']) {
    let headCalled = false;
    await assert.rejects(
      () =>
        fetchLatestRegistryVersion('@ai-pier/cli', REGISTRY, {
          lookupImpl: async (host) =>
            host === 'cdn.example.test'
              ? [{ address: badIp, family: badIp.includes(':') ? 6 : 4 }]
              : [{ address: '93.184.216.34', family: 4 }],
          fetchImpl: async (input, init) => {
            if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', CDN_TARBALL);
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
      /Unsafe tarball DNS resolution rejected/,
      `DNS rebinding to ${badIp} must be rejected`,
    );
    assert.equal(headCalled, false, `must block DNS-rebound ${badIp} before HEAD`);
  }

  // 4. Loopback registry maintains strict same-origin (no local port hopping or cross-origin jump)
  const loopbackRegistry = 'http://127.0.0.1:4873/';
  for (const escapedUrl of ['http://127.0.0.1:9999/secret.tgz', CDN_TARBALL]) {
    let headCalled = false;
    await assert.rejects(
      () =>
        fetchLatestRegistryVersion('@ai-pier/cli', loopbackRegistry, {
          fetchImpl: async (input, init) => {
            if (String(input).endsWith('/latest')) return packumentResponse('0.16.46', escapedUrl);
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
      /Tarball cross-origin URL rejected/,
    );
    assert.equal(headCalled, false);
  }
});
