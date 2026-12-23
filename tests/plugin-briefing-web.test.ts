import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createBriefingPlugin } from '../plugins/briefing/src/index.ts';

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  );
}

test(
  'plugin-briefing Web E2E: 0-coordinator default, progressive dismissible hint, multi-instance create/switch/delete, desktop 1440px + mobile 390px light & dark, zero native select',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-web-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const delivered: Array<{ nativeId: string; text: string }> = [];
    const sessions: NativeSession[] = [
      {
        nativeId: 'sess-alpha',
        title: 'API Gateway Lead',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'waiting-approval' },
      },
      {
        nativeId: 'sess-beta',
        title: 'Docs Pipeline',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'waiting-input' },
      },
      {
        nativeId: 'sess-coord',
        title: 'Global Coordinator',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
    ];

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [...sessions];
      },
      async lookup(nativeId) {
        const found = sessions.find((s) => s.nativeId === nativeId);
        if (!found) throw new PierError('not_found', 'Not found', 404);
        return found;
      },
      async read(nativeId) {
        const session = await this.lookup(nativeId);
        return {
          session,
          access: { mode: 'reply' },
          messages: [
            { id: 'm1', turnId: 't1', role: 'user', text: 'Init' },
            { id: 'm2', turnId: 't1', role: 'assistant', text: 'Waiting for instruction' },
          ],
        };
      },
      async send(nativeId, text) {
        await this.lookup(nativeId);
        delivered.push({ nativeId, text });
        return { nativeId };
      },
    };

    const journal = new SendJournal(dir);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa' }], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [createBriefingPlugin({ digestTimeoutMs: 1000 })],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: `Bearer ${journal.token}` };

    const listRes = await server.inject({ method: 'GET', url: '/api/sessions', headers });
    const sessionList = listRes.json<{ sessions: Array<{ id: string; title: string }> }>().sessions;
    const alphaId = sessionList.find((s) => s.title === 'API Gateway Lead')!.id;
    const betaId = sessionList.find((s) => s.title === 'Docs Pipeline')!.id;
    const coordId = sessionList.find((s) => s.title === 'Global Coordinator')!.id;

    // Trigger deterministic attention reconcile so the 2 waiting sessions appear in 0-model queue
    await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/digest',
      headers,
      payload: {},
    });
    const detItems = (
      await server.inject({
        method: 'GET',
        url: '/api/plugins/briefing/items?source=deterministic',
        headers,
      })
    ).json<{ items: Array<{ id: string; sessionId: string }> }>().items;
    const alphaDetId = detItems.find((i) => i.sessionId === alphaId)!.id;
    const betaDetId = detItems.find((i) => i.sessionId === betaId)!.id;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrors = (page: Page, label: string) => {
      page.on('response', (res) => {
        if (res.status() >= 400 && !res.url().endsWith('/api/devices')) {
          errors.push(`[${label}] HTTP ${res.status()} ${res.url()}`);
        }
      });
      page.on('console', (msg) => {
        if (
          msg.type() === 'error' &&
          !msg.text().includes('Failed to load resource: the server responded with a status of 404')
        ) {
          errors.push(`[${label}] console.error: ${msg.text()}`);
        }
      });
      page.on('pageerror', (err) => {
        errors.push(`[${label}] pageerror: ${err.message}`);
      });
    };

    // --- 1. Desktop 1440x900: 0-coordinator default + progressive dismissible hint ---
    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    desktop.setDefaultTimeout(8000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const briefingTab = desktop.locator('[data-workspace-view-tab="briefing"]');
    await briefingTab.waitFor();

    // Verify rail badge = 2 (the 2 deterministic waiting leads; 0 coordinators auto-created!)
    const railBadge = desktop.getByTestId('rail-view-badge-briefing');
    await railBadge.waitFor();
    assert.equal((await railBadge.innerText()).trim(), '2');

    await briefingTab.click();
    await desktop.getByTestId('briefing-view-root').waitFor();
    await desktop.getByTestId('briefing-deterministic-header').waitFor();
    await desktop.getByTestId(`briefing-card-${alphaDetId}`).waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop 0-coord light');

    // Progressive onboarding hint must appear (>= 2 waiting leads & 0 enabled coordinators)
    await desktop.getByTestId('briefing-onboarding-hint').waitFor();
    await desktop.getByTestId('briefing-onboarding-dismiss-btn').click();
    await desktop.getByTestId('briefing-onboarding-hint').waitFor({ state: 'hidden' });

    // Reload -> dismissed hint must NOT reappear!
    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="briefing"]').click();
    await desktop.getByTestId('briefing-view-root').waitFor();
    assert.equal(await desktop.getByTestId('briefing-onboarding-hint').count(), 0);

    // --- 2. Create 2 coordinator instances via UI modal (verify ZERO native <select>) ---
    await desktop.getByTestId('briefing-new-coordinator-btn').click();
    await desktop.getByTestId('briefing-settings-modal').waitFor();
    assert.equal(
      await desktop.locator('select').count(),
      0,
      'Briefing UI must never render native <select>',
    );
    await desktop.getByTestId('briefing-coord-name-input').fill('全局总控');
    await desktop.getByTestId('briefing-save-settings-btn').click();
    await desktop.getByTestId('briefing-settings-modal').waitFor({ state: 'hidden' });
    await desktop.getByTestId('briefing-coordinator-bar').waitFor();

    // Create second coordinator instance scoped to standalone
    const secondCoordRes = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/coordinators',
      headers,
      payload: { name: '独立线总控', scope: { kind: 'standalone' } },
    });
    const secondCoordId = secondCoordRes.json<{ coordinator: { id: string } }>().coordinator.id;

    // Trigger Digest Now while unbound -> fail-visible error banner appears, deterministic cards stay interactive!
    await desktop.getByTestId('briefing-digest-btn').click();
    const errBanner = desktop.getByTestId('briefing-digest-error-banner');
    await errBanner.waitFor();
    assert.match(await errBanner.innerText(), /尚未绑定会话/);
    await desktop.getByTestId(`briefing-card-${alphaDetId}`).waitFor();

    // Switch to 0-Model mode -> banner clears
    await desktop.getByTestId('briefing-deterministic-toggle').click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="briefing-deterministic-toggle"]')
          ?.getAttribute('aria-pressed') === 'true',
    );
    assert.equal(await desktop.getByTestId('briefing-digest-error-banner').count(), 0);
    await desktop.getByTestId('briefing-deterministic-toggle').click();

    // Bind coordinator session & test batch chat + memory + inline delete of second coordinator
    const firstCoordId = (
      await server.inject({ method: 'GET', url: '/api/plugins/briefing/coordinators', headers })
    ).json<{ coordinators: Array<{ id: string }> }>().coordinators[0]!.id;

    await server.inject({
      method: 'PATCH',
      url: `/api/plugins/briefing/coordinators/${firstCoordId}`,
      headers,
      payload: { coordinatorSessionId: coordId },
    });
    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="briefing"]').click();
    await desktop.getByTestId(`briefing-tab-coord-${secondCoordId}`).waitFor();

    // Delete second coordinator via non-native inline confirmation (zero window.confirm!)
    await desktop.getByTestId(`briefing-tab-coord-${secondCoordId}`).click();
    await desktop.getByTestId('briefing-delete-coord-btn').click();
    await desktop.getByTestId('briefing-delete-coord-confirm').click();
    await desktop.getByTestId(`briefing-tab-coord-${secondCoordId}`).waitFor({ state: 'hidden' });

    // Switch back to first coordinator, send batch chat, save memory, inline-reply alphaDetId!
    await desktop.getByTestId(`briefing-tab-coord-${firstCoordId}`).click();
    await desktop.getByTestId('briefing-coordinator-input').fill('1 按方案 A 发下去');
    await desktop.getByTestId('briefing-coordinator-send-btn').click();
    await desktop.getByTestId('briefing-chat-feedback').waitFor();
    assert.ok(delivered.some((d) => d.nativeId === 'sess-coord' && d.text.includes('方案 A')));

    await desktop.getByTestId('briefing-memory-btn').click();
    await desktop.getByTestId('briefing-memory-modal').waitFor();
    await desktop.getByTestId('briefing-memory-key-input').fill('docs-auto');
    await desktop.getByTestId('briefing-memory-title-input').fill('文档自动推进');
    await desktop.getByTestId('briefing-memory-content-input').fill('纯文档同步可直接自动推进。');
    await desktop.getByTestId('briefing-memory-save-btn').click();
    await desktop.getByTestId('briefing-memory-item-docs-auto').waitFor();
    await desktop
      .getByTestId('briefing-memory-modal')
      .getByRole('button', { name: '关闭' })
      .click();

    await desktop.getByTestId(`briefing-reply-toggle-${alphaDetId}`).click();
    await desktop.getByTestId(`briefing-reply-input-${alphaDetId}`).fill('批准执行');
    await desktop.getByTestId(`briefing-reply-send-${alphaDetId}`).click();
    await desktop.getByTestId(`briefing-card-${alphaDetId}`).waitFor({ state: 'hidden' });
    assert.ok(delivered.some((d) => d.nativeId === 'sess-alpha' && d.text === '批准执行'));

    // Toggle Dark Theme on desktop & verify zero horizontal overflow
    await desktop.getByRole('button', { name: /深色模式/ }).click();
    await assertNoHorizontalOverflow(desktop, 'desktop dark');
    await desktop.close();

    // --- 3. Mobile 390x844 (Light & Dark) ---
    const mobile = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    mobile.setDefaultTimeout(8000);
    bindErrors(mobile, 'mobile');

    await mobile.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const mobileTab = mobile.locator(
      '[data-testid="mobile-tabbar"] [data-workspace-view-tab="briefing"]',
    );
    await mobileTab.waitFor();
    await mobileTab.click();
    await mobile.getByTestId('briefing-view-root').waitFor();
    await mobile.getByTestId(`briefing-card-${betaDetId}`).waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile light');

    // Verify mobile touch targets >= 44px
    const replyBtnHeight = await mobile
      .getByTestId(`briefing-reply-toggle-${betaDetId}`)
      .evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(
      replyBtnHeight >= 43.5,
      `Expected mobile touch button >= 44px, got ${replyBtnHeight}`,
    );

    // Mobile Bottom Sheet reply -> auto-resolves card
    await mobile.getByTestId(`briefing-reply-toggle-${betaDetId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobile.getByTestId('briefing-mobile-reply-input').fill('已确认继续');
    await mobile.getByTestId('briefing-mobile-reply-send').click();
    await mobile.getByTestId(`briefing-card-${betaDetId}`).waitFor({ state: 'hidden' });
    assert.ok(delivered.some((d) => d.nativeId === 'sess-beta' && d.text === '已确认继续'));
    await mobile.getByTestId('briefing-empty-state').waitFor();

    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertNoHorizontalOverflow(mobile, 'mobile dark');
    await mobile.close();

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
  },
);
