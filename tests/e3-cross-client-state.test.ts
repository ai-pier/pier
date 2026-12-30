import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { chromium, type Browser, type Page } from 'playwright';
import {
  formatMentionEnvelope,
  historyLimits,
  isSessionUnreadByCursor,
  PierError,
  type Adapter,
  type Message,
  type NativeSession,
  type TurnSummary,
} from '../packages/core/src/index.ts';
import {
  createPierHub,
  createPierNode,
  createPostgresHubStorage,
  type SqlExecutor,
} from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

const WEB_ROOT = resolve('apps/web/dist');
const CHROMIUM_EXEC = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;

async function waitFor<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  if (lastErr) throw lastErr;
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function buildTurns(prefix: string, totalTurns: number, oldUserText: string, oldReplyText: string) {
  const turns: TurnSummary[] = [];
  const messages: Message[] = [];
  const baseMs = Date.parse('2026-12-20T08:00:00.000Z');
  for (let i = 0; i < totalTurns; i += 1) {
    const tid = `${prefix}-t-${i}`;
    const uAt = new Date(baseMs + i * 60_000).toISOString();
    const aAt = new Date(baseMs + i * 60_000 + 20_000).toISOString();
    turns.push({ id: tid, status: 'completed', startedAt: uAt, completedAt: aAt });
    messages.push(
      {
        id: i === 0 ? `${prefix}-old-u` : `${prefix}-u-${i}`,
        turnId: tid,
        role: 'user',
        text: i === 0 ? oldUserText : `${prefix} routine turn ${i}`,
        at: uAt,
      },
      {
        id: i === 0 ? `${prefix}-old-a` : `${prefix}-a-${i}`,
        turnId: tid,
        role: 'assistant',
        text: i === 0 ? oldReplyText : `${prefix} archived response ${i}`,
        at: aAt,
      },
    );
  }
  return { turns, messages };
}

function createPagedAdapter(
  entries: Array<{ session: NativeSession; turns: TurnSummary[]; messages: Message[] }>,
  onHistoryLoad?: (nativeId: string) => void,
): Adapter {
  const byId = new Map(entries.map((e) => [e.session.nativeId, e]));
  return {
    agent: 'codex',
    async list() {
      return entries.map((e) => ({ ...e.session }));
    },
    async lookup(id) {
      const rec = byId.get(id);
      if (!rec) throw new PierError('session_not_found', `Missing ${id}`, 404);
      return { ...rec.session };
    },
    async read(id, opts) {
      const rec = byId.get(id);
      if (!rec) throw new PierError('session_not_found', `Missing ${id}`, 404);
      const limit = opts?.recentTurns;
      if (limit && limit < rec.turns.length) {
        const start = rec.turns.length - limit;
        const sliceTurns = rec.turns.slice(start);
        const turnSet = new Set(sliceTurns.map((t) => t.id));
        return {
          session: { ...rec.session },
          access: { mode: 'reply' },
          turns: sliceTurns,
          messages: rec.messages.filter((m) => m.turnId && turnSet.has(m.turnId)),
          history: { before: String(start) },
        };
      }
      return {
        session: { ...rec.session },
        access: { mode: 'reply' },
        turns: rec.turns,
        messages: rec.messages,
      };
    },
    async readHistory(id, req) {
      const rec = byId.get(id);
      if (!rec) throw new PierError('session_not_found', `Missing ${id}`, 404);
      onHistoryLoad?.(id);
      const before = Number(req.before);
      const start = Math.max(0, before - req.turns);
      const sliceTurns = rec.turns.slice(start, before);
      const turnSet = new Set(sliceTurns.map((t) => t.id));
      return {
        source: { nativeId: rec.session.nativeId, cwd: rec.session.cwd },
        turns: sliceTurns,
        messages: rec.messages.filter((m) => m.turnId && turnSet.has(m.turnId)),
        ...(start > 0 && { history: { before: String(start) } }),
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };
}

async function openContext(
  browser: Browser,
  opts: { width: number; height: number; theme: 'light' | 'dark'; touch?: boolean },
) {
  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    colorScheme: opts.theme,
    locale: 'zh-CN',
    ...(opts.touch ? { hasTouch: true, isMobile: true } : {}),
  });
  await context.addInitScript((mode: string) => {
    localStorage.setItem('ai-pier.theme', mode);
    localStorage.setItem('ai-pier.locale', 'zh');
    localStorage.setItem('ai-pier.editor-markdown', '0');
  }, opts.theme);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  return { context, page, pageErrors };
}

