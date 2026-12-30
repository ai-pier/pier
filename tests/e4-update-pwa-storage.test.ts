import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { PGlite } from '@electric-sql/pglite';
import { chromium, type Browser, type Page } from 'playwright';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import type { PierPlugin, PluginPostgresDatabaseContext } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { fetchLatestRegistryVersion } from '../apps/daemon/src/auto-update-checker.ts';
import {
  readAutoUpdateState,
  writeAutoUpdateState,
} from '../apps/daemon/src/auto-update-config.ts';
import { createAutoUpdateScheduler } from '../apps/daemon/src/auto-update-scheduler.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { createSqliteHubStorage } from '../apps/daemon/src/storage/sqlite.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import {
  assertNoHorizontalOverflow,
  attachPageGuards,
} from '../scripts/release-confidence/journey-fixture.ts';
import { waitForCondition } from '../scripts/release-confidence/process-harness.ts';

interface PluginRouteRegistrar {
  get(path: string, handler: () => Promise<unknown>): void;
  post<TBody>(path: string, handler: (req: { body: TBody }) => Promise<unknown>): void;
}

async function loadPwaHelpers() {
  const pwaMod = (await import(new URL('../apps/web/build-pwa.mjs', import.meta.url).href)) as {
    buildPwaAssets: (
      webDir: string,
      staging: string,
      opts: { installable: boolean; basePrefix: string },
    ) => Promise<string>;
  };
  const cmpMod = (await import(
    new URL('../apps/web/build-compress.mjs', import.meta.url).href
  )) as {
    precompressBuildOutput: (dir: string) => Promise<unknown>;
  };
  return {
    buildPwaAssets: pwaMod.buildPwaAssets,
    precompressBuildOutput: cmpMod.precompressBuildOutput,
  };
}

const repoRoot = resolve(import.meta.dirname, '..');
const webDir = resolve(repoRoot, 'apps/web');
const webDistDir = resolve(webDir, 'dist');
const QUADRANTS = [
  { width: 1440, height: 900, theme: 'light' as const },
  { width: 1440, height: 900, theme: 'dark' as const },
  { width: 390, height: 844, theme: 'light' as const },
  { width: 390, height: 844, theme: 'dark' as const },
];

function findLocalPrivateIpv4(): string {
  for (const entries of Object.values(networkInterfaces())) {
    for (const info of entries ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(info.address);
      if (!m) continue;
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
        return info.address;
      }
    }
  }
  throw new Error('No non-internal RFC1918 IPv4 interface available');
}

function createEphemeralTlsCerts(dir: string, ip: string) {
  const ext = join(dir, 'san.cnf');
  writeFileSync(ext, `subjectAltName=IP:${ip},IP:127.0.0.1\nbasicConstraints=CA:FALSE\n`);
  const ssl = (args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' });
  ssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(dir, 'ca.key'),
    '-out',
    join(dir, 'ca.pem'),
    '-days',
    '1',
    '-subj',
    '/CN=PierE4CA',
  ]);
  ssl([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(dir, 'srv.key'),
    '-out',
    join(dir, 'srv.csr'),
    '-subj',
    `/CN=${ip}`,
  ]);
  ssl([
    'x509',
    '-req',
    '-in',
    join(dir, 'srv.csr'),
    '-CA',
    join(dir, 'ca.pem'),
    '-CAkey',
    join(dir, 'ca.key'),
    '-CAcreateserial',
    '-out',
    join(dir, 'srv.pem'),
    '-days',
    '1',
    '-extfile',
    ext,
  ]);
  return {
    caPem: readFileSync(join(dir, 'ca.pem'), 'utf8'),
    keyPem: readFileSync(join(dir, 'srv.key'), 'utf8'),
    certPem: readFileSync(join(dir, 'srv.pem'), 'utf8'),
  };
}

