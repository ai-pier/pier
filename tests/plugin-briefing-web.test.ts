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
import { PierClient } from '../packages/sdk/src/index.ts';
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
  'plugin-briefing Web E2E: cold-start backlog closure on Activate (0 pre-seeding), 1-click Coordinator quick-setup + starter prompts, multi-instance CRUD, desktop 1440px + mobile 390px light & dark, zero native select',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-web-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    let nowMs = Date.parse('2026-12-24T12:00:00.000Z');
    const delivered: Array<{ nativeId: string; text: string }> = [];
    const sessions: NativeSession[] = [
      {
        nativeId: 'sess-alpha',
        title: 'API Gateway Lead',
        cwd: dir,
        updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
        activity: { state: 'waiting-approval' },
      },
      {
        nativeId: 'sess-beta',
        title: 'Docs Pipeline',
        cwd: dir,
        updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
        activity: { state: 'waiting-input' },
      },
      {
        nativeId: 'sess-coord',
        title: 'Existing Workspace Lead',
        cwd: dir,
        updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
        activity: { state: 'idle' },
      },
    ];

    const adapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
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
      async create(cwd, text) {
        const nativeId = `created-coord-${sessions.length + 1}`;
        sessions.push({
          nativeId,
          title: '总览总控会话',
          cwd,
          updatedAt: new Date(nowMs).toISOString(),
          activity: { state: 'idle' },
        });
        delivered.push({ nativeId, text });
        return { nativeId };
      },
    };

    const journal = new SendJournal(dir);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa' }], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [
        createBriefingPlugin({
          digestTimeoutMs: 1000,
          onboardingBacklogMs: 30 * 60_000,
          now: () => nowMs,
        }),
      ],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: `Bearer ${journal.token}` };

    const listRes = await server.inject({ method: 'GET', url: '/api/sessions', headers });
    const sessionList = listRes.json<{ sessions: Array<{ id: string; title: string }> }>().sessions;
    const alphaId = sessionList.find((s) => s.title === 'API Gateway Lead')!.id;
    const betaId = sessionList.find((s) => s.title === 'Docs Pipeline')!.id;

    // IMPORTANT: Do NOT pre-seed briefing_items or call POST /digest here!
    // We verify true cold-start closure when clicking "一键开启".
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const errors: string[] = [];
    const bindErrors = (page: Page, label: string) => {
      page.on('response', (res) => {
        if (
          res.status() >= 400 &&
          !res.url().endsWith('/api/devices') &&
          !res.url().endsWith('/api/plugin-management') &&
          !res.url().endsWith('/api/runtime-management')
        ) {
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

    // --- 1. Fresh user (<30m backlog): Overview hidden in desktop rail & mobile tabbar, NO sidebar hint ---
    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    desktop.setDefaultTimeout(8000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await desktop.getByText('API Gateway Lead').waitFor();
    assert.equal(
      await desktop.locator('[data-workspace-view-tab="briefing"]').count(),
      0,
      'Fresh user must NOT see Overview tab in desktop left rail',
    );
    assert.equal(
      await desktop.getByTestId('briefing-sidebar-onboarding-hint').count(),
      0,
      'Backlog <30m must NOT render sidebar onboarding hint',
    );

    const mobileFresh = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    mobileFresh.setDefaultTimeout(8000);
    bindErrors(mobileFresh, 'mobile-fresh');
    await mobileFresh.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await mobileFresh.getByTestId('mobile-tabbar').waitFor();
    assert.equal(
      await mobileFresh
        .locator('[data-testid="mobile-tabbar"] [data-workspace-view-tab="briefing"]')
        .count(),
      0,
      'Fresh user must NOT see Overview tab in mobile bottom bar',
    );
    await mobileFresh.close();

    // --- 2. Advance clock by 40m (>=30m overdue backlog for 2 sessions) -> sidebar banner stays SILENT ---
    nowMs += 40 * 60_000;
    await desktop.reload();
    await desktop.getByText('API Gateway Lead').waitFor();
    assert.equal(
      await desktop.getByTestId('briefing-sidebar-onboarding-hint').count(),
      0,
      'Proactive sidebar onboarding hint must stay disabled even when >=2 sessions are overdue',
    );
    assert.equal(
      await desktop.locator('[data-workspace-view-tab="briefing"]').count(),
      0,
      'Overview tab must remain hidden until explicitly enabled by the user',
    );

    // --- 3. Plugin Manager -> manual opt-in via Settings -> TRUE COLD-START CLOSURE ---
    await desktop.getByRole('tab', { name: '插件管理' }).click();
    const briefingPluginRow = desktop.getByTestId('plugin-briefing');
    await briefingPluginRow.waitFor();
    await briefingPluginRow.getByRole('button', { name: '配置' }).click();
    await desktop.getByTestId('briefing-settings-panel').waitFor();
    assert.equal(await desktop.getByTestId('briefing-settings-reset-hint-btn').count(), 0);
    await desktop.getByTestId('briefing-settings-enable-btn').click();

    const briefingTab = desktop.locator('[data-workspace-view-tab="briefing"]');
    await briefingTab.waitFor();
    assert.match(await briefingTab.innerText(), /总览/);
    const railBadge = desktop.getByTestId('rail-view-badge-briefing');
    await railBadge.waitFor();
    assert.equal((await railBadge.innerText()).trim(), '2');

    await desktop.getByTestId('briefing-view-root').waitFor();
    await desktop.getByTestId('briefing-deterministic-header').waitFor();
    await desktop.getByTestId('briefing-quick-coordinator-card').waitFor();
    assert.equal(
      await desktop.getByTestId('briefing-instance-bar').count(),
      0,
      'Instance tab bar stays hidden until at least one coordinator exists',
    );

    // Both backlog items MUST appear immediately with zero pre-seeding!
    const detItems = (
      await server.inject({
        method: 'GET',
        url: '/api/plugins/briefing/items?source=deterministic&status=open',
        headers,
      })
    ).json<{ items: Array<{ id: string; sessionId: string }> }>().items;
    assert.equal(
      detItems.length,
      2,
      'Activating Overview must immediately reconcile both backlog sessions',
    );
    const alphaDetId = detItems.find((i) => i.sessionId === alphaId)!.id;
    const betaDetId = detItems.find((i) => i.sessionId === betaId)!.id;
    await desktop.getByTestId(`briefing-card-${alphaDetId}`).waitFor();
    await desktop.getByTestId(`briefing-card-${betaDetId}`).waitFor();

    // Ensure zero developer jargon leaks into user-facing Overview text
    const rootCopy = await desktop.getByTestId('briefing-view-root').innerText();
    assert.doesNotMatch(rootCopy, /0 模型确定性|确定性事件底座/);
    await assertNoHorizontalOverflow(desktop, 'desktop 0-coord light');

    // Verify zero AI coordinators were auto-created by activating Overview!
    const coordsAfterActivate = (
      await server.inject({ method: 'GET', url: '/api/plugins/briefing/coordinators', headers })
    ).json<{ coordinators: unknown[] }>().coordinators;
    assert.equal(coordsAfterActivate.length, 0);

    // --- 4. Plugin Settings zero-restart hide & re-enable ---
    await desktop.getByRole('tab', { name: '插件管理' }).click();
    await desktop.getByTestId('plugin-briefing').getByRole('button', { name: '配置' }).click();
    await desktop.getByTestId('briefing-settings-hide-btn').click();
    await briefingTab.waitFor({ state: 'hidden' });
    await desktop.getByTestId('briefing-settings-enable-btn').click();
    await briefingTab.waitFor();
    await desktop.getByTestId('briefing-view-root').waitFor();

    // --- 5. 1-Click "一键安排总控" -> creates & binds live coordinator session + starter prompt chips ---
    await desktop.getByTestId('briefing-quick-setup-btn').click();
    await desktop.getByTestId('briefing-coordinator-bar').waitFor();
    assert.match(
      await desktop.getByTestId('briefing-coordinator-bar').innerText(),
      /总览总控会话/,
      'Newly created coordinator session must immediately display its live title (not offline raw ID)',
    );
    await desktop.getByTestId('briefing-instance-bar').waitFor();
    await desktop.getByTestId('briefing-starter-chip-0').click();
    const filledInput = await desktop.getByTestId('briefing-coordinator-input').inputValue();
    assert.ok(
      filledInput.length > 0,
      'Clicking starter chip must populate coordinator command input',
    );
    await desktop.getByTestId('briefing-coordinator-send-btn').click();
    await desktop.getByTestId('briefing-chat-feedback').waitFor();
    assert.ok(
      delivered.some((d) => d.nativeId.startsWith('created-coord-') && d.text.includes('汇总')),
      'Command must be delivered to the newly created coordinator session',
    );

    const firstCoordId = (
      await server.inject({ method: 'GET', url: '/api/plugins/briefing/coordinators', headers })
    ).json<{ coordinators: Array<{ id: string }> }>().coordinators[0]!.id;

    // --- 6. Create 2nd coordinator via modal (verify ZERO native <select>) + fail-visible + more menu ---
    await desktop.getByTestId('briefing-new-coordinator-btn').click();
    await desktop.getByTestId('briefing-settings-modal').waitFor();
    assert.equal(
      await desktop.locator('select').count(),
      0,
      'Overview UI must never render native <select>',
    );
    await desktop.getByTestId('briefing-coord-name-input').fill('独立线总控');
    await desktop.getByTestId('briefing-save-settings-btn').click();
    await desktop.getByTestId('briefing-settings-modal').waitFor({ state: 'hidden' });

    const allCoords = (
      await server.inject({ method: 'GET', url: '/api/plugins/briefing/coordinators', headers })
    ).json<{ coordinators: Array<{ id: string; name: string }> }>().coordinators;
    const secondCoordId = allCoords.find((c) => c.name === '独立线总控')!.id;

    // Unbound 2nd coordinator shows inline setup strip AND fail-visible error on Digest
    await desktop.getByTestId('briefing-unbound-strip').waitFor();
    await desktop.getByTestId('briefing-digest-btn').click();
    const errBanner = desktop.getByTestId('briefing-digest-error-banner');
    await errBanner.waitFor();
    assert.match(await errBanner.innerText(), /尚未绑定会话/);
    await desktop.getByTestId(`briefing-card-${alphaDetId}`).waitFor();

    // Toggle Queue-Only (0-Model) inside clean ⋯ menu -> clears error banner
    await desktop.getByTestId('briefing-coord-more-btn').click();
    await desktop.getByTestId('briefing-deterministic-toggle').click();
    await desktop.waitForFunction(
      () => document.querySelector('[data-testid="briefing-digest-error-banner"]') === null,
    );

    // Delete 2nd coordinator via ⋯ menu non-native inline confirmation (zero window.confirm!)
    await desktop.getByTestId('briefing-coord-more-btn').click();
    await desktop.getByTestId('briefing-delete-coord-btn').click();
    await desktop.getByTestId('briefing-delete-coord-confirm').click();
    await desktop.getByTestId(`briefing-tab-coord-${secondCoordId}`).waitFor({ state: 'hidden' });

    // Switch back to 1st coordinator, save memory, inline-reply alphaDetId!
    await desktop.getByTestId(`briefing-tab-coord-${firstCoordId}`).click();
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
    // sess-alpha is in waiting-approval so the universal queue holds the reply until idle, then auto-drains it.
    const apiClient = new PierClient({ baseUrl: base, token: journal.token });
    sessions[0]!.activity = { state: 'idle' };
    await apiClient.refreshCatalog();
    const drainDeadline = Date.now() + 5_000;
    while (!delivered.some((d) => d.nativeId === 'sess-alpha' && d.text === '批准执行')) {
      if (Date.now() >= drainDeadline) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(delivered.some((d) => d.nativeId === 'sess-alpha' && d.text === '批准执行'));

    // Toggle Dark Theme on desktop & verify zero horizontal overflow
    await desktop.getByRole('button', { name: /深色模式/ }).click();
    await assertNoHorizontalOverflow(desktop, 'desktop dark');
    await desktop.close();

    // --- 7. Mobile 390x844 (Light & Dark) ---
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
    assert.match(await mobileTab.innerText(), /总览/);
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

    // Mobile Bottom Sheet reply -> auto-resolves card -> calm empty state
    await mobile.getByTestId(`briefing-reply-toggle-${betaDetId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobile.getByTestId('briefing-mobile-reply-input').fill('已确认继续');
    await mobile.getByTestId('briefing-mobile-reply-send').click();
    await mobile.getByTestId(`briefing-card-${betaDetId}`).waitFor({ state: 'hidden' });
    sessions[1]!.activity = { state: 'idle' };
    await apiClient.refreshCatalog();
    const betaDeadline = Date.now() + 5_000;
    while (!delivered.some((d) => d.nativeId === 'sess-beta' && d.text === '已确认继续')) {
      if (Date.now() >= betaDeadline) break;
      await new Promise((r) => setTimeout(r, 30));
    }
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
