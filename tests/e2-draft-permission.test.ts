import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';
import {
  bumpPermissionSwitchEpoch,
  getPermissionSwitchEpoch,
} from '../apps/web/src/useLivePermissionSwitch.ts';
import { startFederatedDevice } from './fixtures/federated-device.ts';
import { editorValue } from './fixtures/editor.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));

async function waitFor(check: () => Promise<boolean> | boolean, label: string, ms = 12_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(30);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createPermissionDraftAdapter(cwd: string, initialRunning = true) {
  let activityState: 'running' | 'idle' = initialRunning ? 'running' : 'idle';
  let currentMode = 'ask-user';
  const nativeId = 'e2-perm-s1';
  const permissionCalls: string[] = [];
  const sentCalls: Array<{
    text: string;
    requestId?: string;
    permissionMode?: string;
    delivery?: string;
  }> = [];
  const messages: Message[] = [
    {
      id: 'm-1',
      role: 'user',
      text: 'Seed prompt',
      at: new Date(Date.now() - 30_000).toISOString(),
    },
    {
      id: 'm-2',
      role: 'assistant',
      text: 'Working...',
      at: new Date(Date.now() - 25_000).toISOString(),
    },
  ];
  const listeners = new Set<(c: NativeChange) => void>();
  const emit = (scope: 'session' | 'messages' = 'session') =>
    listeners.forEach((fn) => fn({ nativeId, scope }));
  const session = (): NativeSession => ({
    nativeId,
    title: 'E2 Permission & Draft Session',
    cwd,
    updatedAt: new Date().toISOString(),
    activity: { state: activityState },
  });

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: false,
    supportsTurnDelivery: true,
    permissionModes: async () => [
      { id: 'ask-user', label: '请求批准', description: 'Ask' },
      { id: 'auto-review', label: '自动模式', description: 'Auto' },
      { id: 'read-only', label: '只读', description: 'Read only' },
      { id: 'full-access', label: '完全访问', description: 'Full access' },
    ],
    setPermissionMode: async (_id, mode) => {
      permissionCalls.push(mode);
      currentMode = mode;
      emit('session');
      return { permissionMode: mode };
    },
    list: async () => [session()],
    lookup: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return session();
    },
    read: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
      return {
        session: session(),
        messages: [...messages],
        access: { mode: 'reply' as const },
        canConfigureReply: true,
        ...(activityState === 'running'
          ? { steerableTurnId: 'turn-live-1', interruptibleTurnId: 'turn-live-1' }
          : {}),
        replySelection: { model: 'gpt-5.4', permissionMode: currentMode },
      };
    },
    send: async (id, text, _images, settings?: ReplySettings, context?) => {
      sentCalls.push({
        text,
        requestId: context?.requestId,
        permissionMode: settings?.permissionMode,
        delivery: context?.delivery?.mode,
      });
      messages.push({
        id: `m-${messages.length + 1}`,
        role: 'user',
        sourceMessageId: context?.requestId,
        text,
        at: new Date().toISOString(),
      });
      emit('messages');
      return {
        nativeId: id,
        turnId: `turn-${sentCalls.length + 1}`,
        clientMessageId: context?.requestId,
      };
    },
    observe: async (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  return {
    nativeId,
    adapter,
    permissionCalls,
    sentCalls,
    getCurrentMode: () => currentMode,
    setCurrentMode: (m: string) => {
      currentMode = m;
    },
    setRunning: (running: boolean) => {
      activityState = running ? 'running' : 'idle';
      emit('session');
    },
  };
}