function makeAdapter(nativeId: string, cwd: string, title: string): Adapter {
  const now = new Date().toISOString();
  const session: NativeSession = {
    nativeId,
    title,
    cwd,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  return {
    agent: 'codex',
    list: async () => [session],
    lookup: async (id) => {
      if (id !== nativeId) throw new Error('session not found');
      return session;
    },
    read: async (id) => {
      if (id !== nativeId) throw new Error('session not found');
      return {
        session,
        access: { mode: 'reply' },
        messages: [
          { id: 'u1', turnId: 't1', role: 'user', text: title, at: now },
          { id: 'a1', turnId: 't1', role: 'assistant', text: 'Ready.', at: now },
        ],
        turns: [{ id: 't1', status: 'completed' }],
      };
    },
    send: async (id) => ({ nativeId: id, turnId: 't2' }),
  };
}

async function runQuadrants(
  browser: Browser,
  url: string,
  opts: { allowSw?: boolean; strictConsole?: boolean },
  check: (page: Page, q: (typeof QUADRANTS)[number]) => Promise<void>,
) {
  for (const q of QUADRANTS) {
    const ctx = await browser.newContext({
      viewport: { width: q.width, height: q.height },
      ...(opts.allowSw ? { serviceWorkers: 'allow' as const } : {}),
    });
    await ctx.addInitScript(
      (m: string) => window.localStorage.setItem('ai-pier.theme', m),
      q.theme,
    );
    const page = await ctx.newPage();
    const guard = opts.strictConsole ? attachPageGuards(page) : undefined;
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(url);
    await check(page, q);
    await assertNoHorizontalOverflow(page, `quad-${q.width}-${q.theme}`);
    if (guard) guard.assertClean(`quad-${q.width}-${q.theme}`);
    else assert.deepEqual(pageErrors, []);
    await ctx.close();
  }
}

async function postJson(url: string, token: string, body: unknown) {
  return fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getJson<T>(url: string, token: string): Promise<T> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  return (await res.json()) as T;
}

test(
  'E4-08 (H+W): trusted private HTTPS registry discovery, tarball preflight (HEAD 200/405/501->Range), SSRF/downgrade rejection, and 4-quadrant UI banner cancel',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-08-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const privateIp = findLocalPrivateIpv4();
    const certs = createEphemeralTlsCerts(root, privateIp);
    const origCas = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...origCas, certs.caPem]);
    t.after(() => tls.setDefaultCACertificates(origCas));

    type Mode = 'head-200' | 'head-405' | 'head-501' | 'downgrade' | 'cross' | 'meta' | 'loopback';
    let mode: Mode = 'head-200';
    const hits: Array<{ method: string; url: string; range?: string; hasAuth: boolean }> = [];
    let crossHits = 0;

    const crossSrv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (_req, res) => {
      crossHits += 1;
      res.writeHead(200).end('blocked');
    });
    crossSrv.listen(0, privateIp);
    await once(crossSrv, 'listening');
    t.after(() => new Promise<void>((done) => crossSrv.close(() => done())));
    const crossAddr = crossSrv.address();
    assert.ok(crossAddr && typeof crossAddr !== 'string');
    const crossUrl = `https://${privateIp}:${crossAddr.port}/blocked.tgz`;

    let regOrigin = '';
    const regSrv = https.createServer({ key: certs.keyPem, cert: certs.certPem }, (req, res) => {
      const method = req.method ?? 'GET';
      const url = req.url ?? '/';
      const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      hits.push({
        method,
        url,
        range,
        hasAuth: Boolean(req.headers.authorization || req.headers.cookie),
      });
      if (url === '/%40ai-pier%2Fcli/latest' && method === 'GET') {
        const tarball =
          mode === 'downgrade'
            ? `${regOrigin.replace(/^https:/, 'http:')}/tarballs/cli.tgz`
            : mode === 'meta'
              ? 'https://169.254.169.254/latest/meta-data/cli.tgz'
              : mode === 'loopback'
                ? 'https://127.0.0.1:1/local.tgz'
                : `${regOrigin}/tarballs/cli.tgz`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.16.99', dist: { tarball } }));
        return;
      }
      if (url === '/tarballs/cli.tgz') {
        if (mode === 'cross') return void res.writeHead(302, { location: crossUrl }).end();
        if (method === 'HEAD') {
          const st = mode === 'head-405' ? 405 : mode === 'head-501' ? 501 : 200;
          return void res.writeHead(st, { 'content-type': 'application/gzip' }).end();
        }
        if (method === 'GET' && range === 'bytes=0-0') {
          const st = mode === 'head-405' ? 206 : 200;
          res.writeHead(st, {
            'content-type': 'application/gzip',
            ...(st === 206 ? { 'content-range': 'bytes 0-0/16' } : {}),
          });
          return void res.end(Buffer.from([0x1f]));
        }
      }
      res.writeHead(404).end();
    });
    regSrv.listen(0, privateIp);
    await once(regSrv, 'listening');
    t.after(() => new Promise<void>((done) => regSrv.close(() => done())));
    const regAddr = regSrv.address();
    assert.ok(regAddr && typeof regAddr !== 'string');
    regOrigin = `https://${privateIp}:${regAddr.port}`;

    assert.equal(await fetchLatestRegistryVersion('@ai-pier/cli', `${regOrigin}/`), '0.16.99');
    assert.ok(hits.some((h) => h.method === 'HEAD' && h.url.endsWith('.tgz') && !h.hasAuth));

    for (const fb of ['head-405', 'head-501'] as const) {
      hits.length = 0;
      mode = fb;
      assert.equal(await fetchLatestRegistryVersion('@ai-pier/cli', `${regOrigin}/`), '0.16.99');
      assert.ok(hits.some((h) => h.method === 'HEAD' && h.url.endsWith('.tgz')));
      assert.ok(hits.some((h) => h.method === 'GET' && h.range === 'bytes=0-0' && !h.hasAuth));
    }

    mode = 'downgrade';
    await assert.rejects(
      () => fetchLatestRegistryVersion('@ai-pier/cli', `${regOrigin}/`),
      /Insecure non-loopback HTTP|Insecure non-HTTPS tarball/,
    );
    mode = 'cross';
    await assert.rejects(
      () => fetchLatestRegistryVersion('@ai-pier/cli', `${regOrigin}/`),
      /Unsafe tarball host rejected/,
    );
    assert.equal(crossHits, 0);
    for (const bad of ['meta', 'loopback'] as const) {
      mode = bad;
      await assert.rejects(
        () => fetchLatestRegistryVersion('@ai-pier/cli', `${regOrigin}/`),
        /Unsafe (?:registry|tarball) host rejected/,
      );
    }
    await assert.rejects(
      () => fetchLatestRegistryVersion('@ai-pier/cli', 'https://metadata.google.internal/'),
      /Unsafe registry host rejected/,
    );

    mode = 'head-200';
    const stateDir = join(root, 'state');
    const npmEntry = join(root, 'node_modules/@ai-pier/cli/apps/daemon/src/cli.js');
    mkdirSync(join(root, 'node_modules/@ai-pier/cli/apps/daemon/src'), { recursive: true });
    writeFileSync(npmEntry, '// entry\n');

    let upgradeInvoked = 0;
    const scheduler = createAutoUpdateScheduler({
      stateDir,
      currentVersion: '0.16.52',
      cliRegistry: `${regOrigin}/`,
      getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
      isControlLockHeld: async () => false,
      listLocalSessions: async () => [],
      triggerUpgrade: async () => {
        upgradeInvoked += 1;
      },
    });
    const journal = new SendJournal(stateDir);
    const devices = new DevicesStore(stateDir, 'E4-08 Hub');
    const app = buildServer({
      service: new PierService([], () => true),
      journal,
      hub: new DeviceHub(devices),
      ...(await loadPluginHost(stateDir, {})),
      webRoot: webDistDir,
      canSelfRestart: true,
      triggerRestart: async () => {},
      autoUpdateScheduler: scheduler,
    });
    const hubUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      scheduler.close();
      await app.close();
      devices.close();
    });

    const checkRes = await fetch(`${hubUrl}/api/system/auto-update/check`, {
      method: 'POST',
      headers: { authorization: `Bearer ${journal.token}` },
    });
    assert.equal(checkRes.status, 200);
    const checked = (await checkRes.json()) as { hasUpdate: boolean; lastKnownLatest: string };
    assert.equal(checked.hasUpdate, true);
    assert.equal(checked.lastKnownLatest, '0.16.99');

    writeAutoUpdateState(stateDir, {
      ...readAutoUpdateState(stateDir),
      enabled: true,
      mode: 'countdown',
      countdownSec: 120,
      phase: 'scheduled',
      scheduledApplyAt: new Date(Date.now() + 110_000).toISOString(),
      snoozedUntil: null,
      skippedVersions: [],
    });

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    await runQuadrants(
      browser,
      `${hubUrl}/#token=${encodeURIComponent(journal.token)}`,
      {},
      async (page, q) => {
        const banner = page.getByTestId('auto-update-countdown-banner');
        await banner.waitFor({ state: 'visible', timeout: 10_000 });
        assert.ok((await banner.innerText()).includes('v0.16.99'));
        if (q.width === 390 && q.theme === 'dark') {
          await page.getByTestId('auto-update-banner-snooze').click();
          await banner.waitFor({ state: 'detached', timeout: 5_000 });
        }
      },
    );
    assert.ok(readAutoUpdateState(stateDir).snoozedUntil);
    assert.equal(readAutoUpdateState(stateDir).scheduledApplyAt, null);
    assert.equal(upgradeInvoked, 0);
  },
);

