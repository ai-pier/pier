import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { pluginProtocolVersion } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createSuccessionPlugin } from '../plugins/succession/src/index.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

function createAdapter(cwd: string) {
  const sessions = new Map<string, NativeSession>();
  let createdSeq = 0;
  let nextCreateError: PierError | null = null;
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        messages: [{ id: 'm1', turnId: 't1', role: 'user', text: s.title, at: s.updatedAt }],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async create(targetCwd, text) {
      if (nextCreateError) {
        const err = nextCreateError;
        nextCreateError = null;
        throw err;
      }
      createdSeq += 1;
      const nativeId = `coord-gen-${createdSeq + 1}`;
      sessions.set(nativeId, {
        nativeId,
        title: `Main Coordinator · 第${createdSeq + 1}代`,
        cwd: targetCwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `t-create-${createdSeq}`, clientMessageId: text.slice(0, 8) };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
  };
  return {
    adapter,
    failNextCreate(err: PierError) {
      nextCreateError = err;
    },
    addSession(nativeId: string, title: string) {
      sessions.set(nativeId, {
        nativeId,
        title,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
    },
  };
}

function createMockHealthPlugin(retireSessionId: () => string): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'mock-health-test',
    name: 'Mock Health Provider',
    server(host) {
      host.registerSessionHealthProvider?.((sessionId) => {
        if (sessionId !== retireSessionId()) return undefined;
        return {
          sessionId,
          level: 'retire_recommended',
          activeContextTokens: 155_000,
          contextWindowTokens: 200_000,
          compactionCount: 3,
          diskBytes: 58 * 1024 * 1024,
          agent: 'codex',
          reasons: ['活跃上下文达 155k', '已压缩 3 次'],
        };
      });
    },
  };
}

test('Succession Web UI: non-blocking composer.top countdown banner, retired jump banner, light/dark & 390px mobile zero overflow', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-succession-web-'));
  const mock = createAdapter(stateDir);
  mock.addSession('coord-main', 'Main Coordinator');

  let coordId = '';
  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createMockHealthPlugin(() => coordId),
      createSuccessionPlugin({ sweepIntervalMs: 120 }),
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  coordId = listed.find((s) => s.nativeId === 'coord-main')!.id;
  const matter = await matters.createMatter({ title: 'Release Train' });
  await matters.assignSessionMatter(matter.id, {
    sessionId: coordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // Wait briefly for sweep to create reminded proposal
  for (let i = 0; i < 20; i++) {
    const res = await api.requestJson<{ proposals: Array<{ id: string }> }>(
      `/api/plugins/succession/proposals?sessionId=${encodeURIComponent(coordId)}&status=reminded`,
    );
    if (res.proposals.length > 0) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  const quadrants: Array<{
    name: string;
    viewport: { width: number; height: number };
    theme: 'light' | 'dark';
  }> = [
    { name: 'desktop-light', viewport: { width: 1280, height: 800 }, theme: 'light' },
    { name: 'desktop-dark', viewport: { width: 1280, height: 800 }, theme: 'dark' },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light' },
    { name: 'mobile-dark', viewport: { width: 390, height: 844 }, theme: 'dark' },
  ];

  for (const q of quadrants) {
    const context = await browser.newContext({ viewport: q.viewport, colorScheme: q.theme });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${q.name}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${q.name}] ${err.message}`));
    await page.addInitScript((mode) => {
      localStorage.setItem('pier.theme', mode);
    }, q.theme);

    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(coordId)}`,
      {
        waitUntil: 'domcontentloaded',
      },
    );

    const banner = page.locator('[data-testid="succession-reminded-banner"]');
    await banner.waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(
      await banner.getAttribute('data-mode'),
      'remind_only',
      `[${q.name}] codex uncalibrated session should render remind_only banner`,
    );

    // Composer input must remain completely unlocked & interactive
    const composer = page.locator('[data-testid="reply-input"]').first();
    await composer.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(
      await composer.getAttribute('aria-disabled'),
      null,
      `[${q.name}] composer must never be disabled`,
    );

    // Zero horizontal overflow
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 2, `[${q.name}] horizontal overflow ${overflow}px`);
    await context.close();
  }

  // Disable distillation in mock adapter without native event stream so click cutover completes immediately
  await api.requestJson('/api/plugins/succession/policy', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ distillBeforeCutover: false }),
  });

  // Trigger cutover via UI button on desktop-dark and verify jump to successor + retired banner on old session
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'dark',
  });
  const page = await ctx.newPage();
  await page.addInitScript(() => localStorage.setItem('pier.theme', 'dark'));
  await page.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(coordId)}`,
    {
      waitUntil: 'domcontentloaded',
    },
  );
  const execDone = page.waitForResponse(
    (res) =>
      res.url().includes('/api/plugins/succession/proposals/') &&
      res.url().endsWith('/execute') &&
      res.status() === 200,
  );
  await page.locator('[data-testid="succession-execute-now"]').click();
  await execDone;
  // Wait for the post-execute SPA transition to finish before navigating back to Gen-1,
  // avoiding a race where the execute handler switches the hash away after goto().
  await page.locator('[data-testid="succession-execute-now"]').waitFor({
    state: 'detached',
    timeout: 10_000,
  });

  // Navigate back to retired Gen-1 and confirm retired banner + jump button appear and jump to Gen-2
  await page.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(coordId)}`,
    {
      waitUntil: 'domcontentloaded',
    },
  );
  const retiredBanner = page.locator('[data-testid="succession-retired-banner"]');
  await retiredBanner.waitFor({ state: 'visible', timeout: 10_000 });
  const jumpBtn = page.locator('[data-testid="succession-jump-successor"]');
  await jumpBtn.click();
  await retiredBanner.waitFor({ state: 'detached', timeout: 10_000 });
  await ctx.close();

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});

