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
  'plugin-briefing Web E2E: desktop 1440px + mobile 390px, light & dark, fail-visible banner, 0-model toggle, inline reply auto-resolve, coordinator chat, zero native select',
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
        activity: { state: 'idle' },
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

    // Seed 2 actionable items (1 urgent + 1 review) and 1 progress digest item (must NOT count in badge!)
    const urgentRes = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'e2e:urgent:alpha',
        sessionId: alphaId,
        groupId: 'grp-api',
        groupTitle: 'API Platform',
        priority: 'urgent',
        reason: 'needs-human',
        title: '确认网关灰度方案',
        summary: '集成回归已全部通过，请选择灰度发布策略',
        suggestedOptions: ['方案 A：灰度 10%', '方案 B：全量发布'],
        recommendedAction: '建议先走方案 A 观察 30 分钟',
      },
    });
    assert.equal(urgentRes.statusCode, 200);
    const urgentItemId = urgentRes.json<{ item: { id: string } }>().item.id;

    const reviewRes = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'e2e:review:beta',
        sessionId: betaId,
        priority: 'review',
        reason: 'coordinator_digest',
        title: '文档站构建待验收',
        summary: '已完成新文档构建与断链检查，请确认是否合并。',
      },
    });
    assert.equal(reviewRes.statusCode, 200);
    const reviewItemId = reviewRes.json<{ item: { id: string } }>().item.id;

    const digestRes = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'e2e:digest:beta',
        sessionId: betaId,
        priority: 'digest',
        reason: 'coordinator_digest',
        title: '夜间静态检查无告警',
        summary: '纯进度同步，无需人工操作。',
      },
    });
    assert.equal(digestRes.statusCode, 200);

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

    // --- 1. Desktop 1440x900 (Light & Dark) ---
    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    desktop.setDefaultTimeout(8000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const briefingTab = desktop.locator('[data-workspace-view-tab="briefing"]');
    await briefingTab.waitFor();

    // Verify red badge count = 2 (urgent + review; progress digest excluded!)
    const railBadge = desktop.getByTestId('rail-view-badge-briefing');
    await railBadge.waitFor();
    assert.equal((await railBadge.innerText()).trim(), '2');

    await briefingTab.click();
    await desktop.getByTestId('briefing-view-root').waitFor();
    await desktop.getByTestId(`briefing-card-${urgentItemId}`).waitFor();
    await desktop.getByTestId('briefing-digest-fold').waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop light');

    // Trigger Digest Now while unbound -> fail-visible error banner appears, deterministic/actionable cards remain visible!
    await desktop.getByTestId('briefing-digest-btn').click();
    const errBanner = desktop.getByTestId('briefing-digest-error-banner');
    await errBanner.waitFor();
    assert.match(await errBanner.innerText(), /尚未绑定全局总控会话/);
    await desktop.getByTestId(`briefing-card-${urgentItemId}`).waitFor();

    // Switch to 0-Model mode -> toggle updates and banner clears cleanly
    await desktop.getByTestId('briefing-deterministic-toggle').click();
    await desktop.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="briefing-deterministic-toggle"]')
          ?.getAttribute('aria-pressed') === 'true',
    );
    assert.equal(await desktop.getByTestId('briefing-digest-error-banner').count(), 0);
    // Turn 0-Model back off
    await desktop.getByTestId('briefing-deterministic-toggle').click();

    // Open Settings modal: verify ZERO native <select>, bind coordinator session via API/UI, save
    await desktop.getByTestId('briefing-settings-btn').click();
    await desktop.getByTestId('briefing-settings-modal').waitFor();
    const nativeSelectCount = await desktop.locator('select').count();
    assert.equal(nativeSelectCount, 0, 'Briefing UI must never render native <select>');
    await desktop.getByTestId('briefing-morning-checkbox').check();
    await desktop.getByTestId('briefing-save-settings-btn').click();
    await desktop.getByTestId('briefing-settings-modal').waitFor({ state: 'hidden' });

    // Bind coordinator session & test Global Coordinator batch chat input
    await server.inject({
      method: 'PATCH',
      url: '/api/plugins/briefing/config',
      headers,
      payload: { coordinatorSessionId: coordId },
    });
    await desktop.reload();
    await desktop.locator('[data-workspace-view-tab="briefing"]').click();
    await desktop.getByTestId('briefing-coordinator-input').fill('1 按方案 A 发下去，2 先挂起');
    await desktop.getByTestId('briefing-coordinator-send-btn').click();
    await desktop.getByTestId('briefing-chat-feedback').waitFor();
    assert.ok(delivered.some((d) => d.nativeId === 'sess-coord' && d.text.includes('方案 A')));

    // Click suggested option on urgent card -> dispatches to sess-alpha & auto-resolves card & badge drops to 1
    await desktop.getByTestId(`briefing-option-${urgentItemId}-0`).click();
    await desktop.getByTestId(`briefing-card-${urgentItemId}`).waitFor({ state: 'hidden' });
    assert.ok(delivered.some((d) => d.nativeId === 'sess-alpha' && d.text === '方案 A：灰度 10%'));
    await desktop.waitForFunction(
      () =>
        document.querySelector('[data-testid="rail-view-badge-briefing"]')?.textContent?.trim() ===
        '1',
    );

    // Switch to Group view and verify no errors
    await desktop.getByTestId('briefing-view-group').click();
    await desktop.getByTestId(`briefing-card-${reviewItemId}`).waitFor();

    // Open Memory Modal and save a policy memory
    await desktop.getByTestId('briefing-memory-btn').click();
    await desktop.getByTestId('briefing-memory-modal').waitFor();
    await desktop.getByTestId('briefing-memory-key-input').fill('docs-auto');
    await desktop.getByTestId('briefing-memory-title-input').fill('文档自动推进');
    await desktop
      .getByTestId('briefing-memory-content-input')
      .fill('纯文档同步可直接自动推进并记审计。');
    await desktop.getByTestId('briefing-memory-save-btn').click();
    await desktop.getByTestId('briefing-memory-item-docs-auto').waitFor();
    await desktop
      .getByTestId('briefing-memory-modal')
      .getByRole('button', { name: '关闭' })
      .click();

    // Toggle Dark Theme on desktop & verify zero horizontal overflow
    await desktop.getByRole('button', { name: /深色模式/ }).click();
    await assertNoHorizontalOverflow(desktop, 'desktop dark');
    await desktop.close();

    // --- 2. Mobile 390x844 (Light & Dark) ---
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
    const mobileBadge = mobile.getByTestId('mobile-view-badge-briefing');
    await mobileBadge.waitFor();
    assert.equal((await mobileBadge.innerText()).trim(), '1');

    await mobileTab.click();
    await mobile.getByTestId('briefing-view-root').waitFor();
    await mobile.getByTestId(`briefing-card-${reviewItemId}`).waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile light');

    // Verify mobile primary action buttons meet >= 44px touch target
    const replyBtnHeight = await mobile
      .getByTestId(`briefing-reply-toggle-${reviewItemId}`)
      .evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(
      replyBtnHeight >= 43.5,
      `Expected mobile touch button >= 44px, got ${replyBtnHeight}`,
    );

    // Mobile reply opens Bottom Sheet -> send reply -> auto-resolves card!
    await mobile.getByTestId(`briefing-reply-toggle-${reviewItemId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobile.getByTestId('briefing-mobile-reply-input').fill('已验收通过，可以合并');
    await mobile.getByTestId('briefing-mobile-reply-send').click();
    await mobile.getByTestId(`briefing-card-${reviewItemId}`).waitFor({ state: 'hidden' });
    assert.ok(
      delivered.some((d) => d.nativeId === 'sess-beta' && d.text === '已验收通过，可以合并'),
    );
    await mobile.getByTestId('briefing-empty-state').waitFor();

    // Switch mobile to dark mode via attribute check and re-assert zero overflow
    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertNoHorizontalOverflow(mobile, 'mobile dark');
    await mobile.close();

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
  },
);