async function assertQuadrantLayout(page: Page, expectedTheme: 'light' | 'dark', label: string) {
  const result = await page.evaluate(() => {
    const theme = document.documentElement.dataset.theme;
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const hitCheck = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el)));
    };
    return {
      theme,
      overflow,
      inputHit: hitCheck('[data-testid="reply-input"]'),
      sendHit: hitCheck('[data-testid="send"]'),
      execHit: hitCheck('[data-testid="composer-exec-trigger"]'),
    };
  });
  assert.equal(result.theme, expectedTheme, `${label}: expected theme ${expectedTheme}`);
  assert.equal(result.overflow, false, `${label}: unexpected horizontal overflow`);
  assert.equal(result.inputHit, true, `${label}: reply-input must be unobstructed`);
  assert.equal(result.sendHit, true, `${label}: send button must be unobstructed`);
  assert.equal(result.execHit, true, `${label}: execution trigger must be unobstructed`);
}

test(
  'E2-06 (W+D+R): rapid A->B->C permission switch with delayed B response, concurrent send/queue, single-turn non-pollution, cold restart inheritance, and ceiling/auth rejection',
  { timeout: 90_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-06-'));
    const hubDir = join(root, 'hub');
    const nodeDir = join(root, 'node');
    t.after(() => rm(root, { recursive: true, force: true }));

    const hubHarness = createPermissionDraftAdapter(hubDir, false);
    const nodeHarness = createPermissionDraftAdapter(nodeDir, true);

    let hubPort = 0;
    let nodePort = 0;
    let hubDev = await startFederatedDevice(hubHarness.adapter, hubDir, 'Hub', 'hub-src', hubPort);
    hubPort = Number(new URL(hubDev.url).port);
    let nodeDev = await startFederatedDevice(
      nodeHarness.adapter,
      nodeDir,
      'Node',
      'node-src',
      nodePort,
    );
    nodePort = Number(new URL(nodeDev.url).port);
    const stopDev = async (dev: Awaited<ReturnType<typeof startFederatedDevice>>) => {
      await dev.node.close();
      await dev.server.close();
      dev.journal.close();
    };
    t.after(async () => {
      await stopDev(nodeDev).catch(() => undefined);
      await stopDev(hubDev).catch(() => undefined);
    });

    const { link } = await hubDev.client.deviceInvitation(hubDev.url);
    await nodeDev.client.registerDevice(link);
    await waitFor(() => hubDev.hub.online(nodeDev.store.id), 'node paired');
    const remoteId = (await hubDev.client.list()).sessions.find((s) => Boolean(s.device))!.id;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.addInitScript(
      (tok) => sessionStorage.setItem('ai-pier.token', tok),
      hubDev.journal.token,
    );
    await page.goto(`${hubDev.url}/#session=${encodeURIComponent(remoteId)}`);
    await page.getByTestId('reply-input').waitFor({ state: 'visible' });

    let releaseBResponse!: () => void;
    const holdBResponse = new Promise<void>((resolve) => {
      releaseBResponse = resolve;
    });
    let bHitServer!: () => void;
    const bReachedServer = new Promise<void>((resolve) => {
      bHitServer = resolve;
    });
    let cCompleted!: () => void;
    const cFinished = new Promise<void>((resolve) => {
      cCompleted = resolve;
    });
    const interceptedModes: string[] = [];

    await page.route('**/api/sessions/*/permission-mode', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { mode?: string };
      const mode = body.mode ?? '';
      interceptedModes.push(mode);
      const response = await route.fetch();
      if (mode === 'auto-review') {
        bHitServer();
        await holdBResponse;
      }
      await route.fulfill({ response });
      if (mode === 'read-only') cCompleted();
    });

    // Rapid A ('ask-user') -> B ('auto-review') -> C ('read-only') while B is still in flight
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('execution-panel').waitFor({ state: 'visible' });
    await page.getByTestId('execution-panel').getByText('自动模式').click();
    await bReachedServer;
    await page.getByTestId('execution-panel').getByText('只读').click();

    // Simultaneous send & queue while late B response has still not arrived
    await page.keyboard.press('Escape');
    await page.getByTestId('reply-input').fill('send during A->B->C race');
    const sendDone = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes('/messages'),
    );
    await page.getByTestId('send').click();
    const queueReceipt = await hubDev.client.send(
      remoteId,
      'queued during perm race',
      randomUUID(),
      {
        delivery: { mode: 'queue' },
      },
    );
    assert.equal(queueReceipt.queued, true);

    // Release late B response AFTER send/queue started -> must NOT wipe requestId, and must dispatch queued C
    releaseBResponse();
    await Promise.race([
      cFinished,
      delay(15_000).then(() => {
        throw new Error(
          `Timed out waiting for C ('read-only'); intercepted=${JSON.stringify(interceptedModes)}`,
        );
      }),
    ]);
    assert.deepEqual(
      interceptedModes,
      ['auto-review', 'read-only'],
      'rapid A->B->C switch must NOT drop C while B is in flight',
    );
    assert.equal((await sendDone).status(), 200);
    await page.unroute('**/api/sessions/*/permission-mode');

    assert.equal(nodeHarness.getCurrentMode(), 'read-only');
    assert.equal(hubDev.journal.sessionPermissionPreference(remoteId).mode, 'read-only');
    assert.equal(hubDev.journal.sessionPermissionPreference(remoteId).revision, 2);
    assert.ok(nodeHarness.sentCalls.some((c) => c.text.includes('send during A->B->C race')));

    // Single-turn permissionMode override MUST NOT pollute durable default ('read-only')
    nodeHarness.setRunning(false);
    await waitFor(
      async () => (await hubDev.client.sessionQueue(remoteId)).items.length === 0,
      'queue drained',
    );
    const revBeforeSingle = hubDev.journal.sessionPermissionPreference(remoteId).revision;
    const singleReceipt = await hubDev.client.send(remoteId, 'single-turn override', randomUUID(), {
      settings: { permissionMode: 'auto-review' },
    });
    assert.equal(
      singleReceipt.queued,
      undefined,
      'idle remote session must dispatch directly, not auto-queue on stale directory cache',
    );
    assert.equal(nodeHarness.sentCalls.at(-1)?.permissionMode, 'auto-review');
    assert.deepEqual(hubDev.journal.sessionPermissionPreference(remoteId), {
      mode: 'read-only',
      revision: revBeforeSingle,
    });

    // Cold restart Hub & Node -> direct send by public ID (no pre-list!) inherits confirmed 'read-only'
    await stopDev(hubDev);
    await stopDev(nodeDev);
    nodeHarness.setCurrentMode('ask-user');
    hubDev = await startFederatedDevice(hubHarness.adapter, hubDir, 'Hub', 'hub-src', hubPort);
    nodeDev = await startFederatedDevice(
      nodeHarness.adapter,
      nodeDir,
      'Node',
      'node-src',
      nodePort,
    );
    await waitFor(() => hubDev.hub.online(nodeDev.store.id), 'node reconnected after cold restart');
    await hubDev.client.send(remoteId, 'post-restart implicit send', randomUUID());
    assert.equal(nodeHarness.sentCalls.at(-1)?.permissionMode, 'read-only');

    // Unauthorized escalation rejection: ceiling lock + read-only share grant -> 403 & 0 native writes
    hubDev.journal.lockSessionPermissionMode(remoteId, 'read-only');
    const sendsBefore = nodeHarness.sentCalls.length;
    const permsBefore = nodeHarness.permissionCalls.length;
    await assert.rejects(hubDev.client.setSessionPermissionMode(remoteId, 'full-access'), {
      code: 'permission_locked',
      status: 403,
    });
    await assert.rejects(
      hubDev.client.send(remoteId, 'escalate attempt', randomUUID(), {
        settings: { permissionMode: 'full-access' },
      }),
      { code: 'permission_locked', status: 403 },
    );
    const share = await hubDev.client.createSessionShare(remoteId, {
      password: 'share-test-password',
      mode: 'read-only',
    });
    const login = await hubDev.client.loginShare(share.id, 'share-test-password');
    const guestRes = await fetch(
      `${hubDev.url}/api/sessions/${encodeURIComponent(remoteId)}/permission-mode`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'read-only' }),
      },
    );
    assert.equal(guestRes.status, 403);
    assert.equal(nodeHarness.sentCalls.length, sendsBefore);
    assert.equal(nodeHarness.permissionCalls.length, permsBefore);
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'E2-07 (W): dual-tab 280ms defer window conflicts, remote send, single-key delete, localStorage.clear() non-resurrection, cross-account isolation, and 4-quadrant UI gate',
  { timeout: 90_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-07-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const harness = createPermissionDraftAdapter(root, false);
    const service = new PierService(
      [{ adapter: harness.adapter, source: 'e2-codex', identityNamespace: 'codex' }],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const tokenAlice = `tok-alice-${randomUUID()}`;
    const tokenBob = `tok-bob-${randomUUID()}`;
    const policy: HubAuthPolicy = {
      resolvePrincipal: (req) => {
        const auth = req.headers.authorization;
        const tok = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '';
        if (tok === tokenAlice)
          return { id: 'user-alice', role: 'user', metadata: { name: 'Alice' } };
        if (tok === tokenBob) return { id: 'user-bob', role: 'user', metadata: { name: 'Bob' } };
        return undefined;
      },
      authorizeSession: async () => true,
    };
    const app = buildServer({ service, journal, webRoot, policy });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await app.close();
      journal.close();
    });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());

    const sessionId = (await service.list()).sessions[0]!.id;
    const sharedCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    });
    const tabA = await sharedCtx.newPage();
    const tabB = await sharedCtx.newPage();
    const pageErrors: string[] = [];
    for (const p of [tabA, tabB]) p.on('pageerror', (e) => pageErrors.push(e.message));

    const openForToken = async (page: Page, token: string) => {
      // Custom HubAuthPolicy bearer tokens stay strictly in JS memory (never persisted to
      // sessionStorage), so full-document reload/account-switch goes through about:blank
      // (firing pagehide/beforeunload teardown) before loading the target principal fragment.
      if (page.url().startsWith(baseUrl)) {
        await page.goto('about:blank');
      }
      await page.goto(
        `${baseUrl}/#token=${encodeURIComponent(token)}&session=${encodeURIComponent(sessionId)}`,
      );
      await page.getByTestId('reply-input').waitFor({ state: 'visible', timeout: 15_000 });
    };
    await Promise.all([openForToken(tabA, tokenAlice), openForToken(tabB, tokenAlice)]);

    await tabB.getByTestId('reply-input').fill('seed-alice');
    const exactKey = (await (
      await tabB.waitForFunction(() =>
        Object.keys(localStorage).find(
          (k) => k.startsWith('ai-pier.draft.') && k.includes('e2-perm-s1') && !k.includes('sent:'),
        ),
      )
    ).jsonValue()) as string;

    // 1. Competing write + single-key delete + remote send inside 280ms window preserve Tab A's typing
    await tabA.getByTestId('reply-input').fill('Tab A active typing survive');
    await tabB.evaluate((key) => {
      localStorage.setItem(
        key,
        JSON.stringify({ text: 'Tab B competing write', updatedAt: Date.now() }),
      );
      localStorage.removeItem(key);
    }, exactKey);
    await tabB.getByTestId('reply-input').fill('Tab B remote send');
    const tabBSend = tabB.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes('/messages'),
    );
    await tabB.getByTestId('send').click();
    assert.equal((await tabBSend).status(), 200);

    await tabA.waitForTimeout(450);
    assert.ok(
      (await editorValue(tabA.getByTestId('reply-input'))).includes('Tab A active typing survive'),
    );
    await openForToken(tabA, tokenAlice);
    assert.ok(
      (await editorValue(tabA.getByTestId('reply-input'))).includes('Tab A active typing survive'),
    );

    // 2. Explicit localStorage.clear() inside 280ms window MUST cancel flush and NEVER resurrect
    await tabA.getByTestId('reply-input').fill('Dirty draft doomed by clear');
    await tabB.evaluate(() => localStorage.clear());
    await tabA.waitForTimeout(450);
    const remainingKeys = await tabA.evaluate(() =>
      Object.keys(localStorage).filter((k) => k.startsWith('ai-pier.draft.')),
    );
    assert.deepEqual(remainingKeys, []);
    assert.equal(await editorValue(tabA.getByTestId('reply-input')), '');
    await openForToken(tabA, tokenAlice);
    assert.equal(await editorValue(tabA.getByTestId('reply-input')), '');

    // 3. Cross-account pollution rejection (Alice vs Bob)
    await tabA.getByTestId('reply-input').fill('Alice confidential draft');
    await tabA.waitForTimeout(400);
    await openForToken(tabA, tokenBob);
    assert.equal(await editorValue(tabA.getByTestId('reply-input')), '');
    await tabA.getByTestId('reply-input').fill('Bob private draft');
    await tabA.waitForTimeout(400);
    await openForToken(tabA, tokenAlice);
    assert.equal(await editorValue(tabA.getByTestId('reply-input')), 'Alice confidential draft');

    // 4. Four-quadrant UI verification (1440x900 & 390x844 × light & dark)
    for (const q of [
      { width: 1440, height: 900, theme: 'light' as const, mobile: false },
      { width: 1440, height: 900, theme: 'dark' as const, mobile: false },
      { width: 390, height: 844, theme: 'light' as const, mobile: true },
      { width: 390, height: 844, theme: 'dark' as const, mobile: true },
    ]) {
      const ctx = await browser.newContext({
        viewport: { width: q.width, height: q.height },
        colorScheme: q.theme,
        isMobile: q.mobile,
        hasTouch: q.mobile,
      });
      const p = await ctx.newPage();
      p.on('pageerror', (e) => pageErrors.push(e.message));
      await p.addInitScript(
        ({ tok, theme }) => {
          sessionStorage.setItem('ai-pier.token', tok);
          localStorage.setItem('ai-pier.theme', theme);
        },
        { tok: tokenAlice, theme: q.theme },
      );
      await p.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`);
      await p.getByTestId('reply-input').waitFor({ state: 'visible', timeout: 15_000 });
      await p.getByTestId('reply-input').fill('quadrant check');
      await p.getByTestId('send').waitFor({ state: 'visible', timeout: 5_000 });
      await assertQuadrantLayout(p, q.theme, `${q.width}x${q.height}-${q.theme}`);
      await ctx.close();
    }
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'E2-08a (P1-13 Scenario A): A->B->A while B is still in flight MUST send recovery A and land on A, never B',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-08a-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const harness = createPermissionDraftAdapter(root, true);
    harness.setCurrentMode('read-only');
    const service = new PierService(
      [{ adapter: harness.adapter, source: 'e2-p13a', identityNamespace: 'codex' }],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({ service, journal, webRoot });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await app.close();
      journal.close();
    });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());

    const sessionId = (await service.list()).sessions[0]!.id;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.addInitScript((tok) => sessionStorage.setItem('ai-pier.token', tok), journal.token);
    await page.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`);
    await page.getByTestId('reply-input').waitFor({ state: 'visible', timeout: 15_000 });

    let releaseBResponse!: () => void;
    const holdBResponse = new Promise<void>((resolve) => {
      releaseBResponse = resolve;
    });
    let bHitServer!: () => void;
    const bReachedServer = new Promise<void>((resolve) => {
      bHitServer = resolve;
    });
    let aFinishedResolve!: () => void;
    const aFinished = new Promise<void>((resolve) => {
      aFinishedResolve = resolve;
    });
    const interceptedModes: string[] = [];

    await page.route('**/api/sessions/*/permission-mode', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { mode?: string };
      const mode = body.mode ?? '';
      interceptedModes.push(mode);
      const response = await route.fetch();
      if (mode === 'auto-review') {
        bHitServer();
        await holdBResponse;
      }
      await route.fulfill({ response });
      if (mode === 'read-only') aFinishedResolve();
    });

    // Session starts in A ('read-only'). Switch to B ('auto-review'), then BEFORE B returns, switch back to A ('read-only').
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('execution-panel').waitFor({ state: 'visible' });
    await page.getByTestId('execution-panel').getByText('自动模式').click();
    await bReachedServer;
    await page.getByTestId('execution-panel').getByText('只读').click();

    // Release delayed B response -> recovery A MUST be dispatched and land as final mode!
    releaseBResponse();
    await Promise.race([
      aFinished,
      delay(5_000).then(() => {
        throw new Error(
          `Expected recovery A ('read-only') to be dispatched after B; intercepted=${JSON.stringify(interceptedModes)}`,
        );
      }),
    ]);

    await page.unroute('**/api/sessions/*/permission-mode');
    assert.deepEqual(interceptedModes, ['auto-review', 'read-only']);
    assert.equal(harness.getCurrentMode(), 'read-only');
    assert.equal(journal.sessionPermissionPreference(sessionId).mode, 'read-only');
    await waitFor(async () => {
      const text = (await page.getByTestId('composer-exec-trigger').textContent()) ?? '';
      return text.includes('只读');
    }, 'UI trigger settled on read-only');
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'E2-08b (P1-13 Scenario B): Concurrent A->B->C where B executes slower than C MUST serialize and land C in runtime and journal',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-08b-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    let currentMode = 'ask-user';
    const nativeId = 'e2-p13b-s1';
    const startedOrder: string[] = [];
    const completedOrder: string[] = [];
    const baseHarness = createPermissionDraftAdapter(root, true);
    const adapter: Adapter = {
      ...baseHarness.adapter,
      list: async () => [
        {
          nativeId,
          title: 'Concurrent Permission Race',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'running' },
        },
      ],
      lookup: async (id) => {
        if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
        return {
          nativeId,
          title: 'Concurrent Permission Race',
          cwd: root,
          updatedAt: new Date().toISOString(),
          activity: { state: 'running' },
        };
      },
      read: async (id) => {
        if (id !== nativeId) throw new PierError('session_not_found', 'not found', 404);
        return {
          session: {
            nativeId,
            title: 'Concurrent Permission Race',
            cwd: root,
            updatedAt: new Date().toISOString(),
            activity: { state: 'running' },
          },
          messages: [],
          access: { mode: 'reply' as const },
          canConfigureReply: true,
          replySelection: { model: 'gpt-5.4', permissionMode: currentMode },
        };
      },
      setPermissionMode: async (_id, mode) => {
        startedOrder.push(mode);
        // Inject B ('auto-review') much slower than C ('read-only')
        await delay(mode === 'auto-review' ? 150 : 5);
        currentMode = mode;
        completedOrder.push(mode);
        return { permissionMode: mode };
      },
    };

    const service = new PierService(
      [{ adapter, source: 'e2-p13b', identityNamespace: 'codex' }],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({ service, journal });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await app.close();
      journal.close();
    });

    const client = new PierClient({ baseUrl, token: journal.token });
    const sessionId = (await service.list()).sessions[0]!.id;

    // 1. Concurrent HTTP POSTs: B starts first (slow 150ms), C arrives 25ms later (fast 5ms)
    const reqB = client.setSessionPermissionMode(sessionId, 'auto-review');
    await delay(25);
    const reqC = client.setSessionPermissionMode(sessionId, 'read-only');
    await Promise.all([reqB, reqC]);

    assert.deepEqual(
      startedOrder,
      ['auto-review', 'read-only'],
      'server MUST serialize per-session permission switches in arrival order',
    );
    assert.deepEqual(
      completedOrder,
      ['auto-review', 'read-only'],
      'slow B MUST NEVER finish after C and overwrite runtime',
    );
    assert.equal(currentMode, 'read-only', 'runtime final mode MUST strictly be C');
    assert.equal(
      journal.sessionPermissionPreference(sessionId).mode,
      'read-only',
      'journal final mode MUST strictly be C',
    );
    assert.equal(journal.sessionPermissionPreference(sessionId).revision, 2);

    // 2. Direct PierService concurrent calls also serialize strictly per session
    startedOrder.length = 0;
    completedOrder.length = 0;
    currentMode = 'ask-user';
    const svcB = service.setSessionPermissionMode(sessionId, 'auto-review');
    await delay(20);
    const svcC = service.setSessionPermissionMode(sessionId, 'full-access');
    await Promise.all([svcB, svcC]);
    assert.deepEqual(startedOrder, ['auto-review', 'full-access']);
    assert.deepEqual(completedOrder, ['auto-review', 'full-access']);
    assert.equal(currentMode, 'full-access');
  },
);

