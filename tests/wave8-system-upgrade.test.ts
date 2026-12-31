import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { chromium } from 'playwright';
import {
  ensureBackgroundDaemon,
  isLocalDaemonReachable,
  readLiveDaemonPid,
  stopBackgroundDaemon,
} from '../apps/daemon/src/daemon-control.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  ShutdownBarrier,
  detectFatalOomInLogSince,
  readUpgradeCircuitState,
} from '../apps/daemon/src/lifecycle/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { ShutdownPhases } from '../apps/daemon/src/shutdown-phases.ts';
import { runGuardedUpgrade, verifyStartedDaemon } from '../apps/daemon/src/upgrade-guard.ts';
import { readUpgrade } from '../apps/daemon/src/upgrade-state.ts';
import {
  RECOVERY_BACKOFF_SCHEDULE_MS,
  RecoveryController,
  computeRecoveryDelayMs,
  isSafeSameOriginUrl,
  parseReadyzResponse,
  parseRetryAfterHeader,
  tryAcquireMaintenanceReloadLock,
  clearMaintenanceReloadLock,
  saveRecoveryUiState,
  consumeRecoveryUiState,
} from '../apps/web/src/maintenance/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  assertPidExited,
  createIsolatedUpgradeWorkspace,
  waitUntil,
} from './fixtures/wave8-system/isolation.ts';
import { createDrainDbPluginFixture } from './fixtures/wave8-system/plugin-db-fixture.ts';

