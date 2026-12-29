import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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

async function assertSingleRowTopbar(page: Page, label: string): Promise<void> {
  const height = await page
    .locator('.pier-inbox-topbar-row')
    .evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(
    height <= 46,
    `[${label}] Top bar wrapped onto multiple rows: height=${height.toFixed(1)}px`,
  );
}

async function assertReadableContrast(page: Page, label: string): Promise<void> {
  const contrast = await page.evaluate(() => {
    const parseRgb = (raw: string): [number, number, number] => {
      const m = raw.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [128, 128, 128];
    };
    const luminance = ([r, g, b]: [number, number, number]) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const root = document.querySelector('[data-testid="briefing-view-root"]');
    const title = document.querySelector('.pier-inbox-title');
    if (!root || !title) return null;
    const bg = luminance(parseRgb(getComputedStyle(root).backgroundColor));
    const fg = luminance(parseRgb(getComputedStyle(title).color));
    const [hi, lo] = bg > fg ? [bg, fg] : [fg, bg];
    return (hi + 0.05) / (lo + 0.05);
  });
  assert.ok(
    contrast !== null && contrast >= 7,
    `[${label}] Expected crisp primary text contrast >= 7, got ${contrast}`,
  );
}

test(
  'plugin-briefing v2 Minimalist Web E2E: Linear Inbox 3 tabs, single-row topbar, unified Configure drawer, overflow menus, Agent command bar, light & dark at 1440px & 390px',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-web-v2-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const qaDir = process.env.BRIEFING_QA_SCREENSHOT_DIR?.trim();
    if (qaDir) await mkdir(qaDir, { recursive: true });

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
      {
        nativeId: 'coord-wukong',
        title: '悟空',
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
          title: '分拣助手',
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
    const wukongId = sessionList.find((s) => s.title === '悟空')!.id;

    // Activate Overview & seed 4 messages spanning action_needed, review, filtered, auto_handled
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
        title: '确认是否全量切换新限流阈值',
        summary: '灰度压测 p99 稳定在 18ms，核心指标无异常，是否全量切流？',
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
        summary: '128 条端到端集成测试全部通过，构建产物已准备就绪。',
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
        summary: '定时心跳正常，无需关注。',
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
        summary: '分拣助手按授权偏好已代回原会话。',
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
    await assertSingleRowTopbar(desktop, 'desktop light unbound');
    await assertNoHorizontalOverflow(desktop, 'desktop light unbound');
    await assertReadableContrast(desktop, 'desktop light');

    // Verify 3-tab layout & pending aggregates action_needed + review
    assert.equal(
      await desktop.locator('[data-testid="briefing-inbox-tabs"] [role="tab"]').count(),
      3,
    );
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor();
    await desktop.getByTestId(`briefing-card-${reviewItemId}`).waitFor();
    await desktop.getByTestId(`briefing-urgent-dot-${actionItemId}`).waitFor();
    assert.equal(
      await desktop.getByTestId(`briefing-urgent-dot-${reviewItemId}`).count(),
      0,
      'Review items must not display urgent coral dot',
    );
    // Default list state hides suggestion chips & top command bar
    assert.equal(await desktop.getByTestId(`briefing-options-${actionItemId}`).count(), 0);
    assert.equal(await desktop.getByTestId('briefing-home-command-bar').count(), 0);

    // Unbound Agent handoff works with pier-briefing skillHint + stateSummary
    await desktop.getByTestId('briefing-unbound-assist-btn').click();
    const assistToast = desktop.getByTestId('coordinator-assist-toast');
    await assistToast.waitFor({ state: 'visible' });
    const composer = desktop.getByTestId('reply-input');
    await composer.waitFor({ state: 'visible' });
    const draftAfterUnbound = await composer.innerText();
    assert.match(draftAfterUnbound, /pier-briefing/);
    assert.match(draftAfterUnbound, /未绑默认分拣会话/);
    await composer.fill('');
    await assistToast.locator('button').click();

    // Return and bind existing session ("悟空") via 1-line unbound bar
    await briefingTab.click();
    await desktop.getByTestId('briefing-bind-existing-toggle').click();
    await desktop.getByTestId(`briefing-unbound-bind-${wukongId}`).click();
    await desktop.getByTestId('briefing-unbound-banner').waitFor({ state: 'hidden' });
    assert.match(await desktop.getByTestId('briefing-status-trigger').innerText(), /悟空/);
    await desktop.mouse.move(10, 10);

    // Capture Screenshot 01: Desktop 1440px Light Main Inbox
    if (qaDir) {
      await desktop.screenshot({ path: join(qaDir, '01-desktop-light-inbox.png') });
    }

    // Expand collapsible top Agent command bar -> verify 3 link presets & target picker
    await desktop.getByTestId('briefing-assist-toggle-btn').click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor();
    assert.equal(
      await desktop.locator('[data-testid="briefing-home-command-bar-presets"] button').count(),
      3,
    );
    await desktop.getByTestId('briefing-home-command-bar-target-toggle').click();
    await desktop.getByTestId('briefing-home-command-bar-target-picker').waitFor();
    await desktop.getByTestId(`briefing-home-command-bar-target-${alphaId}`).click();
    await desktop.getByTestId('briefing-assist-toggle-btn').click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor({ state: 'hidden' });

    // Open unified Configure drawer -> Rules tab
    await desktop.getByTestId('briefing-config-btn').click();
    await desktop.getByTestId('briefing-config-drawer').waitFor();
    assert.equal(await desktop.locator('select').count(), 0, 'Zero native <select> in Inbox UI');
    assert.equal(
      await desktop.getByTestId('briefing-rule-manual-form').count(),
      0,
      'Manual rule form must stay collapsed by default',
    );
    await desktop.getByTestId('briefing-drawer-command-bar').waitFor();
    await desktop.getByTestId('briefing-drawer-command-bar-helper').waitFor();
    await desktop.getByTestId('briefing-rule-item-default-all-leads').waitFor();
    await desktop.getByTestId('briefing-rule-toggle-default-all-leads').waitFor();

    // Add one extra rule so the rules drawer looks realistic in screenshots
    await desktop.getByTestId('briefing-rules-manual-toggle').click();
    await desktop.getByTestId('briefing-rule-manual-form').waitFor();
    await desktop.getByTestId('briefing-rule-name-input').fill('路由项目目录到指定会话');
    await desktop.getByTestId('briefing-rule-agents-input').fill('codex');
    await desktop.getByTestId('briefing-rule-cwd-input').fill('/workspace/app');
    await desktop.getByTestId(`briefing-rule-target-${wukongId}`).click();
    await desktop.getByTestId('briefing-rule-save-btn').click();
    await desktop.getByText('路由项目目录到指定会话').waitFor();
    await desktop.getByTestId('briefing-rule-manual-form').waitFor({ state: 'hidden' });

    // Capture Screenshot 02: Desktop 1440px Light Configure Drawer - Rules
    if (qaDir) {
      await desktop.screenshot({ path: join(qaDir, '02-desktop-light-drawer-rules.png') });
    }

    // Rule overflow menu (`···`) exposes Agent edit / manual edit / delete
    await desktop.getByTestId('briefing-rule-more-default-all-leads').click();
    await desktop.getByTestId('briefing-rule-menu-default-all-leads').waitFor();
    await desktop.getByTestId('briefing-rule-ask-agent-default-all-leads').waitFor();
    await desktop.getByTestId('briefing-rule-edit-default-all-leads').waitFor();
    await desktop.getByTestId('briefing-rule-delete-default-all-leads').waitFor();
    await desktop.keyboard.press('Escape');

    // Switch to Preferences tab -> add preference without exposing technical key
    await desktop.getByTestId('briefing-config-tab-prefs').click();
    assert.equal(await desktop.getByTestId('briefing-memory-manual-form').count(), 0);
    await desktop.getByTestId('briefing-memory-manual-toggle').click();
    await desktop.getByTestId('briefing-memory-title-input').fill('夜间免打扰');
    await desktop
      .getByTestId('briefing-memory-content-input')
      .fill('晚上 22 点后非紧急进度自动过滤，仅线上发版与阻塞留给我拍板。');
    await desktop.getByTestId('briefing-memory-save-btn').click();
    await desktop.getByText('夜间免打扰').waitFor();
    const prefsText = await desktop.getByTestId('briefing-memory-list').innerText();
    assert.doesNotMatch(
      prefsText,
      /pref-[a-z0-9]{4,}/,
      'Preferences must never expose pref-xxx keys',
    );

    // Switch to Batching tab -> verify key-value rows & manual form stays open after save
    await desktop.getByTestId('briefing-config-tab-batching').click();
    await desktop.getByTestId('briefing-batching-summary').waitFor();
    assert.equal(await desktop.getByTestId('briefing-batching-manual-form').count(), 0);
    await desktop.getByTestId('briefing-batching-manual-toggle').click();
    await desktop.getByTestId('briefing-debounce-input').fill('15');
    await desktop.getByTestId('briefing-maxbatch-input').fill('8');
    await desktop.getByTestId('briefing-batch-save-btn').click();
    await desktop.getByTestId('briefing-batch-saved-hint').waitFor();

    // Verify Agent handoff from Prefs overflow menu
    await desktop.getByTestId('briefing-config-tab-prefs').click();
    const firstPrefMore = desktop.locator('[data-testid^="briefing-memory-more-"]').first();
    await firstPrefMore.click();
    await desktop.locator('[data-testid^="briefing-memory-ask-agent-"]').first().click();
    await desktop.getByTestId('briefing-config-drawer').waitFor({ state: 'hidden' });
    await assistToast.waitFor({ state: 'visible' });
    await composer.waitFor({ state: 'visible' });
    const draftAfterMem = await composer.innerText();
    assert.match(draftAfterMem, /pier-briefing/);
    assert.match(draftAfterMem, /夜间免打扰/);
    await composer.fill('');
    await assistToast.locator('button').click();

    // Return to Overview, test Dark Mode & capture Screenshot 03 before mutating items
    await briefingTab.click();
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor();
    await desktop.getByRole('button', { name: /深色模式/ }).click();
    await desktop.mouse.move(10, 10);
    await assertNoHorizontalOverflow(desktop, 'desktop dark home');
    await assertReadableContrast(desktop, 'desktop dark');
    if (qaDir) {
      await desktop.screenshot({ path: join(qaDir, '03-desktop-dark-inbox.png') });
    }

    // Switch back to light mode and test 3 tabs, inline reply, overflow menu, and Done tab
    await desktop.getByRole('button', { name: /浅色模式/ }).click();
    await desktop.getByTestId('briefing-tab-filtered').click();
    await desktop.getByTestId(`briefing-card-${filteredItemId}`).waitFor();
    await desktop.getByTestId(`briefing-card-${autoHandledItemId}`).waitFor();
    assert.match(
      await desktop.getByTestId(`briefing-card-sub-${filteredItemId}`).innerText(),
      /已过滤/,
    );
    assert.match(
      await desktop.getByTestId(`briefing-card-sub-${autoHandledItemId}`).innerText(),
      /已代办/,
    );

    // Rescue filtered item via `···` overflow menu
    await desktop.getByTestId(`briefing-more-${filteredItemId}`).click();
    await desktop.getByTestId(`briefing-rescue-${filteredItemId}`).click();
    await desktop.getByTestId(`briefing-card-${filteredItemId}`).waitFor({ state: 'hidden' });

    // Back to Pending: click Reply -> suggestion links appear -> send reply -> moves to Done
    await desktop.getByTestId('briefing-tab-pending').click();
    await desktop.getByTestId(`briefing-reply-toggle-${actionItemId}`).click();
    await desktop.getByTestId(`briefing-options-${actionItemId}`).waitFor();
    await desktop.getByTestId(`briefing-option-${actionItemId}-0`).click();
    await desktop.getByTestId(`briefing-reply-send-${actionItemId}`).click();
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor({ state: 'hidden' });
    assert.ok(delivered.some((d) => d.nativeId === 'lead-alpha' && d.text === '同意全量切换'));

    // Teach rule via `···` overflow menu
    await desktop.getByTestId(`briefing-more-${filteredItemId}`).click();
    await desktop.getByTestId(`briefing-teach-${filteredItemId}`).click();
    await desktop.getByTestId('briefing-teach-modal').waitFor();
    await desktop.getByTestId('briefing-teach-save-btn').click();
    await desktop.getByTestId('briefing-teach-modal').waitFor({ state: 'hidden' });

    // Done tab shows completed action item
    await desktop.getByTestId('briefing-tab-done').click();
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor();
    await desktop.getByTestId(`briefing-done-label-${actionItemId}`).waitFor();
    await desktop.close();

    // --- 2. Mobile 390px Light & Dark ---
    // Seed a fresh urgent item so mobile inbox screenshot has rich realistic rows
    const upMobileUrgent = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:alpha:mobile1',
        sessionId: alphaId,
        groupTitle: 'AI Pier 发布',
        bucket: 'action_needed',
        priority: 'urgent',
        title: '确认是否合并 Briefing v2 极简改版',
        summary: '单测与多端回归已通过，是否合入发布分支？',
        suggestedOptions: ['同意合入', '先看截图'],
      },
    });
    const mobileUrgentId = upMobileUrgent.json<{ item: { id: string } }>().item.id;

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
    await mobile.getByTestId(`briefing-card-${mobileUrgentId}`).waitFor();
    await assertSingleRowTopbar(mobile, 'mobile 390 light inbox');
    await assertNoHorizontalOverflow(mobile, 'mobile 390 light inbox');
    await assertReadableContrast(mobile, 'mobile 390 light');

    // Capture Screenshot 04: Mobile 390px Light Main Inbox
    if (qaDir) {
      await mobile.screenshot({ path: join(qaDir, '04-mobile-390-light-inbox.png') });
    }

    // Mobile unified Configure drawer -> Rules tab (full-width, 0 overflow)
    await mobile.getByTestId('briefing-config-btn').click();
    await mobile.getByTestId('briefing-config-drawer').waitFor();
    await mobile.getByTestId('briefing-drawer-command-bar').waitFor();
    assert.equal(await mobile.getByTestId('briefing-rule-manual-form').count(), 0);
    await assertNoHorizontalOverflow(mobile, 'mobile 390 light drawer rules');

    // Capture Screenshot 05: Mobile 390px Light Configure Drawer - Rules
    if (qaDir) {
      await mobile.screenshot({ path: join(qaDir, '05-mobile-390-light-drawer-rules.png') });
    }

    // Switch to Dark Mode on Mobile -> Preferences tab -> Capture Screenshot 06
    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await mobile.getByTestId('briefing-config-tab-prefs').click();
    await mobile.getByTestId('briefing-memory-list').waitFor();
    assert.equal(await mobile.getByTestId('briefing-memory-manual-form').count(), 0);
    await assertNoHorizontalOverflow(mobile, 'mobile 390 dark drawer prefs');
    await assertReadableContrast(mobile, 'mobile 390 dark');

    if (qaDir) {
      await mobile.screenshot({ path: join(qaDir, '06-mobile-390-dark-drawer-prefs.png') });
    }
    await mobile.getByTestId('briefing-config-drawer-close').click();

    // Mobile Bottom Sheet reply -> clears urgent item cleanly
    await mobile.getByTestId(`briefing-reply-toggle-${mobileUrgentId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobile.getByTestId('briefing-mobile-reply-input').fill('收到，同意合入');
    await mobile.getByTestId('briefing-mobile-reply-send').click();
    await mobile.getByTestId(`briefing-card-${mobileUrgentId}`).waitFor({ state: 'hidden' });
    await mobile.close();

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
  },
);
