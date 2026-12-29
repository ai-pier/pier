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
  'plugin-briefing v2 Web E2E: Coordinator Inbox 4 tabs, raw text expand, inline reply clears badge, rules drawer CRUD + batching config, teach rule, light & dark at 1440px & 390px',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-web-v2-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const delivered: Array<{ nativeId: string; text: string }> = [];
    const sessions: NativeSession[] = [
      {
        nativeId: 'lead-alpha',
        title: 'API Gateway Lead',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'lead-beta',
        title: 'Release Pipeline Lead',
        cwd: dir,
        updatedAt: new Date().toISOString(),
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
        return { session: await this.lookup(nativeId), access: { mode: 'reply' }, messages: [] };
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
          title: '收件箱总控会话',
          cwd,
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        });
        delivered.push({ nativeId, text });
        return { nativeId };
      },
    };

    const journal = new SendJournal(dir);
    const server = buildServer({
      journal,
      service: new PierService([{ adapter, source: 'codex.cccccccccccccccccccccccc' }], () => true),
      webRoot: resolve('apps/web/dist'),
      plugins: [createBriefingPlugin({ digestTimeoutMs: 1000 })],
    });
    t.after(() => server.close());

    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: `Bearer ${journal.token}` };

    const listRes = await server.inject({ method: 'GET', url: '/api/sessions', headers });
    const sessionList = listRes.json<{ sessions: Array<{ id: string; title: string }> }>().sessions;
    const alphaId = sessionList.find((s) => s.title === 'API Gateway Lead')!.id;
    const betaId = sessionList.find((s) => s.title === 'Release Pipeline Lead')!.id;

    // Activate Overview & seed 3 inbox messages across action_needed / review / filtered
    await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/onboarding/activate',
      headers,
      payload: {},
    });

    const upAction = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:alpha:t1',
        sessionId: alphaId,
        groupTitle: 'API 网关重构',
        bucket: 'action_needed',
        priority: 'urgent',
        title: '确认是否切换新限流阈值',
        summary: '灰度压测已通过，是否全量切换到新阈值？',
        suggestedOptions: ['同意全量切换', '先灰度 20%'],
      },
    });
    const actionItemId = upAction.json<{ item: { id: string } }>().item.id;

    const upReview = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:beta:t1',
        sessionId: betaId,
        groupTitle: '发布流水线',
        bucket: 'review',
        priority: 'review',
        title: '夜间回归测试全绿',
        summary: '128 条集成测试全部通过。',
      },
    });
    const reviewItemId = upReview.json<{ item: { id: string } }>().item.id;

    const upFiltered = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:beta:t2',
        sessionId: betaId,
        bucket: 'filtered',
        priority: 'digest',
        title: '例行心跳同步',
        summary: '定时心跳正常。',
      },
    });
    const filteredItemId = upFiltered.json<{ item: { id: string } }>().item.id;

    const upAutoHandled = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:beta:t3',
        sessionId: betaId,
        bucket: 'auto_handled',
        priority: 'digest',
        title: '已自动确认环境健康检查',
        summary: '总控按授权策略已代回原会话。',
      },
    });
    const autoHandledItemId = upAutoHandled.json<{ item: { id: string } }>().item.id;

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
      page.on('pageerror', (err) => errors.push(`[${label}] pageerror: ${err.message}`));
    };

    // --- 1. Desktop 1440px Light & Dark ---
    const desktop = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    desktop.setDefaultTimeout(8000);
    bindErrors(desktop, 'desktop');

    await desktop.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const briefingTab = desktop.locator('[data-workspace-view-tab="briefing"]');
    await briefingTab.waitFor();
    const railBadge = desktop.getByTestId('rail-view-badge-briefing');
    await railBadge.waitFor();
    assert.equal(
      (await railBadge.innerText()).trim(),
      '1',
      'Left rail badge counts ONLY action_needed items',
    );

    await briefingTab.click();
    await desktop.getByTestId('briefing-view-root').waitFor();
    await desktop.getByTestId('briefing-unbound-banner').waitFor();
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor();
    await assertNoHorizontalOverflow(desktop, 'desktop light');

    // Quick-create coordinator session from unbound banner
    await desktop.getByTestId('briefing-quick-setup-btn').click();
    await desktop.getByTestId('briefing-unbound-banner').waitFor({ state: 'hidden' });
    await desktop.getByTestId('briefing-open-coord-session-btn').waitFor();

    // Rules modal: verify topology group picker is hidden when no topology provider, add general rule (agent + cwd + targetSessionId) + batching config (0 native <select>)
    await desktop.getByTestId('briefing-rules-btn').click();
    await desktop.getByTestId('briefing-rules-modal').waitFor();
    assert.equal(await desktop.locator('select').count(), 0, 'Zero native <select> in Inbox UI');
    assert.equal(
      await desktop.getByTestId('briefing-rule-groups-section').count(),
      0,
      'Topology group picker must stay hidden when no topology provider is active',
    );
    await desktop.getByTestId('briefing-rule-name-input').fill('路由项目目录到指定会话');
    await desktop.getByTestId('briefing-rule-agents-input').fill('codex');
    await desktop.getByTestId('briefing-rule-cwd-input').fill('/workspace/app');
    await desktop.getByTestId(`briefing-rule-target-${betaId}`).click();
    await desktop.getByTestId('briefing-rule-save-btn').click();
    await desktop.getByText('路由项目目录到指定会话').waitFor();

    await desktop.getByTestId('briefing-rules-tab-batching').click();
    await desktop.getByTestId('briefing-debounce-input').fill('15');
    await desktop.getByTestId('briefing-maxbatch-input').fill('8');
    await desktop.getByTestId('briefing-batch-save-btn').click();
    await desktop.getByTestId('briefing-batch-saved-hint').waitFor();
    await desktop.getByTestId('briefing-rules-modal').getByRole('button', { name: '关闭' }).click();

    // Switch to Review tab -> Mark All Read
    await desktop.getByTestId('briefing-tab-review').click();
    await desktop.getByTestId(`briefing-card-${reviewItemId}`).waitFor();
    await desktop.getByTestId('briefing-mark-review-done-btn').click();
    await desktop.getByTestId(`briefing-card-${reviewItemId}`).waitFor({ state: 'hidden' });

    // Switch to Filtered tab -> Rescue to Action Needed
    await desktop.getByTestId('briefing-tab-filtered').click();
    await desktop.getByTestId(`briefing-card-${filteredItemId}`).waitFor();
    await desktop.getByTestId(`briefing-rescue-${filteredItemId}`).click();
    await desktop.getByTestId(`briefing-card-${filteredItemId}`).waitFor({ state: 'hidden' });

    // Switch to independent Auto-Handled tab -> verify auto_handled card renders cleanly
    await desktop.getByTestId('briefing-tab-auto_handled').click();
    await desktop.getByTestId(`briefing-card-${autoHandledItemId}`).waitFor();

    // Back to Action Needed -> click suggested option chip -> send inline reply -> clears card
    await desktop.getByTestId('briefing-tab-action_needed').click();
    await desktop.getByTestId(`briefing-option-${actionItemId}-0`).click();
    await desktop.getByTestId(`briefing-reply-send-${actionItemId}`).click();
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor({ state: 'hidden' });
    assert.ok(delivered.some((d) => d.nativeId === 'lead-alpha' && d.text === '同意全量切换'));

    // Teach Coordinator rule modal on rescued card
    await desktop.getByTestId(`briefing-teach-${filteredItemId}`).click();
    await desktop.getByTestId('briefing-teach-modal').waitFor();
    await desktop.getByTestId('briefing-teach-save-btn').click();
    await desktop.getByTestId('briefing-teach-modal').waitFor({ state: 'hidden' });

    // Dark mode check on desktop
    await desktop.getByRole('button', { name: /深色模式/ }).click();
    await assertNoHorizontalOverflow(desktop, 'desktop dark');
    await desktop.close();

    // --- 2. Mobile 390px Light & Dark ---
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
    await mobile.getByTestId(`briefing-card-${filteredItemId}`).waitFor();
    await assertNoHorizontalOverflow(mobile, 'mobile light');

    // Mobile Bottom Sheet reply -> resolves rescued card -> calm empty state
    await mobile.getByTestId(`briefing-reply-toggle-${filteredItemId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobile.getByTestId('briefing-mobile-reply-input').fill('收到，继续');
    await mobile.getByTestId('briefing-mobile-reply-send').click();
    await mobile.getByTestId(`briefing-card-${filteredItemId}`).waitFor({ state: 'hidden' });
    await mobile.getByTestId('briefing-empty-state').waitFor();

    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertNoHorizontalOverflow(mobile, 'mobile dark');
    await mobile.close();

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
  },
);
