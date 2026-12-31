import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const webDist = resolve('apps/web/dist');
const webDir = resolve('apps/web');

function extractMainEntryPath(html: string): string {
  const mainMatch = html.match(/src="(\/assets\/main-[^"]+\.js)"/);
  assert.ok(mainMatch, 'HTML must reference hashed main entry script');
  return mainMatch[1];
}

async function readSyncJsGraph(distDir: string, entryRel: string): Promise<string[]> {
  const visited = new Set<string>();
  const walk = async (rel: string) => {
    if (visited.has(rel)) return;
    visited.add(rel);
    const code = await readFile(join(distDir, rel), 'utf8');
    const re = /(?:^|[;\n}])import\s*(?:[^"';]*?from\s*)?"(\.\/[^"]+\.js)"/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(code))) {
      await walk(`assets/${match[1].slice(2)}`);
    }
  };
  await walk(entryRel);
  return [...visited];
}

function makeAdapter(projectDir: string): Adapter {
  const now = new Date(Date.UTC(2026, 11, 22, 5, 0, 0)).toISOString();
  const s1: NativeSession = {
    nativeId: 'cold-start-s1',
    title: '移动端冷启动性能主控',
    cwd: projectDir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const s2: NativeSession = {
    nativeId: 'cold-start-s2',
    title: '骨架屏与淡入过渡验证',
    cwd: projectDir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const list = [s1, s2];
  return {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return list;
    },
    async lookup(id) {
      const found = list.find((s) => s.nativeId === id);
      if (!found) throw new PierError('session_not_found', '会话不存在', 404);
      return found;
    },
    async read(id) {
      const found = list.find((s) => s.nativeId === id);
      if (!found) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        session: found,
        messages: [
          { id: 'u1', turnId: 't1', role: 'user', text: `验证 ${found.title}`, at: now },
          {
            id: 'a1',
            turnId: 't1',
            role: 'assistant',
            text: '冷启动骨架与正文淡入已就绪。',
            at: now,
          },
        ],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(id) {
      return { nativeId: id, turnId: randomUUID() };
    },
  };
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `${label}: expected scrollWidth (${metrics.scrollWidth}) <= innerWidth (${metrics.innerWidth})`,
  );
}

test(
  'built HTML ships zero-flash theme script (CSP sha256 matched), inline App Shell skeleton, valid modulepreload links, and micromark-free initial JS',
  { timeout: 60_000 },
  async (t) => {
    const html = await readFile(join(webDist, 'index.html'), 'utf8');
    const examplesHtml = await readFile(join(webDist, 'examples/index.html'), 'utf8');

    // 1. Inline zero-flash theme boot script exists and matches daemon CSP sha256 without 'unsafe-inline'
    const inlineScriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(inlineScriptMatch, 'index.html must contain synchronous inline theme boot script');
    const scriptBody = inlineScriptMatch[1];
    assert.ok(scriptBody.includes('ai-pier.theme'), 'theme boot script must use ai-pier.theme');
    assert.ok(
      scriptBody.includes('prefers-color-scheme'),
      'theme boot script must respect prefers-color-scheme',
    );
    assert.ok(scriptBody.includes('dataset.theme'), 'theme boot script must set dataset.theme');
    assert.ok(scriptBody.includes('theme-color'), 'theme boot script must update theme-color meta');

    const expectedSha = `'sha256-${createHash('sha256').update(scriptBody, 'utf8').digest('base64')}'`;
    const dir = await mkdtemp(join(tmpdir(), 'pier-cold-start-csp-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const journal = new SendJournal(dir);
    const server = buildServer({
      service: new PierService([], () => true),
      journal,
      webRoot: webDist,
    });
    t.after(() => server.close());
    const rootRes = await server.inject({ url: '/' });
    const csp = String(rootRes.headers['content-security-policy'] ?? '');
    const scriptSrc = csp.match(/script-src\s+([^;]+)/)?.[1] ?? '';
    assert.ok(
      scriptSrc.includes(expectedSha),
      `daemon CSP script-src must include exact hash ${expectedSha}, got: ${scriptSrc}`,
    );
    assert.ok(
      !scriptSrc.includes("'unsafe-inline'"),
      `daemon CSP script-src must NOT use 'unsafe-inline': ${scriptSrc}`,
    );

    // 2. Inline App Shell skeleton + reduced-motion support
    assert.ok(html.includes('data-pier-boot-style'), 'index.html must inline boot shell styles');
    assert.ok(
      html.includes('data-testid="boot-skeleton"'),
      'index.html must include inline App Shell skeleton inside #root',
    );
    assert.ok(
      html.includes('prefers-reduced-motion: reduce'),
      'inline boot shell styles must respect prefers-reduced-motion',
    );

    // 3. Valid modulepreload links on index.html and examples/index.html
    for (const [label, doc] of [
      ['index.html', html],
      ['examples/index.html', examplesHtml],
    ] as const) {
      const preloads = [...doc.matchAll(/<link rel="modulepreload" href="([^"]+)" \/>/g)].map(
        (m) => m[1],
      );
      assert.ok(preloads.length > 0, `${label} must emit modulepreload links`);
      for (const href of preloads) {
        assert.ok(href.startsWith('/assets/'), `${label} preload must target /assets/: ${href}`);
        await access(join(webDist, href.slice(1)));
      }
    }

    // 4. Initial sync JS graph excludes micromark / mdast (deferred to lazy Thread chunk)
    const mainUrl = extractMainEntryPath(html);
    const syncFiles = await readSyncJsGraph(webDist, mainUrl.slice(1));
    assert.ok(syncFiles.length > 0);
    for (const rel of syncFiles) {
      const text = await readFile(join(webDist, rel), 'utf8');
      assert.ok(
        !/micromark|mdast/i.test(text),
        `initial sync chunk ${rel} must not contain micromark/mdast`,
      );
    }

    // 5. Showcase build with subpath basePrefix emits valid subpath modulepreload links
    const showcaseOut = join(dir, 'pages');
    const built = spawnSync(
      process.execPath,
      ['build.mjs', showcaseOut, '--showcase', '--base', '/pier/', '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 50_000 },
    );
    assert.equal(built.status, 0, built.stderr);
    for (const relHtml of ['index.html', 'demo/index.html']) {
      const doc = await readFile(join(showcaseOut, relHtml), 'utf8');
      const preloads = [...doc.matchAll(/<link rel="modulepreload" href="([^"]+)" \/>/g)].map(
        (m) => m[1],
      );
      assert.ok(preloads.length > 0, `showcase ${relHtml} must emit modulepreload links`);
      for (const href of preloads) {
        assert.ok(
          href.startsWith('/pier/assets/'),
          `showcase ${relHtml} preload must respect basePrefix /pier/: ${href}`,
        );
        await access(join(showcaseOut, href.slice('/pier/'.length)));
      }
    }
  },
);

test(
  'cold start prevents dark flash, eliminates auth/catalog waterfall with 0 duplicate requests, shows smooth skeletons across mobile/desktop light/dark, and preserves 401 & node boundaries',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-cold-start-e2e-'));
    const projectDir = join(root, 'workspace');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    const journal = new SendJournal(root);
    const devicesStore = new DevicesStore(root, 'Cold Start Hub');
    const deviceHub = new DeviceHub(devicesStore);
    const providers = new ProviderStore(root, {});
    const server = buildServer({
      service: new PierService([{ adapter: makeAdapter(projectDir), source: 'local' }], () => true),
      journal,
      hub: deviceHub,
      providers,
      webRoot: webDist,
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    // --- 1. Dark mode zero-flash BEFORE main.js executes (both stored theme & OS prefers-color-scheme) ---
    for (const mode of ['stored-dark', 'os-dark', 'stored-light'] as const) {
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width: 390, height: 844 },
        colorScheme: mode === 'os-dark' ? 'dark' : 'light',
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      if (mode === 'stored-dark') {
        await page.addInitScript(() => localStorage.setItem('ai-pier.theme', 'dark'));
      } else if (mode === 'stored-light') {
        await page.addInitScript(() => localStorage.setItem('ai-pier.theme', 'light'));
      }

      // Hold main-*.js briefly to inspect the pre-JS first paint frame
      let releaseMain!: () => void;
      const mainGate = new Promise<void>((r) => {
        releaseMain = r;
      });
      await page.route('**/assets/main-*.js', async (route) => {
        await mainGate;
        await route.continue();
      });

      const navPromise = page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForSelector('[data-testid="boot-skeleton"]');

      const firstFrame = await page.evaluate(() => ({
        theme: document.documentElement.dataset.theme,
        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
        bodyBg: getComputedStyle(document.body).backgroundColor,
        hasBootSkeleton: Boolean(document.querySelector('[data-testid="boot-skeleton"]')),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      const expectedTheme = mode === 'stored-light' ? 'light' : 'dark';
      assert.equal(firstFrame.theme, expectedTheme, `${mode}: first frame dataset.theme`);
      assert.equal(
        firstFrame.themeColor,
        expectedTheme === 'dark' ? '#14171e' : '#ffffff',
        `${mode}: first frame theme-color`,
      );
      assert.equal(
        firstFrame.bodyBg,
        expectedTheme === 'dark' ? 'rgb(20, 23, 30)' : 'rgb(255, 255, 255)',
        `${mode}: first frame body background must not flash white`,
      );
      assert.equal(firstFrame.hasBootSkeleton, true, `${mode}: inline boot skeleton visible`);
      assert.ok(firstFrame.scrollWidth <= firstFrame.innerWidth, `${mode}: no boot overflow`);

      releaseMain();
      await navPromise;
      await page.locator('aside.sidebar').waitFor();
      assert.deepEqual(pageErrors, [], `${mode} pageErrors`);
      assert.deepEqual(consoleErrors, [], `${mode} consoleErrors`);
      await context.close();
    }

    // --- 2. Waterfall elimination: 400ms delayed /api/devices still fires /api/sessions in parallel & 0 duplicate requests ---
    {
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width: 390, height: 844 },
        colorScheme: 'dark',
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      let devicesResolvedAt = 0;
      const sessionsStartTimes: number[] = [];
      const attentionStartTimes: number[] = [];
      let bootSkeletonSeenDuringWait = false;

      await page.route('**/api/devices', async (route) => {
        await delay(400);
        // Confirm React BootSkeleton is shown while waiting for devices/access
        bootSkeletonSeenDuringWait = await page
          .locator('[data-testid="boot-skeleton"]')
          .isVisible()
          .catch(() => false);
        devicesResolvedAt = Date.now();
        await route.continue();
      });
      await page.route('**/api/sessions', async (route) => {
        if (route.request().method() === 'GET') {
          sessionsStartTimes.push(Date.now());
        }
        await route.continue();
      });
      await page.route('**/api/attention/dismissals', async (route) => {
        if (route.request().method() === 'GET') {
          attentionStartTimes.push(Date.now());
        }
        await route.continue();
      });
      // Verify server SSE ready frame includes authoritative catalogRevision
      const readyStream = await fetch(`${baseUrl}/api/events`, {
        headers: {
          authorization: `Bearer ${journal.token}`,
          accept: 'text/event-stream',
        },
      });
      assert.equal(readyStream.status, 200);
      const reader = readyStream.body!.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      const readyDataLine = firstChunk.split('\n').find((line) => line.startsWith('data: '));
      assert.ok(readyDataLine, `SSE ready frame must include data line: ${firstChunk}`);
      const readyPayload = JSON.parse(readyDataLine.slice('data: '.length)) as {
        cursor?: unknown;
        catalogRevision?: unknown;
      };
      assert.equal(
        typeof readyPayload.catalogRevision,
        'number',
        'SSE ready frame must carry numeric catalogRevision',
      );

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
      await page.getByTestId('session-row').filter({ hasText: '移动端冷启动性能主控' }).waitFor();
      // Wait briefly to confirm Workspace mount did NOT issue duplicate requests
      await delay(300);

      assert.equal(
        bootSkeletonSeenDuringWait,
        true,
        'BootSkeleton must stay visible while /api/devices settles',
      );
      assert.equal(
        sessionsStartTimes.length,
        1,
        `expected exactly 1 /api/sessions request (0 duplicates), got ${sessionsStartTimes.length}`,
      );
      assert.equal(
        attentionStartTimes.length,
        1,
        `expected exactly 1 /api/attention/dismissals request, got ${attentionStartTimes.length}`,
      );
      assert.ok(
        sessionsStartTimes[0] < devicesResolvedAt,
        `/api/sessions (${sessionsStartTimes[0]}) must start BEFORE /api/devices resolves (${devicesResolvedAt})`,
      );
      assert.ok(
        attentionStartTimes[0] < devicesResolvedAt,
        `/api/attention/dismissals (${attentionStartTimes[0]}) must start BEFORE /api/devices resolves (${devicesResolvedAt})`,
      );
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
      await context.close();
    }

    // --- 3. Slow /api/sessions & /api/sessions/:id skeletons + layout check across 390x844 & 1280x800, light & dark ---
    for (const scenario of [
      { label: 'mobile-390-dark', viewport: { width: 390, height: 844 }, theme: 'dark' as const },
      { label: 'mobile-390-light', viewport: { width: 390, height: 844 }, theme: 'light' as const },
      {
        label: 'desktop-1280-dark',
        viewport: { width: 1280, height: 800 },
        theme: 'dark' as const,
      },
      {
        label: 'desktop-1280-light',
        viewport: { width: 1280, height: 800 },
        theme: 'light' as const,
      },
    ]) {
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: scenario.viewport,
        colorScheme: scenario.theme,
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => pageErrors.push(err.message));

      let releaseSessions!: () => void;
      const sessionsGate = new Promise<void>((r) => {
        releaseSessions = r;
      });
      let releaseDetail!: () => void;
      const detailGate = new Promise<void>((r) => {
        releaseDetail = r;
      });

      await page.route('**/api/sessions', async (route) => {
        if (route.request().method() === 'GET') {
          await sessionsGate;
        }
        await route.continue();
      });
      await page.route('**/api/sessions/*', async (route) => {
        if (route.request().method() === 'GET') {
          await detailGate;
        }
        await route.continue();
      });

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
      await page.getByTestId('sidebar-skeleton').waitFor();
      await assertNoHorizontalOverflow(page, `${scenario.label}:sidebar-skeleton`);

      releaseSessions();
      const targetRow = page.getByTestId('session-row').filter({ hasText: '移动端冷启动性能主控' });
      await targetRow.waitFor();
      await assertNoHorizontalOverflow(page, `${scenario.label}:session-list`);

      await targetRow.click();
      await page.getByTestId('thread-skeleton').waitFor();
      await assertNoHorizontalOverflow(page, `${scenario.label}:thread-skeleton`);

      releaseDetail();
      await page
        .getByTestId('message')
        .filter({ hasText: '冷启动骨架与正文淡入已就绪。' })
        .waitFor();
      await assertNoHorizontalOverflow(page, `${scenario.label}:thread-loaded`);

      assert.equal(
        await page.evaluate(() => document.documentElement.dataset.theme),
        scenario.theme,
        `${scenario.label}: theme preserved`,
      );
      assert.deepEqual(pageErrors, [], `${scenario.label} pageErrors`);
      assert.deepEqual(consoleErrors, [], `${scenario.label} consoleErrors`);
      await context.close();
    }

    // --- 4. 401 invalid token strictly lands on AccessGate without flashing Workspace ---
    {
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width: 390, height: 844 },
        colorScheme: 'dark',
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(`${baseUrl}/#token=invalid-expired-token`);
      await page.getByText('当前标签页的授权已失效。').waitFor();
      assert.equal(await page.locator('aside.sidebar').count(), 0);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // --- 5. Collector node role strictly lands on NodeRedirectView with 0 /api/plugins requests ---
    {
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width: 390, height: 844 },
        colorScheme: 'dark',
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      const pluginRequests: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('request', (req) => {
        const pathname = new URL(req.url()).pathname;
        if (pathname.startsWith('/api/plugins')) pluginRequests.push(pathname);
      });

      await page.route('**/api/devices', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'node-test-id',
            name: 'Collector Node',
            role: 'node',
            hub: { id: 'hub-id', origin: 'https://hub.example.test', connection: 'disconnected' },
            devices: [],
          }),
        }),
      );

      await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
      await page.getByTestId('node-redirect-view').waitFor();
      assert.equal(await page.locator('aside.sidebar').count(), 0);
      assert.deepEqual(pluginRequests, [], 'collector node must never request /api/plugins');
      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);

test(
  '390px mobile PWA warm reopen revalidates content-hashed plugins via 304 zero-body, enforces shared-browser logout/account-switch isolation, and busts on upgrade',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-mobile-warm-cache-'));
    const projectDir = join(root, 'workspace');
    const userDataDir = join(root, 'chrome-profile');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    const lightEntry = join(root, 'light-entry.js');
    const lightCss = join(root, 'light-style.css');
    const heavyEntry = join(root, 'heavy-entry.js');
    await writeFile(
      lightEntry,
      `export function register(host) {
        window.__pierWarmLoaded = (window.__pierWarmLoaded || []).concat(['light:v1']);
        return host.registerCommand({ id: 'light-cmd', title: 'Light Cmd', run() {} });
      }\n`,
      'utf8',
    );
    await writeFile(lightCss, `.pier-light-test { color: inherit; }\n`, 'utf8');
    // >1.5MB bundle exercises the deferred Wave 2 scheduler while still caching immutably on warm reopen
    await writeFile(
      heavyEntry,
      `const __pad = ${JSON.stringify('h'.repeat(1_600_000))};
      export function register(host) {
        window.__pierWarmLoaded = (window.__pierWarmLoaded || []).concat(['heavy:v1:' + __pad.length]);
        return host.registerCommand({ id: 'heavy-cmd', title: 'Heavy Cmd', run() {} });
      }\n`,
      'utf8',
    );

    const journal = new SendJournal(root);
    const devicesStore = new DevicesStore(root, 'Warm Cache Hub');
    const deviceHub = new DeviceHub(devicesStore);
    const providers = new ProviderStore(root, {});
    const server = buildServer({
      service: new PierService([{ adapter: makeAdapter(projectDir), source: 'local' }], () => true),
      journal,
      hub: deviceHub,
      providers,
      webRoot: webDist,
      policy: {
        resolvePrincipal(req) {
          if (req.headers.authorization === 'Bearer shared-browser-user') {
            return { id: 'bob', role: 'user' as const };
          }
          return undefined;
        },
      },
      plugins: [
        {
          protocolVersion: 1,
          id: 'warm-light',
          name: 'Warm Light',
          version: '1.0.0',
          server(host) {
            host.registerRoutes(() => {}, { allowUserPrincipals: true });
          },
          web: { entryFile: lightEntry, cssFile: lightCss },
        },
        {
          protocolVersion: 1,
          id: 'warm-heavy',
          name: 'Warm Heavy Admin',
          version: '1.0.0',
          web: { entryFile: heavyEntry },
        },
      ],
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());
    const appUrl = `${baseUrl}/#token=${encodeURIComponent(journal.token)}`;

    type PassMetrics = {
      pluginAssets: Array<{
        url: string;
        status: number;
        wireStatus: number;
        fromDiskCache: boolean;
        encodedBytes: number;
        cacheControl: string;
        etag: string;
      }>;
      accessCalls: number;
      loadedTags: string[];
      consoleErrors: string[];
      pageErrors: string[];
    };

    async function runMobilePass(expectedTagsCount: number): Promise<PassMetrics> {
      const context = await chromium.launchPersistentContext(userDataDir, {
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
        viewport: { width: 390, height: 844 },
        locale: 'zh-CN',
        colorScheme: 'dark',
      });
      try {
        const page = context.pages()[0] ?? (await context.newPage());
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');

        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];
        page.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        });
        page.on('pageerror', (err) => pageErrors.push(err.message));

        const reqs = new Map<
          string,
          {
            url: string;
            status: number;
            wireStatus: number;
            fromDiskCache: boolean;
            encodedBytes: number;
            finished: boolean;
            cacheControl: string;
            etag: string;
          }
        >();
        // Chromium delivers Network.responseReceivedExtraInfo from the network service
        // independently of renderer Network.requestWillBeSent, so on fast loopback it can
        // arrive BEFORE requestWillBeSent for the same requestId. Buffer by requestId so
        // real HTTP 304 wire statuses are never dropped.
        const extraWireStatus = new Map<string, number>();
        let accessCalls = 0;
        cdp.on('Network.requestWillBeSent', (params) => {
          const parsed = new URL(params.request.url);
          if (parsed.pathname === '/api/access') accessCalls += 1;
          reqs.set(params.requestId, {
            url: params.request.url,
            status: 0,
            wireStatus: extraWireStatus.get(params.requestId) ?? 0,
            fromDiskCache: false,
            encodedBytes: 0,
            finished: false,
            cacheControl: '',
            etag: '',
          });
        });
        cdp.on('Network.responseReceivedExtraInfo', (params) => {
          extraWireStatus.set(params.requestId, params.statusCode);
          const item = reqs.get(params.requestId);
          if (!item) return;
          item.wireStatus = params.statusCode;
        });
        cdp.on('Network.responseReceived', (params) => {
          const item = reqs.get(params.requestId);
          if (!item) return;
          item.status = params.response.status;
          const bufferedWire = extraWireStatus.get(params.requestId);
          if (bufferedWire !== undefined) item.wireStatus = bufferedWire;
          else if (!item.wireStatus) item.wireStatus = params.response.status;
          item.fromDiskCache = Boolean(params.response.fromDiskCache);
          const findHeader = (name: string) =>
            Object.entries(params.response.headers).find(([k]) => k.toLowerCase() === name)?.[1] ??
            '';
          item.cacheControl = findHeader('cache-control');
          item.etag = findHeader('etag');
        });
        cdp.on('Network.loadingFinished', (params) => {
          const item = reqs.get(params.requestId);
          if (!item) return;
          item.encodedBytes = params.encodedDataLength;
          item.finished = true;
        });

        await page.goto(appUrl, { waitUntil: 'domcontentloaded' });
        await page.getByTestId('session-row').first().waitFor({ timeout: 20_000 });
        await page.waitForFunction(
          (minCount) =>
            Array.isArray(
              (window as unknown as { __pierWarmLoaded?: string[] }).__pierWarmLoaded,
            ) &&
            (window as unknown as { __pierWarmLoaded?: string[] }).__pierWarmLoaded!.length >=
              minCount,
          expectedTagsCount,
          { timeout: 20_000 },
        );
        // Ensure asynchronous stylesheet/module loadingFinished events have settled before snapshotting.
        const finishDeadline = Date.now() + 5_000;
        while (Date.now() < finishDeadline) {
          const assets = [...reqs.values()].filter(
            (r) => r.url.includes('/api/plugins/') && r.url.includes('/web/'),
          );
          if (assets.length >= 3 && assets.every((r) => r.finished)) break;
          await delay(25);
        }
        const loadedTags = await page.evaluate(
          () => (window as unknown as { __pierWarmLoaded?: string[] }).__pierWarmLoaded ?? [],
        );
        const pluginAssets = [...reqs.values()].filter(
          (r) => r.url.includes('/api/plugins/') && r.url.includes('/web/'),
        );
        return { pluginAssets, accessCalls, loadedTags, consoleErrors, pageErrors };
      } finally {
        await context.close();
      }
    }

    // Pass 1: Cold start downloads hashed plugin assets with private immutable headers; Wave 1 loads before Wave 2
    const cold = await runMobilePass(2);
    assert.deepEqual(cold.pageErrors, []);
    assert.deepEqual(cold.consoleErrors, []);
    assert.equal(cold.accessCalls, 1, 'cold start must not duplicate /api/access');
    assert.equal(
      cold.loadedTags[0],
      'light:v1',
      'Wave 1 light plugin must register before Wave 2 heavy plugin',
    );
    assert.match(cold.loadedTags[1] ?? '', /^heavy:v1:/);
    assert.equal(cold.pluginAssets.length, 3, 'expected 2 JS + 1 CSS plugin asset requests');
    for (const asset of cold.pluginAssets) {
      assert.equal(asset.status, 200);
      assert.match(
        asset.url,
        /\?v=[0-9a-f]{16}$/,
        `plugin URL must carry 16-hex content hash: ${asset.url}`,
      );
      assert.equal(asset.cacheControl, 'private, no-cache');
      assert.ok(asset.etag.length > 0, `plugin response must emit ETag: ${asset.url}`);
    }

    // Pass 2: Warm reopen revalidates against daemon and receives 304 Not Modified (0 body bytes!)
    const warm = await runMobilePass(2);
    assert.deepEqual(warm.pageErrors, []);
    assert.deepEqual(warm.consoleErrors, []);
    assert.equal(warm.accessCalls, 1, 'warm reopen must not duplicate /api/access');
    assert.equal(warm.pluginAssets.length, 3);
    for (const asset of warm.pluginAssets) {
      assert.equal(
        asset.wireStatus,
        304,
        `warm reopen must revalidate to HTTP 304 for ${asset.url} (got ${asset.wireStatus})`,
      );
      assert.equal(asset.cacheControl, 'private, no-cache');
      assert.ok(
        asset.encodedBytes < 1024,
        `304 response must transfer 0 body bytes (headers only), got ${asset.encodedBytes}B for ${asset.url}`,
      );
    }

    // Pass 3: Upgrade light plugin on disk -> warm reopen fetches new hash (200) while unchanged heavy stays 304
    await writeFile(
      lightEntry,
      `export function register(host) {
        window.__pierWarmLoaded = (window.__pierWarmLoaded || []).concat(['light:v2']);
        return host.registerCommand({ id: 'light-cmd', title: 'Light Cmd v2', run() {} });
      }\n`,
      'utf8',
    );
    const upgraded = await runMobilePass(2);
    assert.deepEqual(upgraded.pageErrors, []);
    assert.deepEqual(upgraded.consoleErrors, []);
    assert.equal(
      upgraded.loadedTags[0],
      'light:v2',
      'upgraded plugin must execute new code immediately',
    );
    const upgradedLight = upgraded.pluginAssets.find((a) =>
      a.url.includes('/warm-light/web/entry.js'),
    );
    const cachedHeavy = upgraded.pluginAssets.find((a) =>
      a.url.includes('/warm-heavy/web/entry.js'),
    );
    assert.ok(
      upgradedLight && upgradedLight.wireStatus === 200,
      'upgraded plugin must fetch new hash with HTTP 200',
    );
    assert.ok(
      cachedHeavy && cachedHeavy.wireStatus === 304 && cachedHeavy.encodedBytes < 1024,
      'unchanged plugin must remain HTTP 304 zero-body revalidation',
    );

    // Pass 4: Shared-browser logout & account-switch isolation in the SAME persistent browser profile
    const adminHeavy = cold.pluginAssets.find((a) => a.url.includes('/warm-heavy/web/entry.js'))!;
    {
      const sharedCtx = await chromium.launchPersistentContext(userDataDir, {
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
        headless: true,
        viewport: { width: 390, height: 844 },
      });
      try {
        const page = sharedCtx.pages()[0] ?? (await sharedCtx.newPage());
        await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
        // Explicit server-side logout MUST clear both pier_refresh and pier_assets cookies
        // without relying on manual browser cookie clearing.
        const logoutStatus = await page.evaluate(async () => {
          const res = await fetch('/api/access/session/logout', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          });
          return res.status;
        });
        assert.equal(logoutStatus, 200);
        const remainingCookies = await sharedCtx.cookies([
          `${baseUrl}/api/access/session/refresh`,
          `${baseUrl}/api/plugins/warm-heavy/web/entry.js`,
        ]);
        assert.equal(
          remainingCookies.find((c) => c.name === 'pier_refresh'),
          undefined,
          'logout must clear pier_refresh cookie',
        );
        assert.equal(
          remainingCookies.find((c) => c.name === 'pier_assets'),
          undefined,
          'logout must clear pier_assets cookie so admin plugins cannot be reused',
        );
        const loggedOut = await page.evaluate(
          async ({ url, etag }) => {
            const res = await fetch(url, { headers: { 'If-None-Match': etag } });
            return { status: res.status, cc: res.headers.get('cache-control') };
          },
          { url: adminHeavy.url, etag: adminHeavy.etag },
        );
        assert.equal(
          loggedOut.status,
          401,
          'logged-out browser must never reuse cached admin plugin',
        );
        assert.equal(loggedOut.cc, 'no-store');

        const switchedUser = await page.evaluate(
          async ({ url, etag }) => {
            const res = await fetch(url, {
              headers: { Authorization: 'Bearer shared-browser-user', 'If-None-Match': etag },
            });
            return { status: res.status, cc: res.headers.get('cache-control') };
          },
          { url: adminHeavy.url, etag: adminHeavy.etag },
        );
        assert.equal(
          switchedUser.status,
          403,
          'switched user must never reuse cached admin plugin',
        );
        assert.equal(switchedUser.cc, 'no-store');
      } finally {
        await sharedCtx.close();
      }
    }
  },
);