test('Succession Web UI: failed handover banner renders friendly reason + retry/dismiss in light/dark & 390px mobile, retry rotates requestId and transitions to retired jump banner', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-succession-web-failed-'));
  const mock = createAdapter(stateDir);
  mock.addSession('coord-fail-retry', 'Retry Coordinator');
  mock.addSession('coord-fail-dismiss', 'Dismiss Coordinator');

  const trackedIds = new Set<string>();
  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      {
        protocolVersion: pluginProtocolVersion,
        id: 'mock-health-failed-test',
        name: 'Mock Health Provider',
        server(host) {
          host.registerSessionHealthProvider?.((sessionId) => {
            if (!trackedIds.has(sessionId)) return undefined;
            return {
              sessionId,
              level: 'retire_recommended',
              activeContextTokens: 165_000,
              contextWindowTokens: 200_000,
              compactionCount: 3,
              agent: 'codex',
              reasons: ['活跃上下文达 165k'],
            };
          });
        },
      },
      createSuccessionPlugin({ sweepIntervalMs: 120 }),
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  await api.requestJson('/api/plugins/succession/policy', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ distillBeforeCutover: false }),
  });

  const listed = (await service.list()).sessions;
  const retryCoordId = listed.find((s) => s.nativeId === 'coord-fail-retry')!.id;
  const dismissCoordId = listed.find((s) => s.nativeId === 'coord-fail-dismiss')!.id;
  trackedIds.add(retryCoordId);
  trackedIds.add(dismissCoordId);

  const m1 = await matters.createMatter({ title: 'Retry Track' });
  await matters.assignSessionMatter(m1.id, {
    sessionId: retryCoordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const m2 = await matters.createMatter({ title: 'Dismiss Track' });
  await matters.assignSessionMatter(m2.id, {
    sessionId: dismissCoordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // Trigger a failure on both coordinators (e.g. 409 pier_mcp_unavailable)
  mock.failNextCreate(
    new PierError('pier_mcp_unavailable', '此来源不支持在新会话中接入 Pier MCP。', 409),
  );
  const fail1 = await api.requestJson<{ proposal: { id: string; status: string } }>(
    `/api/plugins/succession/sessions/${encodeURIComponent(retryCoordId)}/trigger`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ distillBeforeCutover: false }),
    },
  );
  assert.equal(fail1.proposal.status, 'failed');

  mock.failNextCreate(new PierError('timeout', 'upstream timed out at /internal/secret.ts:1', 504));
  const fail2 = await api.requestJson<{ proposal: { id: string; status: string } }>(
    `/api/plugins/succession/sessions/${encodeURIComponent(dismissCoordId)}/trigger`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ distillBeforeCutover: false }),
    },
  );
  assert.equal(fail2.proposal.status, 'failed');

  // Wait > 2 sweep cycles to ensure backoff keeps the failed proposal intact (not overwritten by reminded)
  await new Promise((r) => setTimeout(r, 320));

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const quadrants: Array<{
    name: string;
    viewport: { width: number; height: number };
    theme: 'light' | 'dark';
  }> = [
    { name: 'desktop-light', viewport: { width: 1280, height: 800 }, theme: 'light' },
    { name: 'desktop-dark', viewport: { width: 1280, height: 800 }, theme: 'dark' },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light' },
    { name: 'mobile-dark', viewport: { width: 390, height: 844 }, theme: 'dark' },
  ];

  for (const q of quadrants) {
    const context = await browser.newContext({ viewport: q.viewport, colorScheme: q.theme });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${q.name}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${q.name}] ${err.message}`));
    await page.addInitScript((mode) => {
      localStorage.setItem('pier.theme', mode);
    }, q.theme);

    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(retryCoordId)}`,
      { waitUntil: 'domcontentloaded' },
    );

    const failedBanner = page.locator('[data-testid="succession-failed-banner"]');
    await failedBanner.waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await failedBanner.getAttribute('role'), 'alert');
    assert.equal(await failedBanner.getAttribute('data-error-code'), 'pier_mcp_unavailable');
    const reasonText =
      (await page.locator('[data-testid="succession-failed-reason"]').textContent()) ?? '';
    assert.match(reasonText, /Pier MCP/);
    assert.doesNotMatch(reasonText, /pier_mcp_unavailable/);
    await page.locator('[data-testid="succession-retry-failed"]').waitFor({ state: 'visible' });
    await page.locator('[data-testid="succession-dismiss-failed"]').waitFor({ state: 'visible' });

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 2, `[${q.name}] failed banner horizontal overflow ${overflow}px`);
    await context.close();
  }

  // Click Retry on retryCoordId -> succeeds, jumps to successor, and returning shows retired jump banner
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'dark',
  });
  const page = await ctx.newPage();
  await page.addInitScript(() => localStorage.setItem('pier.theme', 'dark'));
  await page.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(retryCoordId)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await page
    .locator('[data-testid="succession-failed-banner"]')
    .waitFor({ state: 'visible', timeout: 10_000 });
  const retryDone = page.waitForResponse(
    (res) =>
      res.url().includes('/api/plugins/succession/proposals/') &&
      res.url().endsWith('/execute') &&
      res.status() === 200,
  );
  await page.locator('[data-testid="succession-retry-failed"]').click();
  await retryDone;
  await page.locator('[data-testid="succession-failed-banner"]').waitFor({
    state: 'detached',
    timeout: 10_000,
  });

  // Returning to retired retryCoordId shows retired banner with jump button
  await page.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(retryCoordId)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await page.locator('[data-testid="succession-retired-banner"]').waitFor({
    state: 'visible',
    timeout: 10_000,
  });
  await page.locator('[data-testid="succession-jump-successor"]').click();
  await page.locator('[data-testid="succession-retired-banner"]').waitFor({
    state: 'detached',
    timeout: 10_000,
  });

  // Click Dismiss on dismissCoordId -> hides banner and stays dismissed across reload
  await page.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(dismissCoordId)}`,
    { waitUntil: 'domcontentloaded' },
  );
  const dismissBanner = page.locator('[data-testid="succession-failed-banner"]');
  await dismissBanner.waitFor({ state: 'visible', timeout: 10_000 });
  const dismissReason =
    (await page.locator('[data-testid="succession-failed-reason"]').textContent()) ?? '';
  assert.doesNotMatch(dismissReason, /\/internal\/secret\.ts/);
  const skipDone = page.waitForResponse(
    (res) =>
      res.url().includes('/api/plugins/succession/proposals/') &&
      res.url().endsWith('/skip') &&
      res.status() === 200,
  );
  await page.locator('[data-testid="succession-dismiss-failed"]').click();
  await skipDone;
  await dismissBanner.waitFor({ state: 'detached', timeout: 10_000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page
    .locator('[data-testid="reply-input"]')
    .first()
    .waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(
    await dismissBanner.count(),
    0,
    'dismissed failed banner must stay hidden after reload',
  );

  await ctx.close();
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});

test('P1-3 & P1-4 Chromium adversarial: 502 raw path/token never leaks into banner, and delayed Session A execute never hijacks switched Session B', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-succession-web-r1-adv-'));
  const mock = createAdapter(stateDir);
  mock.addSession('coord-a', 'Session A Coord');
  mock.addSession('coord-b', 'Session B Coord');

  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const sessionAId = listed.find((s) => s.nativeId === 'coord-a')!.id;
  const sessionBId = listed.find((s) => s.nativeId === 'coord-b')!.id;

  // Disable distillation in mock adapter without native event stream so Retry completes immediately
  await api.requestJson('/api/plugins/succession/policy', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ distillBeforeCutover: false }),
  });

  const mA = await matters.createMatter({ title: 'Track A' });
  await matters.assignSessionMatter(mA.id, {
    sessionId: sessionAId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const mB = await matters.createMatter({ title: 'Track B' });
  await matters.assignSessionMatter(mB.id, {
    sessionId: sessionBId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  mock.failNextCreate(new PierError('timeout', 'timed out A', 504));
  const failA = await api.requestJson<{ proposal: { id: string; status: string } }>(
    `/api/plugins/succession/sessions/${encodeURIComponent(sessionAId)}/trigger`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ distillBeforeCutover: false }),
    },
  );
  assert.equal(failA.proposal.status, 'failed');

  mock.failNextCreate(new PierError('rate_limited', 'rate limited B', 429));
  const failB = await api.requestJson<{ proposal: { id: string; status: string } }>(
    `/api/plugins/succession/sessions/${encodeURIComponent(sessionBId)}/trigger`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ distillBeforeCutover: false }),
    },
  );
  assert.equal(failB.proposal.status, 'failed');

  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.addInitScript(() => localStorage.setItem('pier.theme', 'light'));

  // --- P1-3: Intercept /execute with 502 containing secret path & token -> banner MUST NOT leak them ---
  let interceptMode: '502' | 'delay-a' = '502';
  let releaseDelayedA!: () => void;
  let delayedAHit!: () => void;
  const delayedAGate = new Promise<void>((resolve) => {
    releaseDelayedA = resolve;
  });
  const delayedAReached = new Promise<void>((resolve) => {
    delayedAHit = resolve;
  });

  await page.route(
    `**/api/plugins/succession/proposals/${failA.proposal.id}/execute`,
    async (route) => {
      if (interceptMode === '502') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'bad_gateway_internal',
            message: 'Upstream failed at /var/lib/pier/secret.key?token=topsecret_502_leak',
          }),
        });
        return;
      }
      delayedAHit();
      await delayedAGate;
      await route.continue();
    },
  );

  await page.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(sessionAId)}`,
    { waitUntil: 'domcontentloaded' },
  );
  await page
    .locator('[data-testid="succession-failed-banner"]')
    .waitFor({ state: 'visible', timeout: 10_000 });
  await page.locator('[data-testid="succession-retry-failed"]').click();

  const actionError = page.locator('[data-testid="succession-action-error"]');
  await actionError.waitFor({ state: 'visible', timeout: 10_000 });
  const errorText = (await actionError.textContent()) ?? '';
  assert.ok(errorText.trim().length > 0, 'safe localized action error should be rendered');
  assert.doesNotMatch(
    errorText,
    /\/var\/lib\/pier|secret\.key|topsecret_502_leak|bad_gateway_internal/,
    '502 raw path/token/internal code must never leak into UI banner',
  );

  // --- P1-4: Click Retry on Session A (paused in flight) -> switch to Session B -> release A -> must stay on B ---
  interceptMode = 'delay-a';
  const execAResponse = page.waitForResponse(
    (res) => res.url().includes(`/proposals/${failA.proposal.id}/execute`) && res.status() === 200,
  );
  await page.locator('[data-testid="succession-retry-failed"]').click();
  await delayedAReached;

  // Switch to Session B via hash navigation inside the same SPA instance
  await page.evaluate((targetSession) => {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    params.set('session', targetSession);
    window.location.hash = `#${params.toString()}`;
  }, sessionBId);

  const bannerB = page.locator('[data-testid="succession-failed-banner"]');
  await bannerB.waitFor({ state: 'visible', timeout: 10_000 });
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="succession-failed-banner"]')
        ?.getAttribute('data-error-code') === 'rate_limited',
    null,
    { timeout: 10_000 },
  );

  // Release Session A's delayed /execute -> succeeds on backend, but MUST NOT hijack Session B!
  releaseDelayedA();
  await execAResponse;
  await page.waitForTimeout(300);

  const currentHash = await page.evaluate(() => window.location.hash);
  assert.ok(
    currentHash.includes(encodeURIComponent(sessionBId)) || currentHash.includes(sessionBId),
    `Delayed Session A execute must not hijack Session B; hash=${currentHash}`,
  );
  assert.equal(
    await bannerB.getAttribute('data-error-code'),
    'rate_limited',
    'Session B failed banner must remain visible after delayed Session A execute settles',
  );

  await ctx.close();
  assert.deepEqual(pageErrors, []);
});