test(
  'E2-09 (R2-P1-13a): Leaving session while read-only switch is in flight, remote client escalates to full-access, remounting and clicking read-only MUST dispatch real switch and NOT be swallowed by stale lastConfirmed',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-09-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const harness = createPermissionDraftAdapter(root, true);
    harness.setCurrentMode('full-access');
    const service = new PierService(
      [{ adapter: harness.adapter, source: 'e2-p13a-stale', identityNamespace: 'codex' }],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({ service, journal, webRoot });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await app.close();
      journal.close();
    });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox'],
    });
    t.after(() => browser.close());

    const sessionId = (await service.list()).sessions[0]!.id;
    const otherClient = new PierClient({ baseUrl, token: journal.token });
    const isolatedClient = new PierClient({ baseUrl, token: journal.token });
    assert.equal(getPermissionSwitchEpoch(sessionId, otherClient), 0);
    assert.equal(bumpPermissionSwitchEpoch(sessionId, otherClient), 1);
    assert.equal(
      getPermissionSwitchEpoch(sessionId, isolatedClient),
      0,
      'permission switch state MUST be isolated per (client, sessionId)',
    );
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.addInitScript((tok) => sessionStorage.setItem('ai-pier.token', tok), journal.token);
    await page.goto(`${baseUrl}/#session=${encodeURIComponent(sessionId)}`);
    await page.getByTestId('reply-input').waitFor({ state: 'visible', timeout: 15_000 });

    let firstHitResolve!: () => void;
    const firstHit = new Promise<void>((resolve) => {
      firstHitResolve = resolve;
    });
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstDoneResolve!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      firstDoneResolve = resolve;
    });
    let secondDoneResolve!: () => void;
    const secondDone = new Promise<void>((resolve) => {
      secondDoneResolve = resolve;
    });
    const interceptedModes: string[] = [];

    await page.route('**/api/sessions/*/permission-mode', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { mode?: string };
      const mode = body.mode ?? '';
      const callIndex = interceptedModes.length;
      interceptedModes.push(mode);
      if (callIndex === 0) {
        firstHitResolve();
        await holdFirst;
      }
      const response = await route.fetch();
      await route.fulfill({ response });
      if (callIndex === 0) firstDoneResolve();
      if (callIndex === 1) secondDoneResolve();
    });

    // 1. Trigger live switch to 'read-only' and hold its HTTP response in flight
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('execution-panel').waitFor({ state: 'visible' });
    await page.getByTestId('execution-panel').getByText('只读').click();
    await firstHit;

    // 2. Leave session within the SAME SPA runtime (unmount Composer/useLivePermissionSwitch) BEFORE response returns
    await page.evaluate(() => {
      window.location.hash = '';
    });
    await page.getByTestId('reply-input').waitFor({ state: 'hidden', timeout: 10_000 });

    // 3. Let the in-flight 'read-only' request finish while unmounted (populates lastConfirmed = 'read-only'),
    //    and another client immediately escalates the session to 'full-access' before the user returns
    releaseFirst();
    await firstDone;
    assert.equal(harness.getCurrentMode(), 'read-only');

    // 4. Another client escalates the session to 'full-access'
    await otherClient.setSessionPermissionMode(sessionId, 'full-access');
    await page.waitForTimeout(80);
    assert.equal(harness.getCurrentMode(), 'full-access');
    assert.equal(journal.sessionPermissionPreference(sessionId).mode, 'full-access');

    // 5. Re-enter session in the same SPA runtime -> remount loads authoritative 'full-access'
    //    (both cached snapshot and fresh server refetch report 'full-access', so currentMode never changes while mounted!)
    const freshDetail = page.waitForResponse(
      (r) =>
        r.request().method() === 'GET' &&
        r.url().includes(`/api/sessions/${encodeURIComponent(sessionId)}`) &&
        !r.url().includes('/permission'),
    );
    await page.evaluate((id) => {
      window.location.hash = `#session=${encodeURIComponent(id)}`;
    }, sessionId);
    await freshDetail;
    await page.getByTestId('reply-input').waitFor({ state: 'visible', timeout: 15_000 });
    await waitFor(async () => {
      const text = (await page.getByTestId('composer-exec-trigger').textContent()) ?? '';
      return text.includes('完全访问');
    }, 'remounted composer shows authoritative full-access');

    // 6. Click '只读' again -> MUST dispatch a real switch request and land on 'read-only'
    await page.getByTestId('composer-exec-trigger').click();
    await page.getByTestId('execution-panel').waitFor({ state: 'visible' });
    await page.getByTestId('execution-panel').getByText('只读').click();

    await Promise.race([
      secondDone,
      delay(5_000).then(() => {
        throw new Error(
          `Stale lastConfirmed swallowed read-only switch! intercepted=${JSON.stringify(interceptedModes)}, currentMode=${harness.getCurrentMode()}`,
        );
      }),
    ]);

    await page.unroute('**/api/sessions/*/permission-mode');
    assert.deepEqual(interceptedModes, ['read-only', 'read-only']);
    assert.equal(harness.getCurrentMode(), 'read-only');
    assert.equal(journal.sessionPermissionPreference(sessionId).mode, 'read-only');
    await waitFor(async () => {
      const text = (await page.getByTestId('composer-exec-trigger').textContent()) ?? '';
      return text.includes('只读');
    }, 'UI trigger settled back on read-only');
    assert.deepEqual(pageErrors, []);
  },
);