test(
  'E4-09 (W+R): two real fingerprinted PWA builds upgrade SW, clean old cache, keep unrelated cache, exclude HTML/API/auth, and cold-start online without blank screen',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-09-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const [stateDir, webV1, webV2] = [
      join(root, 'state'),
      join(root, 'web-v1'),
      join(root, 'web-v2'),
    ];
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      cp(webDistDir, webV1, { recursive: true }),
      cp(webDistDir, webV2, { recursive: true }),
    ]);
    await writeFile(join(webV1, 'assets/e4-probe-v1-AAAA1111.js'), 'export const V = "v1";\n');
    await writeFile(join(webV1, 'assets/e4-auth-only-CCCC3333.js'), 'export const AUTH = true;\n');
    await writeFile(join(webV2, 'assets/e4-probe-v2-BBBB2222.js'), 'export const V = "v2";\n');
    const { buildPwaAssets, precompressBuildOutput } = await loadPwaHelpers();
    for (const dir of [webV1, webV2]) {
      await Promise.all([
        rm(join(dir, 'sw.js.br'), { force: true }),
        rm(join(dir, 'sw.js.gz'), { force: true }),
      ]);
      await buildPwaAssets(webDir, dir, { installable: true, basePrefix: '/' });
      await precompressBuildOutput(dir);
    }

    const fp1 = (await readFile(join(webV1, 'sw.js'), 'utf8')).match(
      /const CACHE_NAME = '(pier-static-[0-9a-f]{12})';/,
    )?.[1];
    const fp2 = (await readFile(join(webV2, 'sw.js'), 'utf8')).match(
      /const CACHE_NAME = '(pier-static-[0-9a-f]{12})';/,
    )?.[1];
    assert.ok(fp1 && fp2 && fp1 !== fp2);

    const hits = new Map<string, number>();
    const startHub = async (webRoot: string, port: number) => {
      const journal = new SendJournal(stateDir);
      const devices = new DevicesStore(stateDir, 'E4-09 Hub');
      const service = new PierService(
        [{ adapter: makeAdapter('pwa-sess', root, 'PWA Upgrade Session'), source: 'codex.e4' }],
        () => true,
      );
      const app = buildServer({
        service,
        journal,
        hub: new DeviceHub(devices),
        ...(await loadPluginHost(stateDir, {})),
        webRoot,
      });
      app.addHook('onRequest', async (req) => {
        const p = (req.url ?? '').split('?')[0] ?? '';
        hits.set(p, (hits.get(p) ?? 0) + 1);
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port });
      return {
        close: async () => {
          await app.close();
          devices.close();
        },
        baseUrl,
        port: Number(new URL(baseUrl).port),
        token: journal.token,
      };
    };

    let hub = await startHub(webV1, 0);
    const [fixedPort, origin, token] = [hub.port, hub.baseUrl, hub.token];
    t.after(async () => hub.close());

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const ctx1 = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'allow',
    });
    const page1 = await ctx1.newPage();
    const guard1 = attachPageGuards(page1);
    await page1.goto(`${origin}/#token=${encodeURIComponent(token)}`);
    await page1.getByText('PWA Upgrade Session').first().waitFor({ timeout: 15_000 });
    await page1.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, {
      timeout: 15_000,
    });

    await page1.evaluate(async () => {
      await (
        await caches.open('unrelated-user-cache-v1')
      ).put('/custom-marker', new Response('keep-me'));
    });

    const v1Path = '/assets/e4-probe-v1-AAAA1111.js';
    const authPath = '/assets/e4-auth-only-CCCC3333.js';
    const v1State = await page1.evaluate(
      async ({ path, authAsset, tok }) => {
        const r1 = await (await fetch(path)).text();
        const r2 = await (await fetch(path, { cache: 'no-store' })).text();
        const authTxt = await (
          await fetch(authAsset, { headers: { Authorization: `Bearer ${tok}` } })
        ).text();
        await (
          await fetch('/api/sessions', { headers: { Authorization: `Bearer ${tok}` } })
        ).text();
        await (await fetch('/')).text();
        const staticKey = (await caches.keys()).find((k) => k.startsWith('pier-static-')) ?? '';
        const cachedUrls = staticKey
          ? (await (await caches.open(staticKey)).keys()).map((req) => new URL(req.url).pathname)
          : [];
        return { r1, r2, authTxt, staticKey, cachedUrls };
      },
      { path: v1Path, authAsset: authPath, tok: token },
    );
    assert.equal(v1State.r1, 'export const V = "v1";\n');
    assert.equal(v1State.r2, v1State.r1);
    assert.equal(v1State.authTxt, 'export const AUTH = true;\n');
    assert.equal(v1State.staticKey, fp1);
    assert.equal(hits.get(v1Path) ?? 0, 1);
    assert.equal(hits.get(authPath) ?? 0, 1);
    assert.ok(v1State.cachedUrls.includes(v1Path));
    for (const bad of [
      '/',
      '/index.html',
      '/api/sessions',
      '/sw.js',
      '/manifest.webmanifest',
      authPath,
    ]) {
      assert.equal(v1State.cachedUrls.includes(bad), false, `${bad} must not be cached`);
    }

    guard1.assertClean('e4-09-v1');
    const preRestartConsoleCount = guard1.consoleErrors.length;
    await hub.close();
    hub = await startHub(webV2, fixedPort);

    await page1.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) throw new Error('Expected active SW registration');
      const changed = new Promise<void>((res) => {
        navigator.serviceWorker.addEventListener('controllerchange', () => res(), { once: true });
      });
      await reg.update();
      await changed;
    });
    await waitForCondition(
      () => page1.evaluate(async (oldKey: string) => !(await caches.keys()).includes(oldKey), fp1),
      'old SW cache cleaned up after V2 activation',
      15_000,
    );

    const v2State = await page1.evaluate(
      async ({ v2Path, expectedFp2, oldFp1 }) => {
        const txt = await (await fetch(v2Path)).text();
        const keys = await caches.keys();
        const marker = await (await caches.open('unrelated-user-cache-v1')).match('/custom-marker');
        return {
          txt,
          hasOld: keys.includes(oldFp1),
          hasNew: keys.includes(expectedFp2),
          unrelatedBody: marker ? await marker.text() : null,
        };
      },
      { v2Path: '/assets/e4-probe-v2-BBBB2222.js', expectedFp2: fp2, oldFp1: fp1 },
    );
    assert.equal(v2State.txt, 'export const V = "v2";\n');
    assert.equal(v2State.hasOld, false);
    assert.equal(v2State.hasNew, true);
    assert.equal(v2State.unrelatedBody, 'keep-me');
    // Only transient reconnect errors from the intentional hub.close() -> startHub() downtime window are expected on page1.
    const unexpectedUpgradeErrors = guard1.consoleErrors
      .slice(preRestartConsoleCount)
      .filter((msg) => !/net::ERR_(CONNECTION_REFUSED|FAILED|ABORTED)/.test(msg));
    assert.deepEqual(guard1.pageErrors, [], '[e4-09-upgrade] uncaught page errors');
    assert.deepEqual(guard1.server5xx, [], '[e4-09-upgrade] unexpected 5xx responses');
    assert.deepEqual(unexpectedUpgradeErrors, [], '[e4-09-upgrade] unexpected console errors');
    await ctx1.close();

    await runQuadrants(
      browser,
      `${origin}/#token=${encodeURIComponent(token)}`,
      { allowSw: true, strictConsole: true },
      async (page) => {
        await page.waitForFunction(
          () => (document.body.innerText || '').trim().length > 0,
          undefined,
          { timeout: 15_000 },
        );
        await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, {
          timeout: 15_000,
        });
      },
    );
  },
);