test(
  'E3-06: Cross-device sidebar & CommandPalette content search, old-history prepend/jump/highlight, rapid query race immunity, and restricted session isolation',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-06-'));
    const hubDir = join(root, 'hub');
    const aliceNodeDir = join(root, 'node-alice');
    const bobNodeDir = join(root, 'node-bob');
    t.after(() => rm(root, { recursive: true, force: true }));

    const total = historyLimits.recentTurns + 8;
    const histAlpha = buildTurns(
      'alpha',
      total,
      'QUARTZ_SHARED_TOKEN and FAST_TARGET_QUERY in old history',
      'Alpha old answer',
    );
    const histBeta = buildTurns(
      'beta',
      total,
      'QUARTZ_SHARED_TOKEN and SLOW_STALE_QUERY in remote node',
      'Beta old answer',
    );
    const histSecret = buildTurns(
      'secret',
      2,
      'QUARTZ_SHARED_TOKEN RESTRICTED_ONLY_TOKEN confidential',
      'Secret answer',
    );

    const historyLoads: string[] = [];
    const aliceAdapter = createPagedAdapter(
      [
        {
          session: {
            nativeId: 'alice-alpha',
            title: 'Alpha Workspace',
            cwd: aliceNodeDir,
            updatedAt: '2026-12-26T10:00:00.000Z',
            activity: { state: 'idle' },
          },
          ...histAlpha,
        },
        {
          session: {
            nativeId: 'alice-beta',
            title: 'Beta Remote Board',
            cwd: aliceNodeDir,
            updatedAt: '2026-12-26T09:50:00.000Z',
            activity: { state: 'idle' },
          },
          ...histBeta,
        },
      ],
      (id) => historyLoads.push(id),
    );
    const bobAdapter = createPagedAdapter([
      {
        session: {
          nativeId: 'bob-secret',
          title: 'Restricted Vault RESTRICTED_ONLY_TOKEN',
          cwd: bobNodeDir,
          updatedAt: '2026-12-26T10:05:00.000Z',
          activity: { state: 'idle' },
        },
        ...histSecret,
      },
    ]);

    const journal = new SendJournal(hubDir);
    const events = new EventStore(hubDir);
    const store = new DevicesStore(hubDir, 'e3-06-hub');
    const hub = new DeviceHub(store);
    const service = new FederatedService([], () => true, hub, journal);
    const server = buildServer({
      service,
      journal,
      events,
      hub,
      webRoot: WEB_ROOT,
      searchBackfillDelayMs: 0,
      policy: {
        resolvePrincipal(req) {
          const auth = req.headers.authorization ?? '';
          if (auth === 'Bearer user-alice') return { id: 'alice', role: 'user' as const };
          if (auth === 'Bearer user-bob') return { id: 'bob', role: 'user' as const };
          return undefined;
        },
      },
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await server.close();
      events.close();
      journal.close();
      store.close();
    });

    const adminClient = new PierClient({ baseUrl, token: journal.token });
    const nodeAlice = createPierNode({
      stateDir: aliceNodeDir,
      name: 'alice-box',
      bindings: [{ adapter: aliceAdapter, source: aliceNodeDir }],
    });
    const nodeBob = createPierNode({
      stateDir: bobNodeDir,
      name: 'bob-box',
      bindings: [{ adapter: bobAdapter, source: bobNodeDir }],
    });
    t.after(async () => {
      await nodeAlice.close();
      await nodeBob.close();
    });
    const aliceClient = new PierClient({ baseUrl, token: 'user-alice' });
    const bobClient = new PierClient({ baseUrl, token: 'user-bob' });
    const aliceCode = await aliceClient.createDevicePairCode({ origin: baseUrl });
    const bobCode = await bobClient.createDevicePairCode({ origin: baseUrl });
    await nodeAlice.pairWithCode({ origin: baseUrl, code: aliceCode.code });
    await nodeBob.pairWithCode({ origin: baseUrl, code: bobCode.code });

    const allAdmin = await waitFor(async () => {
      const list = (await adminClient.list()).sessions;
      return list.length >= 3 ? list : undefined;
    });
    const bobSecretId = allAdmin.find((s) => s.nativeId === 'bob-secret')!.id;

    // Trigger real HTTP reads on the paired remote sessions so Hub's search index observes their transcripts.
    for (const sess of allAdmin) {
      await adminClient.read(sess.id);
    }
    await waitFor(async () => {
      const probe = await adminClient.find('', { scope: 'content' });
      return (probe.contentIndex?.indexedSessions ?? 0) >= 3 && !probe.contentIndex?.indexing;
    });
    const aliceRestrictedApi = await aliceClient.find('RESTRICTED_ONLY_TOKEN', {
      scope: 'content',
    });
    assert.equal(aliceRestrictedApi.contentMatches?.length ?? 0, 0);
    const aliceSharedApi = await aliceClient.find('QUARTZ_SHARED_TOKEN', { scope: 'content' });
    assert.equal(
      aliceSharedApi.contentMatches?.some((m) => m.sessionId === bobSecretId),
      false,
    );

    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    for (const theme of ['light', 'dark'] as const) {
      historyLoads.length = 0;
      const { context, page, pageErrors } = await openContext(browser, {
        width: 1440,
        height: 900,
        theme,
      });
      await page.goto(`${baseUrl}/#token=user-alice`);
      const searchInput = page.locator('.pier-session-sidebar input[type="search"]');
      await searchInput.waitFor({ state: 'visible' });

      // 1. Restricted session never appears for alice in sidebar
      await searchInput.fill('RESTRICTED_ONLY_TOKEN');
      await page.waitForTimeout(360);
      assert.equal(await page.locator('[data-testid="sidebar-content-match"]').count(), 0);
      assert.equal(await page.locator(`[data-session-id="${bobSecretId}"]`).count(), 0);

      // 2. Rapid query race in Sidebar: stale slow response must NOT overwrite newer query results
      let releaseStale: (() => void) | undefined;
      let staleDispatched = false;
      const staleGate = new Promise<void>((res) => {
        releaseStale = res;
      });
      await page.route('**/api/sessions/search*', async (route) => {
        const q = new URL(route.request().url()).searchParams.get('query') ?? '';
        if (q === 'SLOW_STALE_QUERY') {
          staleDispatched = true;
          await staleGate;
        }
        await route.continue();
      });
      await searchInput.fill('SLOW_STALE_QUERY');
      await waitFor(() => staleDispatched);
      await searchInput.fill('FAST_TARGET_QUERY');
      await page
        .locator('[data-testid="sidebar-content-match"][data-match-message-id="alpha-old-u"]')
        .waitFor({ state: 'visible' });
      releaseStale?.();
      await page.waitForTimeout(300);
      assert.equal(
        await page
          .locator('[data-testid="sidebar-content-match"][data-match-message-id="alpha-old-u"]')
          .count(),
        1,
      );
      assert.equal(
        await page
          .locator('[data-testid="sidebar-content-match"][data-match-message-id="beta-old-u"]')
          .count(),
        0,
      );
      await page.unroute('**/api/sessions/search*');

      // 3. Rapid query race in CommandPalette (Ctrl+K)
      let releasePaletteStale: (() => void) | undefined;
      let paletteStaleDispatched = false;
      const paletteGate = new Promise<void>((res) => {
        releasePaletteStale = res;
      });
      await page.route('**/api/sessions/search*', async (route) => {
        const q = new URL(route.request().url()).searchParams.get('query') ?? '';
        if (q === 'SLOW_STALE_QUERY') {
          paletteStaleDispatched = true;
          await paletteGate;
        }
        await route.continue();
      });
      await page.keyboard.press('Control+k');
      const paletteInput = page.getByTestId('command-palette-search');
      await paletteInput.waitFor({ state: 'visible' });
      await paletteInput.fill('SLOW_STALE_QUERY');
      await waitFor(() => paletteStaleDispatched);
      await paletteInput.fill('FAST_TARGET_QUERY');
      await page
        .locator(
          '[data-testid="command-palette-content-match"][data-match-message-id="alpha-old-u"]',
        )
        .waitFor({ state: 'visible' });
      releasePaletteStale?.();
      await page.waitForTimeout(300);
      assert.equal(
        await page
          .locator(
            '[data-testid="command-palette-content-match"][data-match-message-id="alpha-old-u"]',
          )
          .count(),
        1,
      );
      assert.equal(
        await page
          .locator(
            '[data-testid="command-palette-content-match"][data-match-message-id="beta-old-u"]',
          )
          .count(),
        0,
      );
      await page.unroute('**/api/sessions/search*');
      await page.locator('[data-testid="command-palette-dialog"] header button').click();
      await page.getByTestId('command-palette-dialog').waitFor({ state: 'hidden' });

      // 4. Shared keyword hits both sessions; sidebar click prepends, jumps & highlights alpha-old-u
      await searchInput.fill('QUARTZ_SHARED_TOKEN');
      await page
        .locator('[data-testid="sidebar-content-match"][data-match-message-id="alpha-old-u"]')
        .waitFor({ state: 'visible' });
      await page
        .locator('[data-testid="sidebar-content-match"][data-match-message-id="beta-old-u"]')
        .waitFor({ state: 'visible' });
      assert.equal(
        await page
          .locator('[data-testid="sidebar-content-match"][data-match-message-id="secret-old-u"]')
          .count(),
        0,
      );
      await page
        .locator('[data-testid="sidebar-content-match"][data-match-message-id="alpha-old-u"]')
        .click();
      const alphaOld = page.locator('.transcript [data-message-id="alpha-old-u"]');
      await alphaOld.waitFor({ state: 'visible' });
      assert.equal(await alphaOld.getAttribute('data-search-jump-highlight'), 'true');
      assert.ok(historyLoads.includes('alice-alpha'));

      // 5. CommandPalette click jumps to remote beta-old-u with prepend & highlight
      await page.keyboard.press('Control+k');
      await paletteInput.fill('QUARTZ_SHARED_TOKEN');
      const betaHit = page.locator(
        '[data-testid="command-palette-content-match"][data-match-message-id="beta-old-u"]',
      );
      await betaHit.waitFor({ state: 'visible' });
      await betaHit.click();
      const betaOld = page.locator('.transcript [data-message-id="beta-old-u"]');
      await betaOld.waitFor({ state: 'visible' });
      assert.equal(await betaOld.getAttribute('data-search-jump-highlight'), 'true');
      assert.ok(historyLoads.includes('alice-beta'));

      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // Mobile 390px Light & Dark: sidebar search, restricted isolation, and old-hit prepend jump
    for (const theme of ['light', 'dark'] as const) {
      const { context, page, pageErrors } = await openContext(browser, {
        width: 390,
        height: 844,
        theme,
        touch: true,
      });
      await page.goto(`${baseUrl}/#token=user-alice`);
      await openMobileSessionList(page);
      const searchInput = page.locator('.pier-session-sidebar input[type="search"]');
      await searchInput.waitFor({ state: 'visible' });
      await searchInput.fill('QUARTZ_SHARED_TOKEN');
      await page
        .locator('[data-testid="sidebar-content-match"][data-match-message-id="alpha-old-u"]')
        .waitFor({ state: 'visible' });
      assert.equal(
        await page
          .locator('[data-testid="sidebar-content-match"][data-match-message-id="secret-old-u"]')
          .count(),
        0,
      );
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `e3-06-mobile-${theme}: horizontal overflow ${overflow}px`);
      await page
        .locator('[data-testid="sidebar-content-match"][data-match-message-id="alpha-old-u"]')
        .click();
      const alphaOld = page.locator('.transcript [data-message-id="alpha-old-u"]');
      await alphaOld.waitFor({ state: 'visible' });
      assert.equal(await alphaOld.getAttribute('data-search-jump-highlight'), 'true');
      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);

test(
  'E3-07: Dual-client + second-user isolation, active-visible-pane monotonic read cursors, Attention revision monotonicity & new-failure reappearance across disconnect, SQLite restart, and PGlite restart',
  { timeout: 150_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-07-'));
    const stateDir = join(root, 'hub-state');
    const nodeDir = join(root, 'node-state');
    const pgDir = join(root, 'pglite-data');
    t.after(() => rm(root, { recursive: true, force: true }));

    const now = Date.now();
    const s1T0 = new Date(now - 20 * 60_000).toISOString();
    const s1T1 = new Date(now - 10 * 60_000).toISOString();
    const s1T2 = new Date(now - 8 * 60_000).toISOString();
    const r1T1 = new Date(now - 9 * 60_000).toISOString();
    const r1T2 = new Date(now - 7 * 60_000).toISOString();
    const failT1 = new Date(now - 5 * 60_000).toISOString();
    const failT2 = new Date(now - 2 * 60_000).toISOString();

    type TestNative = NativeSession & { lastCompletedAt?: string };
    const localMain: TestNative = {
      nativeId: 'loc-main-1',
      title: 'Main Workspace S1',
      cwd: root,
      updatedAt: s1T1,
      lastCompletedAt: s1T1,
      activity: { state: 'idle' },
    };
    const localFail: TestNative = {
      nativeId: 'loc-fail-1',
      title: 'Failing Pipeline F1',
      cwd: root,
      updatedAt: failT1,
      activity: { state: 'failed', since: failT1 },
    };
    const remotePeer: TestNative = {
      nativeId: 'rem-peer-1',
      title: 'Remote Drawer R1',
      cwd: nodeDir,
      updatedAt: r1T1,
      lastCompletedAt: r1T1,
      activity: { state: 'idle' },
    };

    let mentionToR1 = '';
    const localAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [{ ...localMain }, { ...localFail }];
      },
      async lookup(id) {
        return id === localMain.nativeId ? { ...localMain } : { ...localFail };
      },
      async read(id) {
        const s = id === localMain.nativeId ? { ...localMain } : { ...localFail };
        return {
          session: s,
          access: { mode: 'reply' },
          messages:
            id === localMain.nativeId
              ? [
                  { id: 's1-u', role: 'user', text: mentionToR1 },
                  { id: 's1-a', role: 'assistant', text: 'Main S1 reply.' },
                ]
              : [{ id: 'f1-a', role: 'assistant', text: 'Failed step output.' }],
        };
      },
      async send(nativeId) {
        return { nativeId };
      },
    };
    const remoteAdapter: Adapter = {
      agent: 'codex',
      async list() {
        return [{ ...remotePeer }];
      },
      async lookup() {
        return { ...remotePeer };
      },
      async read() {
        return {
          session: { ...remotePeer },
          access: { mode: 'reply' },
          messages: [{ id: 'r1-a', role: 'assistant', text: 'Remote R1 reply.' }],
        };
      },
      async send(nativeId) {
        return { nativeId };
      },
    };

    const startHub = async () => {
      const hub = await createPierHub({
        stateDir,
        bindings: [{ source: 'e3-07-local', adapter: localAdapter }],
        webRoot: WEB_ROOT,
        policy: {
          resolvePrincipal(req) {
            const auth = req.headers.authorization ?? '';
            if (auth === 'Bearer user-alice') return { id: 'alice', role: 'admin' as const };
            if (auth === 'Bearer user-bob') return { id: 'bob', role: 'admin' as const };
            return undefined;
          },
        },
      });
      const baseUrl = await hub.listen();
      return { hub, baseUrl };
    };

    let h1Closed = false;
    let nodeClosed = false;
    const h1 = await startHub();
    t.after(async () => {
      if (!h1Closed) await h1.hub.close();
    });
    const adminApi1 = new PierClient({ baseUrl: h1.baseUrl, token: h1.hub.masterToken });
    const aliceApi1 = new PierClient({ baseUrl: h1.baseUrl, token: 'user-alice' });
    const bobApi1 = new PierClient({ baseUrl: h1.baseUrl, token: 'user-bob' });
    const node = createPierNode({
      stateDir: nodeDir,
      name: 'remote-r1',
      bindings: [{ adapter: remoteAdapter, source: nodeDir }],
    });
    t.after(async () => {
      if (!nodeClosed) await node.close();
    });
    await node.pairWithCode({
      origin: h1.baseUrl,
      code: (await adminApi1.createDevicePairCode({ origin: h1.baseUrl })).code,
    });

    const allSessions = await waitFor(async () => {
      const list = (await aliceApi1.list()).sessions;
      return list.length >= 3 ? list : undefined;
    });
    const s1Id = allSessions.find((s) => s.nativeId === localMain.nativeId)!.id;
    const f1Id = allSessions.find((s) => s.nativeId === localFail.nativeId)!.id;
    const r1Id = allSessions.find((s) => s.nativeId === remotePeer.nativeId)!.id;
    mentionToR1 = formatMentionEnvelope('Inspect drawer peer', [
      { sessionId: r1Id, title: remotePeer.title, agent: 'codex', hasSummary: false },
    ]);

    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    const aliceDesktop = await openContext(browser, { width: 1440, height: 900, theme: 'light' });
    const aliceMobile = await openContext(browser, {
      width: 390,
      height: 844,
      theme: 'dark',
      touch: true,
    });
    const bobDesktop = await openContext(browser, { width: 1440, height: 900, theme: 'light' });
    t.after(async () => {
      await Promise.all([
        aliceDesktop.context.close(),
        aliceMobile.context.close(),
        bobDesktop.context.close(),
      ]);
    });

    await aliceDesktop.page.goto(`${h1.baseUrl}/#token=user-alice`);
    await aliceMobile.page.goto(`${h1.baseUrl}/#token=user-alice`);
    await openMobileSessionList(aliceMobile.page);
    await bobDesktop.page.goto(`${h1.baseUrl}/#token=user-bob`);

    // 1. Active visible pane read cursor & background main pane isolation + hidden visibility gate
    await aliceDesktop.page.getByTestId('session-row').filter({ hasText: localMain.title }).click();
    await aliceDesktop.page.getByText('Main S1 reply.').waitFor();
    await waitFor(async () => (await aliceApi1.readPrincipalState()).readCursors[s1Id] === s1T1);

    // Open remote R1 in side-pane drawer -> R1 advances to r1T1, background S1 new reply s1T2 MUST stay unread!
    await aliceDesktop.page.locator('main.thread [data-testid="message-mention"]').first().click();
    await aliceDesktop.page.locator('.pier-side-pane').getByText('Remote R1 reply.').waitFor();
    await waitFor(async () => (await aliceApi1.readPrincipalState()).readCursors[r1Id] === r1T1);
    localMain.lastCompletedAt = s1T2;
    localMain.updatedAt = s1T2;
    await aliceApi1.refreshCatalog();
    await aliceDesktop.page.waitForTimeout(350);
    const afterBgReply = await aliceApi1.readPrincipalState();
    assert.equal(
      afterBgReply.readCursors[s1Id],
      s1T1,
      'Inactive main pane must not advance read cursor while reading drawer',
    );
    assert.equal(isSessionUnreadByCursor(s1T2, afterBgReply.readCursors[s1Id]), true);

    // Hidden tab MUST NOT advance R1 cursor when r1T2 arrives; becomes read only after visible!
    await aliceDesktop.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    remotePeer.lastCompletedAt = r1T2;
    remotePeer.updatedAt = r1T2;
    await aliceApi1.refreshCatalog();
    await aliceDesktop.page.waitForTimeout(350);
    assert.equal(
      (await aliceApi1.readPrincipalState()).readCursors[r1Id],
      r1T1,
      'Hidden window must not advance read cursor',
    );
    await aliceDesktop.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(async () => (await aliceApi1.readPrincipalState()).readCursors[r1Id] === r1T2);

    // Monotonic cursor regression guard: writing older s1T0 must not regress s1T1; Bob stays untouched
    await aliceApi1.markSessionsRead([s1Id], { readAt: s1T0, seenThrough: s1T0 });
    assert.equal((await aliceApi1.readPrincipalState()).readCursors[s1Id], s1T1);
    assert.deepEqual({ ...(await bobApi1.readPrincipalState()).readCursors }, {});

    // 2. Attention dismiss / restore / cross-user isolation / revision non-regression / disconnect recovery
    const aDeskTab = aliceDesktop.page.locator('.triage-tab', { hasText: '待介入' });
    const aMobTab = aliceMobile.page.locator('.triage-tab', { hasText: '待介入' });
    const bDeskTab = bobDesktop.page.locator('.triage-tab', { hasText: '待介入' });
    await aDeskTab.getByText('1', { exact: true }).waitFor();
    await aMobTab.getByText('1', { exact: true }).waitFor();
    await bDeskTab.getByText('1', { exact: true }).waitFor();

    // Alice Mobile dismisses F1 (rev=1) -> Alice Desktop clears live via SSE; Bob stays at 1!
    await aMobTab.click();
    await aliceMobile.page
      .locator('.session-item', { hasText: localFail.title })
      .getByTestId('session-dismiss-btn')
      .click();
    await aDeskTab.waitFor({ state: 'detached' });
    assert.equal((await aliceApi1.readPrincipalState()).attentionRevision, 1);
    assert.equal((await bobApi1.readPrincipalState()).attentionRevision, 0);
    await bDeskTab.getByText('1', { exact: true }).waitFor();

    // Alice Mobile restores (rev=2), then offline -> Alice Desktop dismisses (rev=3) -> Mobile reconnects & aligns!
    await aliceMobile.page.getByTestId('attention-restore-all').click();
    await aDeskTab.getByText('1', { exact: true }).waitFor();
    assert.equal((await aliceApi1.readPrincipalState()).attentionRevision, 2);

    await aliceMobile.context.setOffline(true);
    await aDeskTab.click();
    await aliceDesktop.page
      .locator('.session-item', { hasText: localFail.title })
      .getByTestId('session-dismiss-btn')
      .click();
    await aliceDesktop.page.getByText('暂无待介入会话。', { exact: true }).waitFor();
    assert.equal((await aliceApi1.readPrincipalState()).attentionRevision, 3);

    // Inject a slow initial GET /api/attention/dismissals returning stale revision=0 AFTER SSE revision>=1
    const lateCtx = await openContext(browser, { width: 1440, height: 900, theme: 'dark' });
    t.after(() => lateCtx.context.close());
    let releaseLateDismissals: (() => void) | undefined;
    let lateDismissalsSeen = false;
    const lateGate = new Promise<void>((res) => {
      releaseLateDismissals = res;
    });
    await lateCtx.page.route('**/api/attention/dismissals', async (route) => {
      lateDismissalsSeen = true;
      await lateGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ dismissals: {}, revision: 0 }),
      });
    });
    await lateCtx.page.goto(`${h1.baseUrl}/#token=user-alice`);
    await waitFor(() => lateDismissalsSeen);
    // PrincipalStateStore already hydrated revision=3 (F1 dismissed) via /api/principal/state!
    await lateCtx.page.locator('.triage-tab', { hasText: '待介入' }).waitFor({ state: 'detached' });
    // Now release the late revision=0 response from /api/attention/dismissals -> MUST NOT regress revision=3!
    releaseLateDismissals?.();
    await lateCtx.page.waitForTimeout(350);
    assert.equal(
      await lateCtx.page.locator('.triage-tab', { hasText: '待介入' }).count(),
      0,
      'Late revision=0 dismissals response must NOT regress confirmed attention revision and resurrect dismissed failure',
    );
    await lateCtx.page.unroute('**/api/attention/dismissals');

    await aliceMobile.context.setOffline(false);
    await aliceMobile.page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await aliceMobile.page.getByText('暂无待介入会话。', { exact: true }).waitFor();

    // New failure timestamp (failT2 > failT1) MUST reappear in Alice's Attention queue!
    localFail.activity = { state: 'failed', since: failT2 };
    localFail.updatedAt = failT2;
    await aliceApi1.refreshCatalog();
    await aDeskTab.getByText('1', { exact: true }).waitFor();
    await aliceDesktop.page
      .locator('.session-item', { hasText: localFail.title })
      .getByTestId('session-dismiss-btn')
      .click();
    await aliceDesktop.page.getByText('暂无待介入会话。', { exact: true }).waitFor();
    const preRestartRev = (await aliceApi1.readPrincipalState()).attentionRevision;
    assert.equal(preRestartRev, 4);

    // 3. Daemon restart (R): stop Hub1, start fresh Hub2 on same stateDir WITHOUT pre-listing/opening
    nodeClosed = true;
    await node.close();
    h1Closed = true;
    await h1.hub.close();
    const h2 = await startHub();
    t.after(() => h2.hub.close());
    const aliceApi2 = new PierClient({ baseUrl: h2.baseUrl, token: 'user-alice' });
    const bobApi2 = new PierClient({ baseUrl: h2.baseUrl, token: 'user-bob' });
    const postAlice = await aliceApi2.readPrincipalState();
    assert.equal(postAlice.readCursors[s1Id], s1T1);
    assert.equal(postAlice.readCursors[r1Id], r1T2);
    assert.equal(postAlice.attentionDismissals[f1Id], failT2);
    assert.equal(postAlice.attentionRevision, preRestartRev);
    const nextRestored = await aliceApi2.restoreAttentionSnapshot([f1Id]);
    assert.equal(nextRestored.revision, preRestartRev + 1);
    const postBob = await bobApi2.readPrincipalState();
    assert.deepEqual({ ...postBob.readCursors }, {});
    assert.deepEqual({ ...postBob.attentionDismissals }, {});
    assert.equal(postBob.attentionRevision, 0);

    // 4. Persistent PGlite (P) restart check: monotonic cursors, revision & cross-user zero contamination
    const runPgPhase = async (phase: 'write' | 'verify') => {
      const pg = new PGlite(pgDir);
      const executor: SqlExecutor = {
        query: (sql, params) => pg.query(sql, params as never[] | undefined),
      };
      const storage = createPostgresHubStorage({
        executor,
        schema: 'e3_state_check',
        stateDir: join(root, 'pg-meta'),
      });
      await storage.init();
      try {
        if (phase === 'write') {
          await storage.journal.readCursors!.markRead('alice', { [s1Id]: s1T2 });
          await storage.journal.readCursors!.markRead('alice', { [s1Id]: s1T0 });
          const d1 = await storage.journal.dismissAttentionState!(
            [{ sessionId: f1Id, updatedAt: failT1 }],
            'alice',
          );
          const d2 = await storage.journal.restoreAttentionState!([f1Id], 'alice');
          const d3 = await storage.journal.dismissAttentionState!(
            [{ sessionId: f1Id, updatedAt: failT2 }],
            'alice',
          );
          assert.equal(d1.revision, 1);
          assert.equal(d2.revision, 2);
          assert.equal(d3.revision, 3);
        } else {
          assert.equal((await storage.journal.readCursors!.get('alice', [s1Id]))[s1Id], s1T2);
          assert.deepEqual({ ...(await storage.journal.readCursors!.get('bob', [s1Id])) }, {});
          const aliceState = await storage.journal.attentionDismissalState!('alice');
          assert.equal(aliceState.revision, 3);
          assert.equal(aliceState.dismissals[f1Id], failT2);
          const d4 = await storage.journal.restoreAttentionState!([f1Id], 'alice');
          assert.equal(d4.revision, 4);
          assert.deepEqual(await storage.journal.attentionDismissalState!('bob'), {
            dismissals: {},
            revision: 0,
          });
        }
      } finally {
        await storage.close();
        await pg.close();
      }
    };
    await runPgPhase('write');
    await runPgPhase('verify');

    assert.deepEqual(aliceDesktop.pageErrors, []);
    assert.deepEqual(aliceMobile.pageErrors, []);
    assert.deepEqual(bobDesktop.pageErrors, []);
  },
);