function buildCandidateScript(options: {
  version: string;
  epoch: string;
  readyzStatus?: number;
  sessionsStatus?: number;
  crashAfterMs?: number;
  emitOomLog?: boolean;
}): string {
  return `import { createServer } from 'node:http';
const version = ${JSON.stringify(options.version)};
const epoch = ${JSON.stringify(options.epoch)};
const readyzStatus = ${JSON.stringify(options.readyzStatus ?? 200)};
const sessionsStatus = ${JSON.stringify(options.sessionsStatus ?? 200)};
const crashAfterMs = ${JSON.stringify(options.crashAfterMs ?? 0)};
const emitOomLog = ${JSON.stringify(options.emitOomLog ?? false)};
const server = createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('X-Pier-Instance-Id', epoch);
  if (path === '/readyz') {
    res.statusCode = readyzStatus;
    res.end(JSON.stringify(readyzStatus === 200 ? { ok: true, status: 'ready' } : { ok: false, status: 'not_ready' }));
    return;
  }
  if (path === '/api/sessions') {
    res.statusCode = sessionsStatus;
    res.end(JSON.stringify(sessionsStatus === 200 ? { sessions: [], issues: [] } : { error: { code: 'internal_error', message: 'boom' } }));
    return;
  }
  if (path === '/api/plugins/diagnostics') {
    res.statusCode = 200;
    res.end(JSON.stringify({ loaded: [], failures: [], skipped: [] }));
    return;
  }
  res.statusCode = 200;
  res.end(JSON.stringify({ enabled: false }));
});
server.listen(Number(process.env.PIER_PORT), '127.0.0.1', () => {
  process.send?.({ type: 'pier.ready', version });
  if (emitOomLog) {
    console.error('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory');
  }
  if (crashAfterMs > 0) {
    setTimeout(() => process.exit(137), crashAfterMs);
  }
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;
}

// ---------------------------------------------------------------------------
// U1: Atomic Shutdown Drain Barrier & Reverse-Dependency Teardown Order
// ---------------------------------------------------------------------------
test('U1: atomic shutdown barrier drains in-flight plugin SQLite + nested inject before plugin dispose, broker detach, and storage close (0 500s, 0 database is not open)', async (t) => {
  const ws = await createIsolatedUpgradeWorkspace(t, 'pier-wave8-u1-');
  const journal = new SendJournal(ws.stateDir);
  const service = new PierService([], () => true);
  const pluginFixture = createDrainDbPluginFixture(ws.stateDir);
  const phases = new ShutdownPhases({ drainTimeoutMs: 3_000, retryAfterSec: 3 });

  let brokerDetachedAt: number | undefined;
  let storageClosedAt: number | undefined;
  let enteredBeforeTransport!: () => void;
  const beforeTransportEntered = new Promise<void>((resolve) => {
    enteredBeforeTransport = resolve;
  });
  let releaseBeforeTransport!: () => void;
  const beforeTransportGate = new Promise<void>((resolve) => {
    releaseBeforeTransport = resolve;
  });
  let markBeforeTransportFinished!: () => void;
  const beforeTransportFinished = new Promise<void>((resolve) => {
    markBeforeTransportFinished = resolve;
  });

  phases.register(
    'beforeTransport',
    'u1-hold-live-socket-for-draining-probes',
    async () => {
      enteredBeforeTransport();
      await beforeTransportGate;
    },
    5,
  );
  phases.register(
    'beforeTransport',
    'u1-after-all-before-transport-hooks',
    () => {
      markBeforeTransportFinished();
    },
    99,
  );
  phases.register(
    'afterTransport',
    'u1-observe-storage-closed',
    () => {
      storageClosedAt = performance.now();
    },
    105,
  );

  const app = buildServer({
    service,
    journal,
    plugins: [pluginFixture.plugin],
    shutdownPhases: phases,
    onPreClose: async () => {
      brokerDetachedAt = performance.now();
    },
  });
  t.after(async () => {
    releaseBeforeTransport();
    pluginFixture.release();
    await app.close();
  });

  const baseUrl = await app.listen({ host: '127.0.0.1', port: ws.port });
  const authHeader = { Authorization: `Bearer ${journal.token}` };

  // Open a real SSE stream to verify long-lived SSE never stalls finite-request draining.
  const sseAbort = new AbortController();
  const sseResponse = await fetch(`${baseUrl}/api/events`, {
    headers: { ...authHeader, Accept: 'text/event-stream' },
    signal: sseAbort.signal,
  });
  assert.equal(sseResponse.status, 200);
  t.after(() => sseAbort.abort());

  // Start an in-flight plugin request that will perform BOTH a nested internal app.inject()
  // AND a real SQLite read AFTER beforeTransport completes.
  const inFlightPromise = fetch(`${baseUrl}/api/plugins/wave8-drain-db/nested-inject-read`, {
    headers: authHeader,
  });
  await pluginFixture.entered;

  // Trigger shutdown while the request is actively suspended inside its handler.
  const closePromise = app.close();
  assert.equal(phases.draining, true);
  assert.equal(phases.barrier.isAdmitting(), false);
  await beforeTransportEntered;

  // Probe /readyz, /healthz, new API GET/POST, spoofed internal headers, and browser HTML nav
  // concurrently over the live HTTP listener while draining.
  const [readyzRes, healthzRes, newApiGet, newApiPost, spoofedInternal, navHtmlRes] =
    await Promise.all([
      fetch(`${baseUrl}/readyz`),
      fetch(`${baseUrl}/healthz`),
      fetch(`${baseUrl}/api/sessions`, { headers: authHeader }),
      fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: '{}',
      }),
      fetch(`${baseUrl}/api/plugins/wave8-drain-db/inner-db`, {
        headers: {
          ...authHeader,
          'x-pier-internal-secret': 'forged-external-secret',
          'x-pier-agent-tool': '1',
        },
      }),
      fetch(`${baseUrl}/`, { headers: { Accept: 'text/html,application/xhtml+xml' } }),
    ]);

  assert.equal(readyzRes.status, 503);
  assert.deepEqual(await readyzRes.json(), { ok: false, status: 'shutting_down' });
  assert.equal(readyzRes.headers.get('x-pier-maintenance'), '1');
  assert.equal(readyzRes.headers.get('x-pier-ready'), '0');
  assert.equal(readyzRes.headers.get('retry-after'), '3');
  assert.equal(readyzRes.headers.get('cache-control'), 'no-store');

  assert.equal(healthzRes.status, 200);

  for (const rejected of [newApiGet, newApiPost, spoofedInternal]) {
    assert.equal(rejected.status, 503, 'new external business traffic must receive 503');
    assert.equal(rejected.headers.get('retry-after'), '3');
    assert.equal(rejected.headers.get('cache-control'), 'no-store');
    assert.equal(rejected.headers.get('x-pier-maintenance'), '1');
    const body = (await rejected.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'server_shutting_down');
  }

  assert.equal(navHtmlRes.status, 503);
  assert.equal(navHtmlRes.headers.get('cache-control'), 'no-store');
  assert.equal(navHtmlRes.headers.get('x-pier-maintenance'), '1');
  assert.equal(navHtmlRes.headers.get('retry-after'), '3');
  assert.match(navHtmlRes.headers.get('content-type') ?? '', /^text\/html\b/);
  assert.match(
    navHtmlRes.headers.get('content-security-policy') ?? '',
    /script-src 'sha256-[A-Za-z0-9+/=]+'/,
  );
  const navHtml = await navHtmlRes.text();
  assert.ok(navHtml.includes('data-testid="pier-maintenance-page"'));
  assert.ok(navHtml.includes('服务升级重启中，自动恢复…'));

  // Complete ALL beforeTransport (preClose) hooks while the in-flight request is STILL paused:
  // plugin SQLite DB and Broker MUST still be alive!
  releaseBeforeTransport();
  await beforeTransportFinished;
  assert.equal(pluginFixture.isDbOpen(), true, 'plugin SQLite DB must stay open after preClose');
  assert.equal(brokerDetachedAt, undefined, 'broker must not detach during preClose');

  // Release the already-admitted request and assert zero 500s / zero database-is-not-open!
  pluginFixture.release();
  const inFlightRes = await inFlightPromise;
  assert.equal(inFlightRes.status, 200, 'in-flight request must finish cleanly with 200');
  const inFlightJson = (await inFlightRes.json()) as {
    ok: boolean;
    subStatus: number;
    subBody: { innerOk?: boolean; value?: string };
    value: string;
  };
  assert.equal(inFlightJson.ok, true);
  assert.equal(inFlightJson.value, 'alive-row');
  assert.equal(inFlightJson.subStatus, 200);
  assert.equal(inFlightJson.subBody.innerOk, true);
  assert.equal(inFlightJson.subBody.value, 'alive-row');

  await closePromise;

  // Verify strict reverse-dependency teardown order:
  // in-flight DB read -> plugin dispose -> broker detach -> storage close!
  assert.ok(pluginFixture.timeline.inFlightDbReadAt !== undefined);
  assert.ok(pluginFixture.timeline.pluginClosedAt !== undefined);
  assert.ok(brokerDetachedAt !== undefined);
  assert.ok(storageClosedAt !== undefined);
  assert.ok(
    pluginFixture.timeline.inFlightDbReadAt <= pluginFixture.timeline.pluginClosedAt,
    'plugin must not dispose before in-flight DB read finishes',
  );
  assert.ok(
    pluginFixture.timeline.pluginClosedAt <= brokerDetachedAt,
    'broker must not detach before plugin disposal finishes',
  );
  assert.ok(
    brokerDetachedAt <= storageClosedAt,
    'storage must not close before broker detach finishes',
  );
  assert.equal(pluginFixture.isDbOpen(), false, 'plugin DB must close cleanly after drain');
});

test('U1b: shutdown barrier timeout triggers cooperative cancel and refuses to dispose actively-held plugin DB', async () => {
  const barrier = new ShutdownBarrier({ drainTimeoutMs: 80, cancelGraceMs: 40 });
  const stuckLease = barrier.tryAdmit({
    kind: 'task',
    label: 'plugin-stuck-job',
    resource: 'plugin',
  });
  assert.ok(stuckLease);

  barrier.stopIntake('test_timeout');
  assert.equal(barrier.tryAdmit({ kind: 'request', label: 'late-external' }), undefined);

  const report = await barrier.drain();
  assert.equal(report.drained, false);
  assert.equal(report.timedOut, true);
  assert.equal(report.remaining, 1);
  assert.equal(stuckLease.signal.aborted, true, 'timeout must fire cooperative cancel signal');
  assert.equal(report.heldResources.has('plugin'), true);
  assert.equal(report.pending[0]?.label, 'plugin-stuck-job');

  stuckLease.release();
  assert.equal(barrier.activeCount(), 0);
});

// ---------------------------------------------------------------------------
// U2: PWA Service Worker Maintenance Fallback & Unified Recovery Controller
// ---------------------------------------------------------------------------
test('U2a: built sw.js serves strict-CSP no-store maintenance HTML on network failure or marked 503 while preserving 401/403/404/500/redirects/share/API', async () => {
  const swSource = await readFile(resolve('apps/web/dist/sw.js'), 'utf8');
  assert.match(swSource, /const MAINTENANCE_SCRIPT_SHA256 = '[A-Za-z0-9+/=]{43,44}';/);
  assert.ok(!swSource.includes("MAINTENANCE_SCRIPT_SHA256 = 'dev'"));

  const listeners = new Map<string, (event: unknown) => void>();
  const cacheBuckets = new Map<string, Map<string, unknown>>();
  let fetchImpl: (request: { url: string }) => Promise<Response> = async () =>
    new Response('<html>ok</html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });

  const sandbox = {
    URL,
    URLSearchParams,
    Headers,
    Response,
    caches: {
      keys: async () => [...cacheBuckets.keys()],
      delete: async (name: string) => cacheBuckets.delete(name),
      open: async (name: string) => {
        let bucket = cacheBuckets.get(name);
        if (!bucket) {
          bucket = new Map();
          cacheBuckets.set(name, bucket);
        }
        return {
          match: async (req: { url: string }) => bucket!.get(req.url),
          put: async (req: { url: string }, res: unknown) => {
            bucket!.set(req.url, res);
          },
        };
      },
    },
    fetch: (req: { url: string }) => fetchImpl(req),
    self: {
      registration: { scope: 'https://pier.example.com/', showNotification: async () => {} },
      skipWaiting: () => {},
      clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
    },
  };
  vm.runInNewContext(swSource, sandbox);

  const onFetch = listeners.get('fetch')!;
  assert.ok(onFetch);

  async function dispatchNav(url: string, headers = new Headers()) {
    let responsePromise: Promise<Response> | undefined;
    onFetch({
      request: { method: 'GET', mode: 'navigate', url, headers },
      respondWith(p: Promise<Response>) {
        responsePromise = p;
      },
      waitUntil() {},
    });
    if (!responsePromise) return { intercepted: false as const };
    return { intercepted: true as const, response: await responsePromise };
  }

  // 1. Excluded routes must NEVER be intercepted by SW navigation handler.
  for (const excludedUrl of [
    'https://pier.example.com/share/abc123',
    'https://pier.example.com/api/sessions',
    'https://pier.example.com/assets/main-12345678.js',
    'https://pier.example.com/?share=abc123',
    'https://pier.example.com/?invite=secret',
    'https://pier.example.com/?token=secret',
    'https://pier.example.com/?download=1',
    'https://pier.example.com/#share=abc123',
    'https://pier.example.com/#/pair?code=123',
    'https://other-origin.example/',
  ]) {
    const res = await dispatchNav(excludedUrl);
    assert.equal(res.intercepted, false, `must NOT intercept ${excludedUrl}`);
  }
  assert.equal(
    (
      await dispatchNav(
        'https://pier.example.com/',
        new Headers({ Authorization: 'Bearer secret' }),
      )
    ).intercepted,
    false,
  );

  // 2. Real 401/403/404/ordinary 500/302/unmarked 503 MUST pass through verbatim without swallowing.
  for (const status of [200, 302, 401, 403, 404, 500, 503]) {
    fetchImpl = async () =>
      new Response(`raw-status-${status}`, {
        status,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    const out = await dispatchNav('https://pier.example.com/?view=plugins');
    assert.equal(out.intercepted, true);
    assert.equal(out.response.status, status);
    assert.equal(await out.response.text(), `raw-status-${status}`);
  }
  assert.equal(cacheBuckets.size, 0, 'SW must NEVER cache HTML navigation responses');

  // 3. Marked 503 (X-Pier-Maintenance: 1) returns embedded maintenance HTML with Retry-After + strict CSP.
  fetchImpl = async () =>
    new Response('draining', {
      status: 503,
      headers: { 'x-pier-maintenance': '1', 'retry-after': '4' },
    });
  const maintOut = await dispatchNav('https://pier.example.com/');
  assert.equal(maintOut.intercepted, true);
  assert.equal(maintOut.response.status, 503);
  assert.equal(maintOut.response.headers.get('cache-control'), 'no-store');
  assert.equal(maintOut.response.headers.get('retry-after'), '4');
  assert.equal(maintOut.response.headers.get('x-pier-maintenance'), '1');
  const csp = maintOut.response.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
  assert.ok(
    !csp.includes("script-src 'unsafe-inline'"),
    'script-src must never allow unsafe-inline',
  );
  const maintHtml = await maintOut.response.text();
  assert.ok(maintHtml.includes('服务升级重启中，自动恢复…'));
  assert.equal(cacheBuckets.size, 0, 'maintenance fallback must never populate cache storage');

  // 4. Network error (ERR_CONNECTION_REFUSED) returns embedded maintenance HTML.
  fetchImpl = async () => {
    throw new TypeError('Failed to fetch');
  };
  const netFailOut = await dispatchNav('https://pier.example.com/index.html');
  assert.equal(netFailOut.intercepted, true);
  assert.equal(netFailOut.response.status, 503);
  assert.equal(netFailOut.response.headers.get('x-pier-maintenance-source'), 'service-worker');
  assert.ok((await netFailOut.response.text()).includes('data-testid="pier-maintenance-page"'));
});

test('U2b: unified RecoveryController enforces backoff 0.5->8s ±20%, Retry-After, single in-flight probe, real readyz validation, and reload-loop guard', async () => {
  assert.deepEqual([...RECOVERY_BACKOFF_SCHEDULE_MS], [500, 1000, 2000, 4000, 8000]);

  // Verify ±20% jitter bounds & cap at 8s.
  assert.equal(computeRecoveryDelayMs({ attempt: 0, random: () => 0 }), 400);
  assert.equal(computeRecoveryDelayMs({ attempt: 0, random: () => 1 }), 600);
  assert.equal(computeRecoveryDelayMs({ attempt: 4, random: () => 0.5 }), 8000);
  assert.equal(computeRecoveryDelayMs({ attempt: 9, random: () => 0.5 }), 8000);
  // Hidden tabs slow down 3x; Retry-After dominates smaller backoff.
  assert.equal(computeRecoveryDelayMs({ attempt: 0, hidden: true, random: () => 0.5 }), 1500);
  assert.equal(computeRecoveryDelayMs({ attempt: 0, retryAfterMs: 4000, random: () => 0.5 }), 4000);
  assert.equal(parseRetryAfterHeader('5'), 5000);
  assert.equal(parseRetryAfterHeader('invalid'), 0);

  // Reject 200 HTML, 503 maintenance, 401/403; accept only real 200 JSON { ok: true, status: 'ready' }.
  const html200 = await parseReadyzResponse(
    new Response('<html>200</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  );
  assert.equal(html200.ready, false);

  const auth401 = await parseReadyzResponse(new Response('{}', { status: 401 }));
  assert.equal(auth401.ready, false);
  assert.equal(auth401.authStatus, 401);

  const ready200 = await parseReadyzResponse(
    new Response(JSON.stringify({ ok: true, status: 'ready' }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-pier-instance-id': 'gen-abc',
        'x-pier-web-build': 'build-999',
      },
    }),
  );
  assert.equal(ready200.ready, true);
  if (ready200.ready) {
    assert.equal(ready200.instanceId, 'gen-abc');
    assert.equal(ready200.webBuildId, 'build-999');
  }

  // Single in-flight coalescing across concurrent probe callers!
  let fetchCount = 0;
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((r) => {
    releaseFetch = r;
  });
  const controller = new RecoveryController({
    origin: () => 'https://pier.example.com',
    basePath: () => '/',
    isDocumentHidden: () => false,
    fetchImpl: async () => {
      fetchCount += 1;
      await fetchGate;
      return new Response(JSON.stringify({ ok: true, status: 'ready' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-pier-instance-id': 'gen-single' },
      });
    },
  });
  const concurrent = Promise.all([
    controller.probeReadyNow(),
    controller.probeReadyNow(),
    controller.probeReadyNow(),
    controller.probeReadyNow(),
  ]);
  releaseFetch();
  const outcomes = await concurrent;
  assert.equal(fetchCount, 1, 'concurrent callers must coalesce onto a single in-flight probe');
  assert.ok(outcomes.every((o) => o.ready === true));
  assert.equal(controller.getSnapshot().lastInstanceId, 'gen-single');

  // Same-origin safety & reload-loop guard + non-sensitive UI anchor preservation.
  assert.equal(
    isSafeSameOriginUrl('https://pier.example.com/?view=plugins', 'https://pier.example.com'),
    true,
  );
  assert.equal(isSafeSameOriginUrl('https://evil.example.com/', 'https://pier.example.com'), false);
  assert.equal(isSafeSameOriginUrl('javascript:alert(1)', 'https://pier.example.com'), false);

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
  };
  assert.equal(tryAcquireMaintenanceReloadLock('gen-1', { storage, nowMs: 1_000 }), true);
  assert.equal(
    tryAcquireMaintenanceReloadLock('gen-1', { storage, nowMs: 5_000 }),
    false,
    'same generation must never reload-loop within guard window',
  );
  assert.equal(tryAcquireMaintenanceReloadLock('gen-2', { storage, nowMs: 5_000 }), true);
  clearMaintenanceReloadLock('gen-3', { storage });

  saveRecoveryUiState(
    { selectedSessionId: 'sess-42', scrollTop: 320, view: 'console' },
    { storage, nowMs: 10_000 },
  );
  const restored = consumeRecoveryUiState({ storage, nowMs: 11_000 });
  assert.equal(restored?.selectedSessionId, 'sess-42');
  assert.equal(restored?.scrollTop, 320);
  assert.equal(consumeRecoveryUiState({ storage, nowMs: 11_000 }), undefined);
});

test(
  'U2c: real Chromium Playwright SW maintenance transition on TCP outage recovers automatically without ERR_CONNECTION_REFUSED in light/dark & 1440px/390px',
  { timeout: 90_000 },
  async (t) => {
    const ws = await createIsolatedUpgradeWorkspace(t, 'pier-wave8-u2-web-');
    const webDist = resolve('apps/web/dist');

    const startInstance = async () => {
      const journal = new SendJournal(ws.stateDir);
      const service = new PierService([], () => true);
      const app = buildServer({ service, journal, webRoot: webDist });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: ws.port });
      return { app, journal, baseUrl };
    };

    let instance = await startInstance();
    t.after(async () => {
      await instance.app.close();
    });

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const scenarios = [
      { name: 'desktop-light', viewport: { width: 1440, height: 900 }, theme: 'light' as const },
      { name: 'mobile-dark-390', viewport: { width: 390, height: 844 }, theme: 'dark' as const },
      { name: 'mobile-light-390', viewport: { width: 390, height: 844 }, theme: 'light' as const },
    ];

    for (const sc of scenarios) {
      const context = await browser.newContext({
        viewport: sc.viewport,
        colorScheme: sc.theme,
        serviceWorkers: 'allow',
        locale: 'zh-CN',
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.addInitScript((th) => {
        localStorage.setItem('ai-pier.theme', th);
        localStorage.setItem('ai-pier.wave8.draft-check', 'keep-my-draft-text');
      }, sc.theme);

      const postUrlsDuringRecovery: string[] = [];
      page.on('request', (req) => {
        if (req.method() === 'POST') postUrlsDuringRecovery.push(req.url());
      });

      const deepUrl = `${instance.baseUrl}/?view=plugins#token=${encodeURIComponent(instance.journal.token)}`;
      await page.goto(deepUrl);
      await page.locator('.app-frame').waitFor();
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, {
        timeout: 15_000,
      });

      // Completely shut down the daemon so loopback TCP refuses connections (true restart gap!).
      postUrlsDuringRecovery.length = 0;
      await instance.app.close();

      // Reload the controlled page WHILE the daemon is down!
      const navResponse = await page.reload({ waitUntil: 'domcontentloaded' });
      assert.equal(navResponse?.status(), 503, `${sc.name}: SW must serve 503 maintenance HTML`);
      assert.equal(navResponse?.headers()['cache-control'], 'no-store');
      assert.equal(navResponse?.headers()['x-pier-maintenance'], '1');
      assert.equal(navResponse?.headers()['x-pier-maintenance-source'], 'service-worker');
      assert.ok(
        !page.url().startsWith('chrome-error://'),
        `${sc.name}: must never show chrome-error / ERR_CONNECTION_REFUSED`,
      );

      const maintCard = page.getByTestId('pier-maintenance-page');
      await maintCard.waitFor({ state: 'visible' });
      assert.match((await maintCard.textContent()) ?? '', /服务升级重启中，自动恢复/);
      assert.equal(await page.locator('html').getAttribute('data-theme'), sc.theme);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${sc.name}: maintenance page overflowed by ${overflow}px`);

      // Verify SW caches NEVER store HTML, API, or session content.
      const cachedPaths = await page.evaluate(async () => {
        const keys = await caches.keys();
        const paths: string[] = [];
        for (const key of keys) {
          const cache = await caches.open(key);
          for (const req of await cache.keys()) {
            paths.push(new URL(req.url).pathname);
          }
        }
        return paths;
      });
      for (const forbidden of ['/', '/index.html', '/readyz', '/api/sessions', '/sw.js']) {
        assert.equal(
          cachedPaths.includes(forbidden),
          false,
          `${sc.name}: cache must not contain ${forbidden}`,
        );
      }

      // Zero POST requests of any kind may fire while the daemon is down on the maintenance page.
      assert.deepEqual(
        postUrlsDuringRecovery,
        [],
        `${sc.name}: maintenance outage must issue 0 POST requests`,
      );

      // Restart daemon on the SAME port -> maintenance page auto-recovers with ZERO clicks!
      const recoverStart = performance.now();
      instance = await startInstance();
      await page.locator('.app-frame').waitFor({ state: 'visible', timeout: 15_000 });
      const recoverElapsedMs = performance.now() - recoverStart;
      assert.ok(recoverElapsedMs < 12_000, `${sc.name}: recovery took ${recoverElapsedMs}ms`);

      // Verify draft persistence, deep link preserved, and ZERO business POST replays!
      // Exclude only the idempotent PWA HttpOnly cookie session refresh on recovered cold boot.
      assert.equal(
        await page.evaluate(() => localStorage.getItem('ai-pier.wave8.draft-check')),
        'keep-my-draft-text',
      );
      assert.ok(page.url().includes('view=plugins'), `${sc.name}: deep link query must survive`);
      const businessPostUrls = postUrlsDuringRecovery.filter(
        (url) => new URL(url).pathname !== '/api/access/session/refresh',
      );
      assert.deepEqual(
        businessPostUrls,
        [],
        `${sc.name}: recovery must never replay business POST writes`,
      );

      await context.close();
    }
  },
);

// ---------------------------------------------------------------------------
// U3: upgrade-guard Real Servability Gate, Early Crash/OOM & Circuit Breaker
// ---------------------------------------------------------------------------
test(
  'U3: upgrade-guard records full stage timeline, catches early crash/OOM/unready catalog, and trips circuit breaker on repeated failures',
  { timeout: 60_000 },
  async (t) => {
    const ws = await createIsolatedUpgradeWorkspace(t, 'pier-wave8-u3-');
    const stableV1 = join(ws.root, 'candidate-v1.mjs');
    const stableV2 = join(ws.root, 'candidate-v2.mjs');
    const earlyCrashEntry = join(ws.root, 'candidate-crash.mjs');
    const unreadyEntry = join(ws.root, 'candidate-unready.mjs');
    const oomEntry = join(ws.root, 'candidate-oom.mjs');

    await Promise.all([
      writeFile(stableV1, buildCandidateScript({ version: '1.0.0', epoch: 'epoch-v1' })),
      writeFile(stableV2, buildCandidateScript({ version: '2.0.0', epoch: 'epoch-v2' })),
      writeFile(
        earlyCrashEntry,
        buildCandidateScript({ version: '2.1.0', epoch: 'epoch-crash', crashAfterMs: 350 }),
      ),
      writeFile(
        unreadyEntry,
        buildCandidateScript({ version: '2.2.0', epoch: 'epoch-unready', readyzStatus: 503 }),
      ),
      writeFile(
        oomEntry,
        buildCandidateScript({ version: '2.3.0', epoch: 'epoch-oom', emitOomLog: true }),
      ),
    ]);

    // 1. Start initial v1 managed daemon.
    const initial = await ensureBackgroundDaemon(stableV1, {
      stateDir: ws.stateDir,
      port: ws.port,
      timeoutMs: 5_000,
    });
    assert.equal(initial.started, true);
    assert.ok(initial.pid);

    // 2. Successful upgrade records complete stageHistory:
    //    preparing -> draining -> drained -> starting -> serving -> verified!
    const upgraded = await runGuardedUpgrade({
      stateDir: ws.stateDir,
      port: ws.port,
      targetVersion: '2.0.0',
      current: { entry: stableV1, version: '1.0.0' },
      install: async () => ({ entry: stableV2, version: '2.0.0' }),
      verifyOptions: { stabilityWindowMs: 400, stabilitySampleIntervalMs: 100 },
    });
    assert.ok(upgraded.pid && upgraded.pid !== initial.pid);
    assertPidExited(initial.pid);

    const completedState = readUpgrade(ws.stateDir);
    assert.ok(completedState);
    assert.equal(completedState.phase, 'completed');
    assert.equal(completedState.lifecycleStage, 'verified');
    assert.equal(completedState.epoch, 'epoch-v2');
    assert.ok(completedState.operationId);
    assert.equal(completedState.verification?.pidStable, true);
    assert.equal(completedState.verification?.readyzOk, true);
    assert.equal(completedState.verification?.oomDetected, false);
    const stages = completedState.stageHistory?.map((s) => s.stage) ?? [];
    for (const requiredStage of [
      'preparing',
      'draining',
      'drained',
      'starting',
      'serving',
      'verified',
    ]) {
      assert.ok(
        stages.includes(requiredStage as (typeof stages)[number]),
        `stageHistory missing ${requiredStage}: ${JSON.stringify(stages)}`,
      );
    }

    // 3. Early crash mid-stability window fails in <1s, NEVER marks completed, rolls back cleanly!
    const crashStart = performance.now();
    await assert.rejects(
      runGuardedUpgrade({
        stateDir: ws.stateDir,
        port: ws.port,
        targetVersion: '2.1.0',
        current: { entry: stableV2, version: '2.0.0' },
        install: async () => ({ entry: earlyCrashEntry, version: '2.1.0' }),
        circuitBreakerThreshold: 2,
        verifyOptions: { stabilityWindowMs: 2_000, stabilitySampleIntervalMs: 100 },
      }),
      /daemon exited during verification/,
    );
    const crashDetectedMs = performance.now() - crashStart;
    assert.ok(crashDetectedMs < 6_000, `early crash + rollback took ${crashDetectedMs}ms`);
    const afterCrash = readUpgrade(ws.stateDir);
    assert.equal(afterCrash?.phase, 'rolled_back');
    assert.notEqual(afterCrash?.lifecycleStage, 'verified');
    assert.equal(afterCrash?.circuitBreaker?.consecutiveFailures, 1);
    assert.equal(afterCrash?.circuitBreaker?.tripped, false);

    // 4. Second failure (unready /readyz = 503) fails verification AND trips circuit breaker (threshold=2)!
    await assert.rejects(
      runGuardedUpgrade({
        stateDir: ws.stateDir,
        port: ws.port,
        targetVersion: '2.2.0',
        current: { entry: stableV2, version: '2.0.0' },
        install: async () => ({ entry: unreadyEntry, version: '2.2.0' }),
        circuitBreakerThreshold: 2,
        verifyOptions: {
          maxAttempts: 2,
          retryDelayMs: 50,
          stabilityWindowMs: 300,
          stabilitySampleIntervalMs: 100,
        },
      }),
      /health probe \/readyz failed \(503\)/,
    );
    const circuit = readUpgradeCircuitState(ws.stateDir);
    assert.equal(circuit.consecutiveFailures, 2);
    assert.equal(circuit.tripped, true);

    // 5. Third attempt with tripped circuit breaker stops immediately WITHOUT killing the running daemon!
    const livePidBeforeTrip = readLiveDaemonPid(ws.stateDir);
    assert.ok(livePidBeforeTrip);
    await assert.rejects(
      runGuardedUpgrade({
        stateDir: ws.stateDir,
        port: ws.port,
        targetVersion: '2.2.0',
        current: { entry: stableV2, version: '2.0.0' },
        install: async () => ({ entry: stableV2, version: '2.0.0' }),
        circuitBreakerThreshold: 2,
      }),
      /circuit breaker open/,
    );
    assert.equal(
      readLiveDaemonPid(ws.stateDir),
      livePidBeforeTrip,
      'open circuit breaker must leave healthy daemon untouched',
    );
    assert.equal(await isLocalDaemonReachable(ws.port), true);

    // 6. Fatal OOM log detection fails verification immediately (never accepts a lucky post-OOM PID).
    const oomLogPath = join(ws.root, 'oom-test.log');
    await writeFile(
      oomLogPath,
      'normal boot line\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n',
    );
    assert.match(detectFatalOomInLogSince(oomLogPath, 0) ?? '', /Allocation failed/i);
    await assert.rejects(
      verifyStartedDaemon({ stateDir: ws.stateDir, port: ws.port }, 9999, false, {
        readPid: () => 9999,
        isReachable: async () => true,
        logFile: oomLogPath,
        logStartOffset: 0,
        stabilityWindowMs: 100,
        stabilitySampleIntervalMs: 50,
      }),
      /daemon OOM detected during verification/,
    );

    // 7. Operator reset (`resetCircuitBreaker: true`) recovers cleanly and resets circuit state.
    const recovered = await runGuardedUpgrade({
      stateDir: ws.stateDir,
      port: ws.port,
      targetVersion: '2.0.0',
      current: { entry: stableV2, version: '2.0.0' },
      install: async () => ({ entry: stableV2, version: '2.0.0' }),
      resetCircuitBreaker: true,
      verifyOptions: { stabilityWindowMs: 300, stabilitySampleIntervalMs: 100 },
    });
    assert.ok(recovered.pid);
    assert.equal(readUpgradeCircuitState(ws.stateDir).tripped, false);
    assert.equal(readUpgradeCircuitState(ws.stateDir).consecutiveFailures, 0);

    await stopBackgroundDaemon(ws.stateDir);
    await waitUntil(() => readLiveDaemonPid(ws.stateDir) === undefined, 'final daemon stopped');
  },
);