test(
  'E4-10 (H+P): single-connection PGlite transaction re-entrancy, external query isolation, rollback zero-dirty-write, post-error health, and SQLite business parity',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-10-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    const pglite = new PGlite();
    const executor: SqlExecutor = {
      async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) {
        const res = await pglite.query<TRow>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    };
    const pgStorage = createPostgresHubStorage({
      stateDir: join(root, 'pg-state'),
      executor,
      schema: 'pier_e4_tx',
    });
    await pgStorage.init();
    t.after(async () => {
      await pgStorage.close();
      await pglite.close();
    });

    let gateRelease: (() => void) | undefined;
    let enteredTx!: () => void;
    const enteredTxPromise = new Promise<void>((r) => (enteredTx = r));
    let sqlErrRelease: (() => void) | undefined;
    let sqlErrEntered!: () => void;
    const sqlErrEnteredPromise = new Promise<void>((r) => (sqlErrEntered = r));
    let pluginDb!: PluginPostgresDatabaseContext;

    const txProbePlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'tx-probe',
      name: 'Tx Probe',
      async server(host) {
        assert.ok(host.database && host.database.driver === 'postgres');
        pluginDb = host.database;
        await pluginDb.query(
          `CREATE TABLE IF NOT EXISTS "${pluginDb.schema}".e4_tx_items (id TEXT PRIMARY KEY, val TEXT NOT NULL)`,
        );
        host.registerRoutes((rawApi) => {
          const api = rawApi as PluginRouteRegistrar;
          api.get('/plugins/tx-probe/rows', async () => ({
            rows: (
              await pluginDb.query<{ id: string }>(
                `SELECT id FROM "${pluginDb.schema}".e4_tx_items ORDER BY id`,
              )
            ).rows,
          }));
          api.post<{ mode: 'rollback-throw' | 'rollback-sql' | 'commit'; id: string }>(
            '/plugins/tx-probe/run',
            async (req) => {
              const { mode, id } = req.body;
              const seenInside = await pluginDb.transaction(async (tx) => {
                await tx.query(
                  `INSERT INTO "${pluginDb.schema}".e4_tx_items (id, val) VALUES ($1, $2)`,
                  [`${id}-a`, 'tx'],
                );
                await pluginDb.query(
                  `INSERT INTO "${pluginDb.schema}".e4_tx_items (id, val) VALUES ($1, $2)`,
                  [`${id}-b`, 're'],
                );
                const inner = await pluginDb.query<{ id: string }>(
                  `SELECT id FROM "${pluginDb.schema}".e4_tx_items ORDER BY id`,
                );
                if (mode === 'rollback-throw') {
                  enteredTx();
                  await new Promise<void>((r) => (gateRelease = r));
                  throw new Error('intentional_rollback');
                }
                if (mode === 'rollback-sql') {
                  try {
                    await pluginDb.query('SELECT 1 / 0 AS boom');
                  } catch (sqlErr) {
                    sqlErrEntered();
                    await new Promise<void>((r) => (sqlErrRelease = r));
                    throw sqlErr;
                  }
                }
                return inner.rows.map((r) => r.id);
              });
              return { ok: true, seenInside };
            },
          );
        });
      },
    };

    const pgApp = buildServer({
      service: new PierService(
        [{ adapter: makeAdapter('pg-s1', root, 'PG Session'), source: 'codex.pg' }],
        () => true,
      ),
      journal: pgStorage.journal,
      storage: pgStorage,
      events: pgStorage.events,
      eventBus: pgStorage.eventBus,
      sessionSearch: pgStorage.sessionSearch,
      plugins: [txProbePlugin],
    });
    const pgUrl = await pgApp.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => pgApp.close());
    const pgTok = pgStorage.journal.token;

    const rbReq = postJson(`${pgUrl}/api/plugins/tx-probe/run`, pgTok, {
      mode: 'rollback-throw',
      id: 'dirty',
    });
    await enteredTxPromise;
    let early = false;
    const extReq = getJson<{ rows: Array<{ id: string }> }>(
      `${pgUrl}/api/plugins/tx-probe/rows`,
      pgTok,
    ).then((body) => {
      early = true;
      return body;
    });
    await delay(120);
    assert.equal(early, false);
    gateRelease?.();
    assert.equal((await rbReq).status, 500);
    assert.deepEqual((await extReq).rows, []);

    const sqlErrReq = postJson(`${pgUrl}/api/plugins/tx-probe/run`, pgTok, {
      mode: 'rollback-sql',
      id: 'sqldirty',
    });
    await sqlErrEnteredPromise;
    const pingDuringAbort = pluginDb.ping();
    await delay(50);
    sqlErrRelease?.();
    assert.equal((await sqlErrReq).status, 500);
    assert.equal(await pingDuringAbort, true);
    assert.equal(await pgStorage.ping(), true);

    const okRes = await postJson(`${pgUrl}/api/plugins/tx-probe/run`, pgTok, {
      mode: 'commit',
      id: 'clean',
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(((await okRes.json()) as { seenInside: string[] }).seenInside, [
      'clean-a',
      'clean-b',
    ]);
    assert.deepEqual(
      (
        await getJson<{ rows: Array<{ id: string }> }>(`${pgUrl}/api/plugins/tx-probe/rows`, pgTok)
      ).rows.map((r) => r.id),
      ['clean-a', 'clean-b'],
    );

    // SQLite parity
    const sqState = join(root, 'sqlite-state');
    const sqStorage = createSqliteHubStorage({ stateDir: sqState });
    await sqStorage.init();
    t.after(() => sqStorage.close());
    const sqDb = new DatabaseSync(join(sqState, 'tx-probe-sqlite.db'));
    t.after(() => sqDb.close());
    sqDb.exec('CREATE TABLE IF NOT EXISTS e4_tx_items (id TEXT PRIMARY KEY, val TEXT NOT NULL)');
    const sqPlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'tx-probe-sqlite',
      name: 'Tx Probe SQLite',
      server(host) {
        host.registerRoutes((rawApi) => {
          const api = rawApi as PluginRouteRegistrar;
          api.get('/plugins/tx-probe/rows', async () => ({
            rows: sqDb.prepare('SELECT id FROM e4_tx_items ORDER BY id').all(),
          }));
          api.post<{ mode: 'rollback-throw' | 'commit'; id: string }>(
            '/plugins/tx-probe/run',
            async (req) => {
              sqDb.exec('BEGIN IMMEDIATE');
              try {
                sqDb
                  .prepare('INSERT INTO e4_tx_items (id, val) VALUES (?, ?)')
                  .run(`${req.body.id}-a`, 'tx');
                sqDb
                  .prepare('INSERT INTO e4_tx_items (id, val) VALUES (?, ?)')
                  .run(`${req.body.id}-b`, 're');
                if (req.body.mode === 'rollback-throw') throw new Error('sqlite_rollback');
                const seenInside = (
                  sqDb.prepare('SELECT id FROM e4_tx_items ORDER BY id').all() as Array<{
                    id: string;
                  }>
                ).map((r) => r.id);
                sqDb.exec('COMMIT');
                return { ok: true, seenInside };
              } catch (err) {
                sqDb.exec('ROLLBACK');
                throw err;
              }
            },
          );
        });
      },
    };
    const sqApp = buildServer({
      service: new PierService([], () => true),
      journal: sqStorage.journal,
      storage: sqStorage,
      events: sqStorage.events,
      eventBus: sqStorage.eventBus,
      sessionSearch: sqStorage.sessionSearch,
      plugins: [sqPlugin],
    });
    const sqUrl = await sqApp.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => sqApp.close());
    const sqTok = sqStorage.journal.token;
    assert.equal(
      (
        await postJson(`${sqUrl}/api/plugins/tx-probe/run`, sqTok, {
          mode: 'rollback-throw',
          id: 'dirty',
        })
      ).status,
      500,
    );
    assert.deepEqual(
      (await getJson<{ rows: unknown[] }>(`${sqUrl}/api/plugins/tx-probe/rows`, sqTok)).rows,
      [],
    );
    assert.equal(
      (await postJson(`${sqUrl}/api/plugins/tx-probe/run`, sqTok, { mode: 'commit', id: 'clean' }))
        .status,
      200,
    );
    assert.deepEqual(
      (
        await getJson<{ rows: Array<{ id: string }> }>(`${sqUrl}/api/plugins/tx-probe/rows`, sqTok)
      ).rows.map((r) => r.id),
      ['clean-a', 'clean-b'],
    );
  },
);