test(
  'E3-08: Pin (local persistence contract), rename (never resurrects dismissed failure), archive/restore/reopen across reload and Daemon restart (Desktop Light/Dark & 390px)',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e3-08-'));
    const stateDir = join(root, 'state');
    t.after(() => rm(root, { recursive: true, force: true }));

    const now = Date.now();
    const failAt = new Date(now - 3 * 60_000).toISOString();
    const sessions: NativeSession[] = [
      {
        nativeId: 'sess-old',
        title: 'Legacy Audit Alpha',
        cwd: root,
        updatedAt: new Date(now - 10 * 60_000).toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'sess-new',
        title: 'Fresh Pipeline Beta',
        cwd: root,
        updatedAt: new Date(now - 1 * 60_000).toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'sess-fail',
        title: 'Broken Build Gamma',
        cwd: root,
        updatedAt: failAt,
        activity: { state: 'failed', since: failAt },
      },
    ];
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return sessions.map((s) => ({ ...s }));
      },
      async lookup(id) {
        return { ...sessions.find((s) => s.nativeId === id)! };
      },
      async read(id) {
        const s = sessions.find((x) => x.nativeId === id)!;
        return {
          session: { ...s },
          access: { mode: 'reply' },
          messages: [{ id: `m-${id}`, role: 'assistant', text: `Body for ${s.nativeId}` }],
        };
      },
      async send(nativeId) {
        return { nativeId };
      },
    };

    const startHub = async () => {
      const hub = await createPierHub({
        stateDir,
        bindings: [{ source: 'e3-08', adapter }],
        webRoot: WEB_ROOT,
      });
      const baseUrl = await hub.listen();
      return { hub, baseUrl };
    };
    let h1Closed = false;
    const h1 = await startHub();
    t.after(async () => {
      if (!h1Closed) await h1.hub.close();
    });
    const listed = (await h1.hub.service.list()).sessions;
    const oldId = listed.find((s) => s.nativeId === 'sess-old')!.id;
    const newId = listed.find((s) => s.nativeId === 'sess-new')!.id;
    const failId = listed.find((s) => s.nativeId === 'sess-fail')!.id;

    const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC });
    t.after(() => browser.close());

    const rowOf = (page: Page, id: string) =>
      page.locator(`.session-item:has([data-session-id="${id}"])`);
    const desk = await openContext(browser, { width: 1440, height: 900, theme: 'light' });
    t.after(() => desk.context.close());

    await desk.page.goto(`${h1.baseUrl}/#token=${encodeURIComponent(h1.hub.masterToken)}`);
    const attTab = desk.page.locator('.triage-tab', { hasText: '待介入' });
    await attTab.getByText('1', { exact: true }).waitFor();

    // 1. Dismiss failed session -> rename it -> verify ID unchanged, search finds new name, dismissed attention stays 0!
    await rowOf(desk.page, failId).hover();
    await rowOf(desk.page, failId).getByTestId('session-dismiss-btn').click();
    await attTab.waitFor({ state: 'detached' });

    await rowOf(desk.page, failId).locator('[data-testid="session-row"]').click();
    await desk.page.getByTestId('thread-title').getByText('Broken Build Gamma').waitFor();
    await rowOf(desk.page, failId).hover();
    await rowOf(desk.page, failId).getByTestId('session-menu-btn').click();
    await desk.page.getByTestId('session-menu-item-rename').click();
    await desk.page.getByTestId('session-rename-input').fill('Renamed Triage Gamma');
    await desk.page.getByTestId('session-rename-save').click();
    await desk.page.getByTestId('session-rename-dialog').waitFor({ state: 'detached' });
    await rowOf(desk.page, failId).getByText('Renamed Triage Gamma').waitFor();
    await desk.page.getByTestId('thread-title').getByText('Renamed Triage Gamma').waitFor();
    assert.equal(
      await attTab.count(),
      0,
      'Renaming a dismissed failed session must NOT resurrect attention',
    );

    // Search matches renamed title AND original session ID
    const searchBox = desk.page.locator('.pier-session-sidebar input[type="search"]');
    await searchBox.fill('Renamed Triage');
    await rowOf(desk.page, failId).waitFor();
    await searchBox.fill(failId);
    await rowOf(desk.page, failId).waitFor();
    await searchBox.fill('');

    // 2. Pin older session S_OLD -> jumps to first in list, persists in localStorage & reload, stays local to browser
    const orderBeforePin = await desk.page
      .locator('.pier-session-sidebar [data-session-id]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-session-id')));
    assert.ok(orderBeforePin.indexOf(newId) < orderBeforePin.indexOf(oldId));
    await rowOf(desk.page, oldId).hover();
    await rowOf(desk.page, oldId).getByTestId('session-menu-btn').click();
    await desk.page.getByTestId('session-menu-item-session-pin').click();
    await waitFor(async () => {
      const ids = await desk.page
        .locator('.pier-session-sidebar [data-session-id]')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-session-id')));
      return ids[0] === oldId;
    });
    const pinnedStorage = await desk.page.evaluate(() =>
      localStorage.getItem('ai-pier.sidebar.pinned-sessions.v1'),
    );
    assert.ok(pinnedStorage?.includes(oldId));

    // Separate context (fresh localStorage) does NOT inherit local pin (confirms local-preference contract)
    const freshCtx = await openContext(browser, {
      width: 390,
      height: 844,
      theme: 'dark',
      touch: true,
    });
    await freshCtx.page.goto(`${h1.baseUrl}/#token=${encodeURIComponent(h1.hub.masterToken)}`);
    await openMobileSessionList(freshCtx.page);
    await rowOf(freshCtx.page, failId).getByText('Renamed Triage Gamma').waitFor();
    const freshOrder = await freshCtx.page
      .locator('.pier-session-sidebar [data-session-id]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-session-id')));
    assert.equal(freshOrder[0], newId, 'Local pin must remain browser-local per contract');
    assert.equal(await freshCtx.page.locator('.triage-tab', { hasText: '待介入' }).count(), 0);
    assert.deepEqual(freshCtx.pageErrors, []);
    await freshCtx.context.close();

    // 3. Archive S_OLD -> moves to collapsed archived zone; search finds in archived scope; restore -> reopen
    await rowOf(desk.page, oldId).hover();
    await rowOf(desk.page, oldId).getByTestId('session-quick-archive-btn').click();
    await desk.page
      .getByTestId('archived-section-toggle')
      .getByText('1', { exact: true })
      .waitFor();
    await searchBox.fill('Legacy Audit');
    await desk.page.getByTestId('archived-zone').locator(`[data-session-id="${oldId}"]`).waitFor();
    assert.equal(
      await desk.page.getByTestId('archived-section-toggle').getAttribute('aria-expanded'),
      'true',
    );
    await searchBox.fill('');
    await desk.page.getByTestId('archived-section-toggle').click();
    const archivedOld = desk.page
      .getByTestId('archived-zone')
      .locator(`.session-item:has([data-session-id="${oldId}"])`);
    await archivedOld.hover();
    await archivedOld.getByTestId('session-quick-restore-btn').click();
    await desk.page.getByTestId('archived-zone').waitFor({ state: 'detached' });
    await rowOf(desk.page, oldId).locator('[data-testid="session-row"]').click();
    await desk.page.getByText('Body for sess-old').waitFor();
    assert.ok(desk.page.url().includes(`session=${encodeURIComponent(oldId)}`));

    // Archive S_NEW, then restart Daemon (R) and reload -> verify rename, dismissed attention, archive, and local pin survive!
    await rowOf(desk.page, newId).hover();
    await rowOf(desk.page, newId).getByTestId('session-quick-archive-btn').click();
    await desk.page
      .getByTestId('archived-section-toggle')
      .getByText('1', { exact: true })
      .waitFor();

    h1Closed = true;
    await h1.hub.close();
    const h2 = await startHub();
    t.after(() => h2.hub.close());

    // Re-point existing browser context (preserving its localStorage pin) to restarted Hub on new port via localStorage copy + navigation
    const desk2 = await openContext(browser, { width: 1440, height: 900, theme: 'dark' });
    t.after(() => desk2.context.close());
    await desk2.context.addInitScript((pinnedJson: string) => {
      localStorage.setItem('ai-pier.sidebar.pinned-sessions.v1', pinnedJson);
    }, pinnedStorage!);
    await desk2.page.goto(
      `${h2.baseUrl}/#token=${encodeURIComponent(h2.hub.masterToken)}&session=${encodeURIComponent(oldId)}`,
    );
    await desk2.page.getByText('Body for sess-old').waitFor();
    await rowOf(desk2.page, failId).getByText('Renamed Triage Gamma').waitFor();
    assert.equal(await desk2.page.locator('.triage-tab', { hasText: '待介入' }).count(), 0);
    await desk2.page
      .getByTestId('archived-section-toggle')
      .getByText('1', { exact: true })
      .waitFor();
    const activeAfterRestart = await desk2.page
      .locator('.pier-session-sidebar .session-item [data-session-id]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-session-id')));
    assert.equal(activeAfterRestart[0], oldId);
    assert.equal(activeAfterRestart.includes(newId), false);
    assert.deepEqual(desk.pageErrors, []);
    assert.deepEqual(desk2.pageErrors, []);
  },
);