test(
  'E2-10 (R3-#11 SQLite symmetry): Stale expectedRevision is rejected with 409 permission_conflict BEFORE calling runtime setPermissionMode',
  { timeout: 30_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e2-10-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const harness = createPermissionDraftAdapter(root, true);
    const service = new PierService(
      [{ adapter: harness.adapter, source: 'e2-r3-11-sqlite', identityNamespace: 'codex' }],
      () => true,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({ service, journal });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await app.close();
      journal.close();
    });

    const client = new PierClient({ baseUrl, token: journal.token });
    const sessionId = (await service.list()).sessions[0]!.id;

    await client.setSessionPermissionMode(sessionId, 'read-only');
    assert.equal(harness.getCurrentMode(), 'read-only');
    assert.deepEqual(journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 1,
    });

    const callsBefore = harness.permissionCalls.length;
    const staleRes = await fetch(
      `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${journal.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'full-access', expectedRevision: 0 }),
      },
    );
    assert.equal(staleRes.status, 409);
    const body = (await staleRes.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'permission_conflict');
    assert.equal(
      harness.permissionCalls.length,
      callsBefore,
      'SQLite Hub MUST reject stale expectedRevision BEFORE invoking runtime setPermissionMode',
    );
    assert.equal(harness.getCurrentMode(), 'read-only');
    assert.deepEqual(journal.sessionPermissionPreference(sessionId), {
      mode: 'read-only',
      revision: 1,
    });
  },
);
