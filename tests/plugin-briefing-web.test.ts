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
  const results = await page.evaluate(() => {
    const parseColor = (raw: string): [number, number, number, number] => {
      const rgb = raw.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (rgb) {
        return [
          Number(rgb[1]),
          Number(rgb[2]),
          Number(rgb[3]),
          rgb[4] === undefined ? 1 : Number(rgb[4]),
        ];
      }
      const srgb = raw.match(
        /color\(srgb\s+([-+\deE.]+)\s+([-+\deE.]+)\s+([-+\deE.]+)(?:\s*\/\s*([-+\deE.]+))?\)/,
      );
      if (srgb) {
        return [
          Math.round(Number(srgb[1]) * 255),
          Math.round(Number(srgb[2]) * 255),
          Math.round(Number(srgb[3]) * 255),
          srgb[4] === undefined ? 1 : Number(srgb[4]),
        ];
      }
      return [128, 128, 128, 1];
    };
    const compositeOver = (
      fg: [number, number, number, number],
      bg: [number, number, number],
    ): [number, number, number] => {
      const a = fg[3];
      return [
        Math.round(fg[0] * a + bg[0] * (1 - a)),
        Math.round(fg[1] * a + bg[1] * (1 - a)),
        Math.round(fg[2] * a + bg[2] * (1 - a)),
      ];
    };
    const resolveBg = (el: Element | null): [number, number, number] => {
      const chain: Array<[number, number, number, number]> = [];
      let cur: Element | null = el;
      while (cur) {
        const bg = parseColor(getComputedStyle(cur).backgroundColor);
        if (bg[3] > 0) chain.push(bg);
        if (bg[3] >= 1) break;
        cur = cur.parentElement;
      }
      let rgb: [number, number, number] = [255, 255, 255];
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        rgb = compositeOver(chain[i]!, rgb);
      }
      return rgb;
    };
    const luminance = ([r, g, b]: [number, number, number]) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (fg: [number, number, number], bg: [number, number, number]) => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
      return (hi + 0.05) / (lo + 0.05);
    };
    const effectiveOpacityOf = (el: Element | null): number => {
      let op = 1;
      let cur: Element | null = el;
      while (cur) {
        const val = Number.parseFloat(getComputedStyle(cur).opacity);
        if (Number.isFinite(val)) op *= val;
        cur = cur.parentElement;
      }
      return op;
    };
    const measureEl = (el: Element | null, pseudo?: string) => {
      if (!el) return null;
      const bg = resolveBg(el);
      const style = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
      const rawFg = parseColor(style.color);
      const op = effectiveOpacityOf(el);
      const fg = compositeOver([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * op], bg);
      return Number(ratio(fg, bg).toFixed(2));
    };

    const title = document.querySelector('.pier-inbox-title');
    const rowTime = document.querySelector('.pier-inbox-row-time');
    const inactiveTabCount = document.querySelector(
      '.pier-inbox-tab:not(.is-active) .pier-tab-count',
    );
    const cmdInput = document.querySelector('.pier-cmdbar-input');
    const cmdHelper = document.querySelector('.pier-cmdbar-helper');
    const cmdLink = document.querySelector('.pier-cmdbar-link');
    const doneRow = document.querySelector('.pier-inbox-row.is-done');
    const doneRowTitle = doneRow?.querySelector('.pier-inbox-row-title') ?? null;
    const doneRowSummary = doneRow?.querySelector('.pier-inbox-row-summary') ?? null;
    const doneRowTime = doneRow?.querySelector('.pier-inbox-row-time') ?? null;
    const doneRowLabel = doneRow?.querySelector('.pier-inbox-done-label') ?? null;

    return {
      primary: measureEl(title),
      rowTime: measureEl(rowTime),
      inactiveTabCount: measureEl(inactiveTabCount),
      cmdPlaceholder: measureEl(cmdInput, '::placeholder'),
      cmdHelper: measureEl(cmdHelper),
      cmdLink: measureEl(cmdLink),
      doneRowOpacity: doneRow ? effectiveOpacityOf(doneRow) : null,
      doneRowTitle: measureEl(doneRowTitle),
      doneRowSummary: measureEl(doneRowSummary),
      doneRowTime: measureEl(doneRowTime),
      doneRowLabel: measureEl(doneRowLabel),
    };
  });

  assert.ok(
    results.primary !== null && results.primary >= 7,
    `[${label}] Expected primary text contrast >= 7, got ${results.primary}`,
  );
  if (results.rowTime !== null) {
    assert.ok(
      results.rowTime >= 4.5,
      `[${label}] Expected row timestamp contrast >= 4.5 (WCAG AA), got ${results.rowTime}`,
    );
  }
  if (results.inactiveTabCount !== null) {
    assert.ok(
      results.inactiveTabCount >= 4.5,
      `[${label}] Expected inactive tab count contrast >= 4.5 (WCAG AA), got ${results.inactiveTabCount}`,
    );
  }
  if (results.cmdPlaceholder !== null) {
    assert.ok(
      results.cmdPlaceholder >= 4.5,
      `[${label}] Expected command bar placeholder contrast >= 4.5 (WCAG AA), got ${results.cmdPlaceholder}`,
    );
  }
  if (results.cmdHelper !== null) {
    assert.ok(
      results.cmdHelper >= 4.5,
      `[${label}] Expected command bar helper contrast >= 4.5 (WCAG AA), got ${results.cmdHelper}`,
    );
  }
  if (results.cmdLink !== null) {
    assert.ok(
      results.cmdLink >= 4.5,
      `[${label}] Expected command bar link contrast >= 4.5 (WCAG AA), got ${results.cmdLink}`,
    );
  }
  if (results.doneRowOpacity !== null) {
    assert.equal(
      results.doneRowOpacity,
      1,
      `[${label}] Done row must not dim text via ancestor opacity (got ${results.doneRowOpacity})`,
    );
  }
  for (const [field, val] of [
    ['doneRowTitle', results.doneRowTitle],
    ['doneRowSummary', results.doneRowSummary],
    ['doneRowTime', results.doneRowTime],
    ['doneRowLabel', results.doneRowLabel],
  ] as const) {
    if (val !== null) {
      assert.ok(
        val >= 4.5,
        `[${label}] Expected ${field} composited contrast >= 4.5 (WCAG AA), got ${val}`,
      );
    }
  }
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
    const baseTime = Date.now();
    const sessions: NativeSession[] = [
      {
        nativeId: 'coord-wukong',
        title: '悟空',
        cwd: dir,
        updatedAt: new Date(baseTime).toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'lead-alpha',
        title: 'API Gateway Lead',
        cwd: dir,
        updatedAt: new Date(baseTime - 1000).toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'lead-beta',
        title: 'Release Pipeline Lead',
        cwd: dir,
        updatedAt: new Date(baseTime - 2000).toISOString(),
        activity: { state: 'idle' },
      },
      // Add 12 extra local sessions (total 15) to verify P1-3 full picker & reorder preservation
      ...Array.from({ length: 12 }, (_, idx) => ({
        nativeId: `extra-worker-${idx + 1}`,
        title: idx === 11 ? 'Session Fifteen Target' : `Extra Local Session ${idx + 1}`,
        cwd: dir,
        updatedAt: new Date(baseTime - (idx + 3) * 1000).toISOString(),
        activity: { state: 'idle' as const },
      })),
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
    const extraOneId = sessionList.find((s) => s.title === 'Extra Local Session 1')!.id;
    const fifteenthId = sessionList.find((s) => s.title === 'Session Fifteen Target')!.id;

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

    // Unbound Agent handoff works with pier-briefing skillHint + stateSummary (defaults to standalone new session)
    await desktop.getByTestId('briefing-unbound-assist-btn').click();
    const assistToast = desktop.getByTestId('coordinator-assist-toast');
    const composer = desktop.getByTestId('reply-input');
    await assistToast.waitFor({ state: 'visible' });
    await desktop.getByTestId('home-composer').waitFor({ state: 'visible' });
    const unboundPrompt = desktop.getByTestId('home-prompt');
    await unboundPrompt.waitFor({ state: 'visible' });
    const draftAfterUnbound = await unboundPrompt.evaluate((el) =>
      el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
        ? el.value
        : (el.textContent ?? ''),
    );
    assert.match(draftAfterUnbound, /pier-briefing/);
    assert.match(draftAfterUnbound, /未绑默认分拣会话/);
    await unboundPrompt.fill('');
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

    // Expand collapsible top Agent command bar -> verify default "New session" mode, secret blocking,
    // preset handoff, explicit 15th session routing, and fallback to "New session" when removed
    await desktop.getByTestId('briefing-assist-toggle-btn').click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor();
    await desktop.mouse.move(10, 10);
    await assertReadableContrast(desktop, 'desktop light top command bar');
    assert.equal(
      await desktop.locator('[data-testid="briefing-home-command-bar-presets"] button').count(),
      3,
    );

    const homeTargetToggle = desktop.getByTestId('briefing-home-command-bar-target-toggle');
    assert.match(
      await homeTargetToggle.innerText(),
      /代配：新建独立会话/,
      'Command bar must default to "New session" instead of random auto coordinator',
    );
    await homeTargetToggle.click();
    await desktop.getByTestId('briefing-home-command-bar-target-picker').waitFor();
    assert.equal(
      await desktop.getByTestId('briefing-home-command-bar-target-auto').count(),
      0,
      'Legacy "Auto" target option must be removed',
    );
    assert.equal(
      await desktop
        .getByTestId('briefing-home-command-bar-target-new')
        .getAttribute('aria-checked'),
      'true',
    );
    await desktop.keyboard.press('Escape');

    // Secret blocking must block BOTH SDK tokens (sk-proj-...) AND generic token=/--token credentials before openNewSession
    const homeCmdInput = desktop.getByTestId('briefing-home-command-bar-input');
    const homeCmdSubmit = desktop.getByTestId('briefing-home-command-bar-submit');
    for (const leakyInput of [
      '把 API Key sk-proj-1234567890abcdef1234567890abcdef 写进收件箱配置',
      '请使用 token=abc12345secret，帮我配置',
      '执行 --token my_secret_token_99）完成同步',
    ]) {
      await homeCmdInput.fill(leakyInput);
      await homeCmdSubmit.click();
      await desktop
        .locator('[data-testid="briefing-home-command-bar"] .pier-briefing-form-error')
        .waitFor({ state: 'visible' });
      assert.equal(
        await desktop.getByTestId('home-composer').isVisible(),
        false,
        `Secret-blocked submission must not call openNewSession (${leakyInput})`,
      );
      assert.equal(
        await assistToast.count(),
        0,
        'Secret-blocked submission must not call configureWithCoordinator',
      );
      assert.equal(delivered.length, 0);
    }

    // Default direct submit (with natural language "token 预算" & "max tokens: 4096" — zero false positive!)
    // opens a new MCP-enabled session (0 calls to configureWithCoordinator)
    const homePrompt = desktop.getByTestId('home-prompt');
    const readHomePromptText = async () =>
      homePrompt.evaluate((el) =>
        el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
          ? el.value
          : (el.textContent ?? ''),
      );
    await homeCmdInput.fill(
      '只收 AI Pier 仓库的紧急阻塞消息，注意控制 token 预算（max tokens: 4096）',
    );
    await homeCmdSubmit.click();
    await desktop.getByTestId('home-composer').waitFor({ state: 'visible' });
    await desktop.getByTestId('home-env-mcp-badge').waitFor({ state: 'visible' });
    await homePrompt.waitFor({ state: 'visible' });
    const newSessionSubmitDraft = await readHomePromptText();
    assert.match(newSessionSubmitDraft, /只收 AI Pier 仓库的紧急阻塞消息/);
    assert.match(newSessionSubmitDraft, /pier-briefing/);
    assert.equal(
      await assistToast.count(),
      0,
      'Default "New session" submit must not trigger configureWithCoordinator toast',
    );
    assert.equal(delivered.length, 0);

    // Preset click in default mode also opens a new MCP-enabled session (0 calls to configureWithCoordinator)
    await briefingTab.click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor({ state: 'hidden' });
    await desktop.getByTestId('briefing-assist-toggle-btn').click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor();
    await desktop
      .getByTestId('briefing-home-command-bar-presets')
      .locator('[data-preset-id="by-project-cwd"]')
      .click();
    await desktop.getByTestId('home-composer').waitFor({ state: 'visible' });
    await desktop.getByTestId('home-env-mcp-badge').waitFor({ state: 'visible' });
    await homePrompt.waitFor({ state: 'visible' });
    assert.match(await readHomePromptText(), /pier-briefing/);
    assert.equal(
      await assistToast.count(),
      0,
      'Default "New session" preset must not trigger configureWithCoordinator toast',
    );
    assert.equal(delivered.length, 0);

    // Explicit 15th session selection routes via configureWithCoordinator({ targetSessionId })
    await briefingTab.click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor({ state: 'hidden' });
    await desktop.getByTestId('briefing-assist-toggle-btn').click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor();
    await homeTargetToggle.click();
    await desktop.getByTestId('briefing-home-command-bar-target-picker').waitFor();
    await desktop.getByTestId('briefing-home-command-bar-target-search').fill('Session Fifteen');
    await desktop.getByTestId(`briefing-home-command-bar-target-${fifteenthId}`).click();
    assert.match(
      await homeTargetToggle.innerText(),
      /Session Fifteen Target/,
      'P1-3: 15th session must be selectable in target picker',
    );
    // Reorder sessions so 15th stays at the bottom and trigger a real catalog refresh; selected target must NOT reset!
    sessions.reverse();
    await server.inject({ method: 'POST', url: '/api/sessions/refresh', headers });
    assert.match(
      await homeTargetToggle.innerText(),
      /Session Fifteen Target/,
      'P1-3: Selected target session must persist across catalog reorder',
    );
    await desktop
      .getByTestId('briefing-home-command-bar-presets')
      .locator('[data-preset-id="by-project-cwd"]')
      .click();
    await assistToast.waitFor({ state: 'visible' });
    assert.match(
      await assistToast.innerText(),
      /Session Fifteen Target/,
      'P1-3: Assist handoff must route to the preserved 15th targetSessionId',
    );
    await composer.fill('');
    await assistToast.locator('button').click();

    // If an explicitly chosen session disappears from catalog, fall back to "New session" (never a random coordinator)
    await briefingTab.click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor({ state: 'hidden' });
    await desktop.getByTestId('briefing-assist-toggle-btn').click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor();
    await homeTargetToggle.click();
    await desktop.getByTestId('briefing-home-command-bar-target-search').fill('Session Fifteen');
    await desktop.getByTestId(`briefing-home-command-bar-target-${fifteenthId}`).click();
    assert.match(await homeTargetToggle.innerText(), /Session Fifteen Target/);
    const removedIdx = sessions.findIndex((s) => s.nativeId === 'extra-worker-12');
    assert.ok(removedIdx >= 0);
    sessions.splice(removedIdx, 1);
    await server.inject({ method: 'POST', url: '/api/sessions/refresh', headers });
    await desktop.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="briefing-home-command-bar-target-toggle"]');
      return Boolean(btn && btn.textContent?.includes('代配：新建独立会话'));
    });
    await desktop
      .getByTestId('briefing-home-command-bar-presets')
      .locator('[data-preset-id="by-project-cwd"]')
      .click();
    await desktop.getByTestId('home-composer').waitFor({ state: 'visible' });
    await desktop.getByTestId('home-env-mcp-badge').waitFor({ state: 'visible' });
    assert.equal(
      await assistToast.count(),
      0,
      'After chosen session disappears, fallback must open a new session instead of routing to an unknown coordinator',
    );
    await briefingTab.click();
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

    // Switch to Preferences tab -> add preferences without exposing technical key or overwriting colliding slugs (P1-1)
    await desktop.getByTestId('briefing-config-tab-prefs').click();
    assert.equal(await desktop.getByTestId('briefing-memory-manual-form').count(), 0);
    await desktop.getByTestId('briefing-memory-manual-toggle').click();
    await desktop.getByTestId('briefing-memory-title-input').fill('API 发布审批');
    await desktop
      .getByTestId('briefing-memory-content-input')
      .fill('所有 API 发布必须留给我拍板。');
    await desktop.getByTestId('briefing-memory-save-btn').click();
    await desktop.getByText('API 发布审批').waitFor();

    await desktop.getByTestId('briefing-memory-manual-toggle').click();
    await desktop.getByTestId('briefing-memory-title-input').fill('API 心跳过滤');
    await desktop.getByTestId('briefing-memory-content-input').fill('API 例行心跳自动过滤。');
    await desktop.getByTestId('briefing-memory-save-btn').click();
    await desktop.getByText('API 心跳过滤').waitFor();
    await desktop.getByText('API 发布审批').waitFor();
    assert.equal(
      await desktop.locator('[data-testid="briefing-memory-list"] > div').count(),
      2,
      'P1-1: Adding two preferences with colliding ASCII prefix ("API ...") must preserve both',
    );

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
    const quietPrefRow = desktop
      .locator('[data-testid^="briefing-memory-item-"]', { hasText: '夜间免打扰' })
      .first();
    await quietPrefRow.locator('[data-testid^="briefing-memory-more-"]').click();
    await desktop.locator('[data-testid^="briefing-memory-ask-agent-"]').first().click();
    await desktop.getByTestId('briefing-config-drawer').waitFor({ state: 'hidden' });
    await assistToast.waitFor({ state: 'visible' });
    await desktop.getByTestId('home-composer').waitFor({ state: 'visible' });
    await homePrompt.waitFor({ state: 'visible' });
    const draftAfterMem = await readHomePromptText();
    assert.match(draftAfterMem, /pier-briefing/);
    assert.match(draftAfterMem, /夜间免打扰/);
    await homePrompt.fill('');
    await assistToast.locator('button').click();

    // Return to Overview, test Dark Mode contrast (including expanded command bar) & capture Screenshot 03
    await briefingTab.click();
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor();
    await desktop.getByRole('button', { name: /深色模式/ }).click();
    await desktop.mouse.move(10, 10);
    await assertNoHorizontalOverflow(desktop, 'desktop dark home');
    await assertReadableContrast(desktop, 'desktop dark home');
    if (qaDir) {
      await desktop.screenshot({ path: join(qaDir, '03-desktop-dark-inbox.png') });
    }
    await desktop.getByTestId('briefing-assist-toggle-btn').click();
    await desktop.getByTestId('briefing-home-command-bar').waitFor();
    await assertReadableContrast(desktop, 'desktop dark top command bar');
    await desktop.getByTestId('briefing-assist-toggle-btn').click();

    // P1-2: Seed 100 resolved filtered historical items and verify Filtered tab still returns active items!
    for (let i = 0; i < 100; i += 1) {
      const histRes = await server.inject({
        method: 'POST',
        url: '/api/plugins/briefing/items/upsert',
        headers,
        payload: {
          dedupeKey: `inbox:hist-filtered:${i}`,
          sessionId: betaId,
          bucket: 'filtered',
          priority: 'digest',
          title: `历史过滤消息 #${i}`,
          summary: '已关闭历史记录',
        },
      });
      const histId = histRes.json<{ item: { id: string } }>().item.id;
      await server.inject({
        method: 'POST',
        url: `/api/plugins/briefing/items/${encodeURIComponent(histId)}/resolve`,
        headers,
        payload: {},
      });
    }

    // Switch back to light mode and test 3 tabs, inline reply, overflow menu, and Done tab
    await desktop.getByRole('button', { name: /浅色模式/ }).click();
    await desktop.getByTestId('briefing-tab-filtered').click();
    await desktop.getByTestId(`briefing-card-${filteredItemId}`).waitFor();
    await desktop.getByTestId(`briefing-card-${autoHandledItemId}`).waitFor();
    assert.equal(
      await desktop.locator('article[data-testid^="briefing-card-"]').count(),
      2,
      'P1-2: Filtered tab must show exactly the 2 active items (1 open filtered + 1 auto_handled) despite 100 closed filtered items',
    );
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

    // Verify bidirectional write-back: replying in inbox persisted a read cursor for lead-alpha
    const alphaCursorRes = await server.inject({
      method: 'GET',
      url: `/api/sessions/read-cursors?sessionIds=${encodeURIComponent(alphaId)}`,
      headers,
    });
    assert.equal(alphaCursorRes.statusCode, 200);
    assert.ok(
      alphaCursorRes.json<{ cursors: Record<string, string> }>().cursors[alphaId],
      'Inline reply from inbox must mark the source session as read',
    );

    // Track 95D Part 2 Web E2E: session.read_cursors.updated live-syncs pending list & clears rail badge
    const upReadSync = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:extra1:read-sync',
        sessionId: extraOneId,
        groupTitle: '实时已读同步',
        bucket: 'action_needed',
        priority: 'urgent',
        title: '验证读完主控后待处理与红点实时消失',
        summary: '通过 session.read_cursors.updated 自动刷新收件箱。',
      },
    });
    const readSyncItemId = upReadSync.json<{ item: { id: string } }>().item.id;
    await desktop.getByTestId(`briefing-card-${readSyncItemId}`).waitFor({ state: 'visible' });
    await desktop.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="rail-view-badge-briefing"]');
      return badge?.textContent?.trim() === '2';
    });

    await new Promise((r) => setTimeout(r, 20));
    const markReadRes = await server.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers,
      payload: {
        sessionIds: [extraOneId],
      },
    });
    assert.equal(markReadRes.statusCode, 200);
    // Without manual reload or tab switch, SSE session.read_cursors.updated removes the item & decrements the badge (2 -> 1)
    await desktop.getByTestId(`briefing-card-${readSyncItemId}`).waitFor({ state: 'hidden' });
    await desktop.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="rail-view-badge-briefing"]');
      return badge?.textContent?.trim() === '1';
    });

    // Teach rule via `···` overflow menu
    await desktop.getByTestId(`briefing-more-${filteredItemId}`).click();
    await desktop.getByTestId(`briefing-teach-${filteredItemId}`).click();
    await desktop.getByTestId('briefing-teach-modal').waitFor();
    await desktop.getByTestId('briefing-teach-save-btn').click();
    await desktop.getByTestId('briefing-teach-modal').waitFor({ state: 'hidden' });

    // Done tab shows completed action item — assert WCAG AA composited contrast in both light & dark
    await desktop.getByTestId('briefing-tab-done').click();
    await desktop.getByTestId(`briefing-card-${actionItemId}`).waitFor();
    await desktop.getByTestId(`briefing-done-label-${actionItemId}`).waitFor();
    await assertReadableContrast(desktop, 'desktop 1440 light done tab');
    await desktop.getByRole('button', { name: /深色模式/ }).click();
    await assertReadableContrast(desktop, 'desktop 1440 dark done tab');
    await desktop.getByRole('button', { name: /浅色模式/ }).click();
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

    // QA100D-D001: Mobile Bottom Sheet retains unsent draft per itemId across close/cancel & reopen (dark & light)
    await mobile.getByTestId(`briefing-reply-toggle-${mobileUrgentId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobile.getByTestId('briefing-mobile-reply-input').fill('未发送草稿-暗色保留验证');
    await mobile.getByTestId('briefing-mobile-reply-close').click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor({ state: 'hidden' });

    // Reopen in dark mode -> draft must be retained
    await mobile.getByTestId(`briefing-reply-toggle-${mobileUrgentId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    assert.equal(
      await mobile.getByTestId('briefing-mobile-reply-input').inputValue(),
      '未发送草稿-暗色保留验证',
      'mobile 390 dark: closing & reopening reply sheet must retain unsent draft',
    );
    await assertNoHorizontalOverflow(mobile, 'mobile 390 dark reply sheet with draft');

    // Switch to light mode, dismiss by clicking backdrop, reopen -> draft must still be retained
    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await assertNoHorizontalOverflow(mobile, 'mobile 390 light reply sheet with draft');
    await mobile.getByTestId('briefing-mobile-reply-sheet').click({ position: { x: 10, y: 10 } });
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor({ state: 'hidden' });
    await mobile.getByTestId(`briefing-reply-toggle-${mobileUrgentId}`).click();
    await mobile.getByTestId('briefing-mobile-reply-sheet').waitFor();
    assert.equal(
      await mobile.getByTestId('briefing-mobile-reply-input').inputValue(),
      '未发送草稿-暗色保留验证',
      'mobile 390 light: backdrop dismiss & reopen must retain unsent draft',
    );

    // Switch back to dark mode -> submit final reply -> clears urgent item cleanly -> verify mobile Done tab contrast (light & dark)
    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await mobile.getByTestId('briefing-mobile-reply-input').fill('收到，同意合入');
    await mobile.getByTestId('briefing-mobile-reply-send').click();
    await mobile.getByTestId(`briefing-card-${mobileUrgentId}`).waitFor({ state: 'hidden' });
    await mobile.getByTestId('briefing-tab-done').click();
    await mobile.getByTestId(`briefing-card-${mobileUrgentId}`).waitFor();
    await assertReadableContrast(mobile, 'mobile 390 dark done tab');
    await mobile.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await assertReadableContrast(mobile, 'mobile 390 light done tab');
    await mobile.close();

    // --- 3. Mobile 390x844 Light & Dark P1-2 Isolation Regression ---
    // (a) Appending unsent text while reply POST is in flight must preserve new draft after 200 OK
    // (b) While item A is sending, switching to item B keeps B enabled; A failing with 'A-only-error'
    //     must NOT leak into B and must display on A when reopened.
    const upMobA = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:alpha:mobile-iso-a',
        sessionId: alphaId,
        groupTitle: 'AI Pier 发布',
        bucket: 'action_needed',
        priority: 'urgent',
        title: '移动端并发草稿项 A',
        summary: '验证发送中追加草稿保留与失败隔离',
      },
    });
    const mobAId = upMobA.json<{ item: { id: string } }>().item.id;

    const upMobB = await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/items/upsert',
      headers,
      payload: {
        dedupeKey: 'inbox:extra1:mobile-iso-b',
        sessionId: extraOneId,
        groupTitle: 'AI Pier 发布',
        bucket: 'action_needed',
        priority: 'urgent',
        title: '移动端并发隔离项 B',
        summary: '验证 A 发送中/失败时 B 独立可用',
      },
    });
    const mobBId = upMobB.json<{ item: { id: string } }>().item.id;

    const mobileIso = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    mobileIso.setDefaultTimeout(8000);
    mobileIso.on('pageerror', (err) => errors.push(`[mobileIso] pageerror: ${err.message}`));

    let replyARouteMode: 'hold-ok' | 'hold-fail' | 'pass' = 'hold-ok';
    let replyAEnteredResolve!: () => void;
    let replyAEntered = new Promise<void>((r) => {
      replyAEnteredResolve = r;
    });
    let releaseReplyA!: () => void;
    let replyAGate = new Promise<void>((r) => {
      releaseReplyA = r;
    });

    await mobileIso.route(`**/api/plugins/briefing/items/${mobAId}/reply`, async (route) => {
      if (replyARouteMode === 'pass') {
        await route.continue();
        return;
      }
      const mode = replyARouteMode;
      replyAEnteredResolve();
      await replyAGate;
      if (mode === 'hold-ok') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            item: { id: mobAId, status: 'open' },
            receipt: { operationId: 'mock-ok-a', state: 'completed' },
            requestId: 'mock-req-a',
          }),
        });
      } else {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'internal_error', message: 'A-only-error' },
          }),
        });
      }
    });

    await mobileIso.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const mobIsoTab = mobileIso.locator(
      '[data-testid="mobile-tabbar"] [data-workspace-view-tab="briefing"]',
    );
    await mobIsoTab.waitFor();
    await mobIsoTab.click();
    await mobileIso.getByTestId('briefing-view-root').waitFor();
    await mobileIso.getByTestId(`briefing-card-${mobAId}`).waitFor();
    await mobileIso.getByTestId(`briefing-card-${mobBId}`).waitFor();

    // (a) Dark mode 390x844: submit A, type 'unsent-change' while in flight -> 200 OK must NOT wipe new draft
    await mobileIso.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await mobileIso.getByTestId(`briefing-reply-toggle-${mobAId}`).click();
    await mobileIso.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobileIso.getByTestId('briefing-mobile-reply-input').fill('initial-reply');
    await mobileIso.getByTestId('briefing-mobile-reply-send').click();
    await replyAEntered;
    await mobileIso.getByTestId('briefing-mobile-reply-input').fill('initial-reply unsent-change');
    releaseReplyA();
    // Wait for sending button to finish settling (text returns from '发送中…' to '发送并完成')
    await mobileIso.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="briefing-mobile-reply-send"]');
      return btn instanceof HTMLButtonElement && !btn.disabled;
    });
    assert.equal(
      await mobileIso.getByTestId('briefing-mobile-reply-sheet').isVisible(),
      true,
      'mobile 390 dark: sheet must stay open when user appended unsent draft during send',
    );
    assert.equal(
      await mobileIso.getByTestId('briefing-mobile-reply-input').inputValue(),
      'initial-reply unsent-change',
      'mobile 390 dark: unsent text typed mid-send must NOT be wiped on send completion',
    );
    await assertNoHorizontalOverflow(mobileIso, 'mobile 390 dark mid-send draft preserved');

    // (b) Light & Dark 390x844: while A is sending, switch to B -> B stays enabled; A fails with 'A-only-error' -> B shows 0 error, A shows 'A-only-error'
    replyARouteMode = 'hold-fail';
    replyAEntered = new Promise<void>((r) => {
      replyAEnteredResolve = r;
    });
    replyAGate = new Promise<void>((r) => {
      releaseReplyA = r;
    });

    await mobileIso.getByTestId('briefing-mobile-reply-send').click();
    await replyAEntered;
    // Dismiss A's sheet while A is still in flight, switch to light mode, open B
    await mobileIso.getByTestId('briefing-mobile-reply-close').click();
    await mobileIso.getByTestId('briefing-mobile-reply-sheet').waitFor({ state: 'hidden' });
    await mobileIso.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
    await mobileIso.getByTestId(`briefing-reply-toggle-${mobBId}`).click();
    await mobileIso.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobileIso.getByTestId('briefing-mobile-reply-input').fill('reply-for-B');
    assert.equal(
      await mobileIso.getByTestId('briefing-mobile-reply-send').isDisabled(),
      false,
      'mobile 390 light: B send button must remain enabled while A is sending',
    );
    await assertNoHorizontalOverflow(mobileIso, 'mobile 390 light B enabled while A sending');

    // Release A to fail with 'A-only-error' while user is viewing B
    releaseReplyA();
    // Wait until A's reply button on list is no longer busy (request settled)
    await mobileIso.waitForFunction((aId) => {
      const btn = document.querySelector(`[data-testid="briefing-reply-toggle-${aId}"]`);
      return btn instanceof HTMLButtonElement && !btn.disabled;
    }, mobAId);
    assert.equal(
      await mobileIso.getByTestId('briefing-mobile-reply-error').count(),
      0,
      'mobile 390 light: A failure error must NOT leak onto B sheet',
    );
    assert.equal(
      await mobileIso.getByTestId('briefing-mobile-reply-input').inputValue(),
      'reply-for-B',
      'mobile 390 light: B draft must remain intact when A fails',
    );

    // Switch to dark mode, close B, reopen A -> A must show 'A-only-error' & keep A's draft
    await mobileIso.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await mobileIso.getByTestId('briefing-mobile-reply-close').click();
    await mobileIso.getByTestId('briefing-mobile-reply-sheet').waitFor({ state: 'hidden' });
    await mobileIso.getByTestId(`briefing-reply-toggle-${mobAId}`).click();
    await mobileIso.getByTestId('briefing-mobile-reply-sheet').waitFor();
    await mobileIso.getByTestId('briefing-mobile-reply-error').waitFor();
    assert.ok(
      (await mobileIso.getByTestId('briefing-mobile-reply-error').textContent())?.includes(
        'A-only-error',
      ),
      'mobile 390 dark: A sheet must preserve its own A-only-error message',
    );
    assert.equal(
      await mobileIso.getByTestId('briefing-mobile-reply-input').inputValue(),
      'initial-reply unsent-change',
      'mobile 390 dark: A draft must still be retained after A failure',
    );
    await mobileIso.close();

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
  },
);

test(
  'plugin-briefing R1 Web host contract: P1-8 no silent fallback without openNewSession, P1-10 stale badge response guard, P2-1 explicit deviceId="" + standalone, P2-2 stable event subscription',
  { timeout: 60_000 },
  async (t) => {
    const { readFile } = await import('node:fs/promises');
    const bundleSource = await readFile(resolve('plugins/briefing/dist/web/entry.js'), 'utf8');
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    await page.setContent(
      '<!doctype html><html><body><div id="mount-a"></div><div id="mount-b"></div></body></html>',
    );
    await page.addScriptTag({
      type: 'module',
      content: `
        const blob = new Blob([${JSON.stringify(bundleSource)}], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        window.__briefingMod = await import(url);
        URL.revokeObjectURL(url);
      `,
    });
    await page.waitForFunction(() =>
      Boolean((window as unknown as { __briefingMod?: unknown }).__briefingMod),
    );

    // Scenario 1 (P1-8): Host without openNewSession must disable default submit/presets and NEVER auto-route to configureWithCoordinator
    const p18Result = await page.evaluate(async () => {
      const mod = (window as unknown as { __briefingMod: { register(h: unknown): () => void } })
        .__briefingMod;
      const assistCalls: unknown[] = [];
      let registeredView: {
        mount(el: HTMLElement, ctx: unknown): { dispose(): void };
      } | null = null;
      const state = {
        sessions: [
          {
            id: 'local-1',
            nativeId: 'local-1',
            agent: 'codex',
            title: 'Explicit Local Session',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
            archived: false,
          },
        ],
        runtimes: [],
        devices: [],
        principalRole: 'admin',
        catalogRevision: 1,
      };
      const emptyStatus = {
        ownerId: 'admin',
        overviewEnabled: true,
        counts: {
          actionNeeded: 0,
          review: 0,
          filtered: 0,
          autoHandled: 0,
          done: 0,
          snoozed: 0,
          pendingTriage: 0,
          urgent: 0,
          failed: 0,
          digest: 0,
          actionable: 0,
        },
        deterministicCounts: {
          actionNeeded: 0,
          review: 0,
          filtered: 0,
          autoHandled: 0,
          done: 0,
          snoozed: 0,
          pendingTriage: 0,
          urgent: 0,
          failed: 0,
          digest: 0,
          actionable: 0,
        },
        config: {
          ownerId: 'admin',
          enabled: true,
          deterministicOnly: false,
          defaultPrompt: '',
          debounceSeconds: 10,
          maxWaitSeconds: 30,
          maxBatchSize: 10,
          allowAutoReply: false,
          morningEnabled: false,
          morningTime: '09:30',
          eveningEnabled: false,
          eveningTime: '21:30',
          timezone: 'UTC',
          notifyDigestEnabled: false,
          updatedAt: new Date().toISOString(),
        },
        digest: {
          ownerId: 'admin',
          status: 'idle',
          consecutiveFailures: 0,
          pendingBufferCount: 0,
          updatedAt: new Date().toISOString(),
        },
        queue: {
          state: 'idle',
          queuedCount: 0,
          processingCount: 0,
          failedCount: 0,
          debounceSeconds: 10,
          maxWaitSeconds: 30,
          maxBatchSize: 10,
        },
        coordinators: [],
        onboardingHint: {
          shouldShow: false,
          dismissed: false,
          waitingCount: 0,
          waitingSessionCount: 0,
          oldestWaitingMs: 0,
          thresholdMs: 1000,
        },
        availableGroups: [],
        hasTopologyProvider: false,
        defaultPromptTemplate: '',
      };
      const client = {
        async request(path: string) {
          if (path.includes('/status')) return emptyStatus;
          if (path.includes('/items')) return { items: [] };
          if (path.includes('/rules')) return { rules: [] };
          return { memories: [], audits: [] };
        },
      };
      const host = {
        request: client.request,
        getState: () => state,
        subscribe: () => () => {},
        selectSession() {},
        refreshCatalog() {},
        invalidate() {},
        invalidateSidePaneTabs() {},
        registerSlot: () => () => {},
        registerSidePaneTab: () => () => {},
        openSidePaneTab() {},
        registerWorkspaceView(v: typeof registeredView) {
          registeredView = v;
          return () => {};
        },
        openWorkspaceView() {},
        registerCommand: () => () => {},
        appendComposerContext: async () => {},
        configureWithCoordinator: async (req: unknown) => {
          assistCalls.push(req);
          return { outcome: 'routed' };
        },
      };
      const disposePlugin = mod.register(host);
      const container = document.getElementById('mount-a')!;
      const mounted = registeredView!.mount(container, {
        client,
        locale: 'zh',
        theme: 'light',
        selectSession() {},
        openSidePaneTab() {},
      });
      await new Promise((r) => setTimeout(r, 50));
      (
        container.querySelector('[data-testid="briefing-assist-toggle-btn"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 50));
      const input = container.querySelector(
        '[data-testid="briefing-home-command-bar-input"]',
      ) as HTMLInputElement;
      const submitBtn = container.querySelector(
        '[data-testid="briefing-home-command-bar-submit"]',
      ) as HTMLButtonElement;
      const hint = container.querySelector(
        '[data-testid="briefing-home-command-bar-target-required"]',
      );
      const toggleTextBefore =
        container.querySelector('[data-testid="briefing-home-command-bar-target-toggle"]')
          ?.textContent ?? '';
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '配置只收高优消息');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      const disabledBeforePick = submitBtn.disabled;
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 30));
      const callsBeforePick = assistCalls.length;

      // Manually select Explicit Local Session -> submit becomes enabled & routes with targetSessionId
      (
        container.querySelector(
          '[data-testid="briefing-home-command-bar-target-toggle"]',
        ) as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 30));
      (
        container.querySelector(
          '[data-testid="briefing-home-command-bar-target-local-1"]',
        ) as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 30));
      const disabledAfterPick = submitBtn.disabled;
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 30));

      mounted.dispose();
      disposePlugin();
      return {
        hasHint: Boolean(hint),
        toggleTextBefore,
        disabledBeforePick,
        callsBeforePick,
        disabledAfterPick,
        assistCalls,
      };
    });

    assert.equal(p18Result.hasHint, true, 'P1-8: Must show manual session selection guidance');
    assert.match(p18Result.toggleTextBefore, /请选择会话/);
    assert.equal(
      p18Result.disabledBeforePick,
      true,
      'P1-8: Default submit must be disabled without openNewSession',
    );
    assert.equal(
      p18Result.callsBeforePick,
      0,
      'P1-8: Must never auto-route to configureWithCoordinator',
    );
    assert.equal(p18Result.disabledAfterPick, false);
    assert.equal(p18Result.assistCalls.length, 1);
    assert.equal(
      (p18Result.assistCalls[0] as { targetSessionId?: string }).targetSessionId,
      'local-1',
    );

    // Scenario 2 (P1-10 + P2-1 + P2-2): Stale badge response guard, explicit deviceId:"" + standalone:true, stable onEvent subscription across re-renders
    const p2Result = await page.evaluate(async () => {
      const mod = (window as unknown as { __briefingMod: { register(h: unknown): () => void } })
        .__briefingMod;
      const openCalls: unknown[] = [];
      const hostListeners = new Set<() => void>();
      const eventListeners = new Set<(ev: unknown) => void>();
      let viewEventSubscribeCount = 0;
      let statusFetchCount = 0;
      let resolveSlowStatus!: (v: unknown) => void;
      let slowIssued = false;
      let registeredView: {
        getBadgeCount(): number;
        mount(el: HTMLElement, ctx: unknown): { dispose(): void };
      } | null = null;
      let rev = 1;
      const makeStatus = (actionNeeded: number) => ({
        ownerId: 'admin',
        overviewEnabled: true,
        counts: {
          actionNeeded,
          review: 0,
          filtered: 0,
          autoHandled: 0,
          done: 0,
          snoozed: 0,
          pendingTriage: 0,
          urgent: actionNeeded,
          failed: 0,
          digest: 0,
          actionable: actionNeeded,
        },
        deterministicCounts: {
          actionNeeded: 0,
          review: 0,
          filtered: 0,
          autoHandled: 0,
          done: 0,
          snoozed: 0,
          pendingTriage: 0,
          urgent: 0,
          failed: 0,
          digest: 0,
          actionable: 0,
        },
        config: {
          ownerId: 'admin',
          enabled: true,
          deterministicOnly: false,
          defaultPrompt: '',
          debounceSeconds: 10,
          maxWaitSeconds: 30,
          maxBatchSize: 10,
          allowAutoReply: false,
          morningEnabled: false,
          morningTime: '09:30',
          eveningEnabled: false,
          eveningTime: '21:30',
          timezone: 'UTC',
          notifyDigestEnabled: false,
          updatedAt: new Date().toISOString(),
        },
        digest: {
          ownerId: 'admin',
          status: 'idle',
          consecutiveFailures: 0,
          pendingBufferCount: 0,
          updatedAt: new Date().toISOString(),
        },
        queue: {
          state: 'idle',
          queuedCount: 0,
          processingCount: 0,
          failedCount: 0,
          debounceSeconds: 10,
          maxWaitSeconds: 30,
          maxBatchSize: 10,
        },
        coordinators: [],
        onboardingHint: {
          shouldShow: false,
          dismissed: false,
          waitingCount: 0,
          waitingSessionCount: 0,
          oldestWaitingMs: 0,
          thresholdMs: 1000,
        },
        availableGroups: [],
        hasTopologyProvider: false,
        defaultPromptTemplate: '',
      });

      const host = {
        async request(path: string) {
          if (path.includes('/status')) {
            statusFetchCount += 1;
            if (statusFetchCount === 2 && !slowIssued) {
              slowIssued = true;
              return new Promise((r) => {
                resolveSlowStatus = r;
              });
            }
            if (statusFetchCount === 3) return makeStatus(2);
            return makeStatus(1);
          }
          return { items: [], rules: [], memories: [], audits: [] };
        },
        getState: () => ({
          sessions: [],
          runtimes: [],
          devices: [],
          principalRole: 'admin',
          catalogRevision: rev,
        }),
        subscribe(fn: () => void) {
          hostListeners.add(fn);
          return () => hostListeners.delete(fn);
        },
        onEvent(fn: (ev: unknown) => void) {
          eventListeners.add(fn);
          if (registeredView) viewEventSubscribeCount += 1;
          return () => eventListeners.delete(fn);
        },
        openNewSession(opts: unknown) {
          openCalls.push(opts);
        },
        selectSession() {},
        refreshCatalog() {},
        invalidate() {},
        invalidateSidePaneTabs() {},
        registerSlot: () => () => {},
        registerSidePaneTab: () => () => {},
        openSidePaneTab() {},
        registerWorkspaceView(v: typeof registeredView) {
          registeredView = v;
          return () => {};
        },
        openWorkspaceView() {},
        registerCommand: () => () => {},
        appendComposerContext: async () => {},
      };

      const disposePlugin = mod.register(host);
      await new Promise((r) => setTimeout(r, 30));
      // Trigger slow poll #2 (after 1000ms catalogRevision debounce, will later resolve with stale badge=9)
      rev = 2;
      for (const fn of hostListeners) fn();
      await new Promise((r) => setTimeout(r, 1060));
      // Trigger newer fast fresh poll #3 via read_cursors event (bypasses single-flight & resolves with badge=2)
      for (const fn of eventListeners) fn({ type: 'session.read_cursors.updated' });
      await new Promise((r) => setTimeout(r, 180));
      const badgeBeforeSlowResolves = registeredView!.getBadgeCount();
      // Now resolve older slow poll #2 with stale badge=9 -> MUST be ignored by statusSeq guard!
      resolveSlowStatus(makeStatus(9));
      await new Promise((r) => setTimeout(r, 30));
      const badgeAfterSlowResolves = registeredView!.getBadgeCount();

      // Mount view & verify P2-1 (deviceId: '' + standalone: true) and P2-2 (stable onEvent across re-renders)
      let viewRefreshCount = 0;
      const viewClient = {
        async request(path: string) {
          if (path.includes('/status')) {
            viewRefreshCount += 1;
            return makeStatus(2);
          }
          return { items: [], rules: [], memories: [], audits: [] };
        },
      };
      const container = document.getElementById('mount-b')!;
      const mounted = registeredView!.mount(container, {
        client: viewClient,
        locale: 'zh',
        theme: 'light',
        selectSession() {},
        openSidePaneTab() {},
      });
      await new Promise((r) => setTimeout(r, 50));
      const viewRefreshAfterMount = viewRefreshCount;

      // Emit read_cursors update, then trigger 3 host re-renders WITHIN the 120ms debounce window!
      for (const fn of eventListeners) {
        fn({
          type: 'session.read_cursors.updated',
          sessionId: 's1',
          cursor: 0,
          agent: 'pier',
          source: 'snapshot',
          observedAt: new Date().toISOString(),
        });
      }
      for (let i = 0; i < 3; i += 1) {
        for (const fn of hostListeners) fn();
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 150));
      const viewRefreshAfterReadCursor = viewRefreshCount;

      // Click assist toggle & preset -> inspect openNewSession options (P2-1)
      (
        container.querySelector('[data-testid="briefing-assist-toggle-btn"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 40));
      (container.querySelector('[data-preset-id="by-project-cwd"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));

      mounted.dispose();
      disposePlugin();

      // R2 P1-1: Verify Chinese punctuation adjacent to credential ("请使用 token=abc12345secret，帮我配置")
      // is blocked across free input, preset click, AND stateSummary (via memory title) with 0 openNewSession calls
      const leakyOpenCalls: unknown[] = [];
      type RegisteredViewHandle = {
        getBadgeCount(): number;
        mount(el: HTMLElement, ctx: unknown): { dispose(): void };
      };
      let leakyView: RegisteredViewHandle | null = null;
      const leakyClient = {
        async request(path: string) {
          if (path.includes('/status')) {
            return {
              ...makeStatus(0),
              activeCoordinatorId: 'c-leak',
              coordinators: [
                {
                  id: 'c-leak',
                  ownerId: 'admin',
                  name: '全局总控',
                  coordinatorSessionId: 's-leak',
                  coordinatorSession: {
                    id: 's-leak',
                    title: '请使用 token=abc12345secret，帮我配置',
                    online: true,
                  },
                  enabled: true,
                  scope: { kind: 'all' },
                  deterministicOnly: false,
                  defaultPrompt: '',
                  debounceSeconds: 10,
                  maxWaitSeconds: 30,
                  maxBatchSize: 10,
                  allowAutoReply: false,
                  morningEnabled: false,
                  morningTime: '09:30',
                  eveningEnabled: false,
                  eveningTime: '21:30',
                  timezone: 'UTC',
                  notifyDigestEnabled: false,
                  lastDigestStatus: 'idle',
                  consecutiveFailures: 0,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  digest: {
                    ownerId: 'admin',
                    coordinatorId: 'c-leak',
                    status: 'idle',
                    consecutiveFailures: 0,
                    pendingBufferCount: 0,
                    updatedAt: new Date().toISOString(),
                  },
                  queue: {
                    state: 'idle',
                    queuedCount: 0,
                    processingCount: 0,
                    failedCount: 0,
                    debounceSeconds: 10,
                    maxWaitSeconds: 30,
                    maxBatchSize: 10,
                  },
                  counts: makeStatus(0).counts,
                },
              ],
            };
          }
          return { items: [], rules: [], memories: [], audits: [] };
        },
      };
      const leakyHost = {
        request: leakyClient.request,
        getState: () => ({
          sessions: [],
          runtimes: [],
          devices: [],
          principalRole: 'admin',
          catalogRevision: 1,
        }),
        subscribe: () => () => {},
        openNewSession(opts: unknown) {
          leakyOpenCalls.push(opts);
        },
        selectSession() {},
        refreshCatalog() {},
        invalidate() {},
        invalidateSidePaneTabs() {},
        registerSlot: () => () => {},
        registerSidePaneTab: () => () => {},
        openSidePaneTab() {},
        registerWorkspaceView(v: typeof registeredView) {
          leakyView = v;
          return () => {};
        },
        openWorkspaceView() {},
        registerCommand: () => () => {},
        appendComposerContext: async () => {},
      };
      const disposeLeaky = mod.register(leakyHost);
      const containerC = document.createElement('div');
      document.body.appendChild(containerC);
      const mountedLeaky = leakyView!.mount(containerC, {
        client: leakyClient,
        locale: 'zh',
        theme: 'light',
        selectSession() {},
        openSidePaneTab() {},
      });
      await new Promise((r) => setTimeout(r, 50));
      (
        containerC.querySelector('[data-testid="briefing-assist-toggle-btn"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 40));
      // 1) Preset click while stateSummary embeds "请使用 token=abc12345secret，帮我配置" -> blocked!
      (containerC.querySelector('[data-preset-id="by-project-cwd"]') as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));
      const presetBlockedErr = Boolean(containerC.querySelector('.pier-briefing-form-error'));
      // 2) Benign free input while stateSummary embeds "请使用 token=abc12345secret，帮我配置" -> blocked!
      const inputC = containerC.querySelector(
        '[data-testid="briefing-home-command-bar-input"]',
      ) as HTMLInputElement;
      const submitC = containerC.querySelector(
        '[data-testid="briefing-home-command-bar-submit"]',
      ) as HTMLButtonElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(inputC, '帮我整理当前规则');
      inputC.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      submitC.click();
      await new Promise((r) => setTimeout(r, 30));
      const summaryBlockedErr = Boolean(containerC.querySelector('.pier-briefing-form-error'));

      mountedLeaky.dispose();
      disposeLeaky();
      containerC.remove();

      return {
        badgeBeforeSlowResolves,
        badgeAfterSlowResolves,
        viewEventSubscribeCount,
        viewRefreshDelta: viewRefreshAfterReadCursor - viewRefreshAfterMount,
        openCalls,
        presetBlockedErr,
        summaryBlockedErr,
        leakyOpenCallsCount: leakyOpenCalls.length,
      };
    });

    assert.equal(
      p2Result.presetBlockedErr,
      true,
      'R2 P1-1: Preset with leaky stateSummary must be blocked',
    );
    assert.equal(
      p2Result.summaryBlockedErr,
      true,
      'R2 P1-1: Free submit with leaky stateSummary must be blocked',
    );
    assert.equal(
      p2Result.leakyOpenCallsCount,
      0,
      'R2 P1-1: 0 openNewSession calls when Chinese punctuation borders token=',
    );

    assert.equal(p2Result.badgeBeforeSlowResolves, 2);
    assert.equal(
      p2Result.badgeAfterSlowResolves,
      2,
      'P1-10: Stale slow /status response must NOT overwrite newer badge count',
    );
    assert.equal(
      p2Result.viewEventSubscribeCount,
      1,
      'P2-2: BriefingView must subscribe to onEvent once without re-subscribing on re-renders',
    );
    assert.ok(
      p2Result.viewRefreshDelta >= 1,
      'P2-2: Re-renders during 120ms debounce window must NOT cancel read_cursors refresh timer',
    );
    assert.equal(p2Result.openCalls.length, 1);
    const openArg = p2Result.openCalls[0] as {
      deviceId?: string;
      enableMcp?: boolean;
      standalone?: boolean;
      titleHint?: string;
      initialText?: string;
    };
    assert.equal(openArg.deviceId, '', 'P2-1: openNewSession must explicitly pass deviceId: ""');
    assert.equal(openArg.enableMcp, true);
    assert.equal(openArg.standalone, true, 'P2-1: openNewSession should pass standalone: true');
    assert.equal(openArg.titleHint, '总览配置助手');
    assert.match(openArg.initialText ?? '', /pier-briefing/);
  },
);

test(
  'Track 105: Briefing Web per-client instant cache, parallel initial fetch, lazy drawer data, and zero duplicate /status polling',
  { timeout: 60_000 },
  async (t) => {
    const { readFile } = await import('node:fs/promises');
    const bundleSource = await readFile(resolve('plugins/briefing/dist/web/entry.js'), 'utf8');
    const cssSource = await readFile(resolve('plugins/briefing/dist/web/style.css'), 'utf8');
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    await page.setContent(
      `<!doctype html><html><head><style>${cssSource}</style></head><body><div id="mount-track105"></div></body></html>`,
    );
    await page.addScriptTag({
      type: 'module',
      content: `
        const blob = new Blob([${JSON.stringify(bundleSource)}], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        window.__briefingMod = await import(url);
        URL.revokeObjectURL(url);
      `,
    });
    await page.waitForFunction(() =>
      Boolean((window as unknown as { __briefingMod?: unknown }).__briefingMod),
    );

    const result = await page.evaluate(async () => {
      const mod = (window as unknown as { __briefingMod: { register(h: unknown): () => void } })
        .__briefingMod;
      const nowIso = new Date().toISOString();
      const makeStatus = (coordId: string) => ({
        ownerId: 'admin',
        overviewEnabled: true,
        activeCoordinatorId: coordId,
        counts: {
          actionNeeded: 1,
          review: 0,
          filtered: 0,
          autoHandled: 0,
          done: 0,
          snoozed: 0,
          pendingTriage: 0,
          urgent: 1,
          failed: 0,
          digest: 0,
          actionable: 1,
        },
        deterministicCounts: {
          actionNeeded: 0,
          review: 0,
          filtered: 0,
          autoHandled: 0,
          done: 0,
          snoozed: 0,
          pendingTriage: 0,
          urgent: 0,
          failed: 0,
          digest: 0,
          actionable: 0,
        },
        config: {
          ownerId: 'admin',
          enabled: true,
          deterministicOnly: false,
          defaultPrompt: '',
          debounceSeconds: 10,
          maxWaitSeconds: 30,
          maxBatchSize: 10,
          allowAutoReply: false,
          morningEnabled: false,
          morningTime: '09:30',
          eveningEnabled: false,
          eveningTime: '21:30',
          timezone: 'UTC',
          notifyDigestEnabled: false,
          updatedAt: nowIso,
        },
        digest: {
          ownerId: 'admin',
          status: 'idle',
          consecutiveFailures: 0,
          pendingBufferCount: 0,
          updatedAt: nowIso,
        },
        queue: {
          state: 'idle',
          queuedCount: 0,
          processingCount: 0,
          failedCount: 0,
          debounceSeconds: 10,
          maxWaitSeconds: 30,
          maxBatchSize: 10,
        },
        coordinators: [
          {
            id: coordId,
            ownerId: 'admin',
            name: '主总控',
            enabled: true,
            scope: { kind: 'all' },
            coordinatorSessionId: 'coord-sess-1',
            deterministicOnly: false,
            debounceSeconds: 10,
            maxWaitSeconds: 30,
            maxBatchSize: 10,
            allowAutoReply: false,
            morningEnabled: false,
            morningTime: '09:30',
            eveningEnabled: false,
            eveningTime: '21:30',
            timezone: 'UTC',
            notifyDigestEnabled: false,
            defaultPrompt: '',
            createdAt: nowIso,
            updatedAt: nowIso,
            digest: {
              ownerId: 'admin',
              status: 'idle',
              consecutiveFailures: 0,
              pendingBufferCount: 0,
              updatedAt: nowIso,
            },
            queue: {
              state: 'idle',
              queuedCount: 0,
              processingCount: 0,
              failedCount: 0,
              debounceSeconds: 10,
              maxWaitSeconds: 30,
              maxBatchSize: 10,
            },
            counts: {
              actionNeeded: 1,
              review: 0,
              filtered: 0,
              autoHandled: 0,
              done: 0,
              snoozed: 0,
              pendingTriage: 0,
              urgent: 1,
              failed: 0,
              digest: 0,
              actionable: 1,
            },
          },
        ],
        onboardingHint: {
          shouldShow: false,
          dismissed: false,
          waitingCount: 0,
          waitingSessionCount: 0,
          oldestWaitingMs: 0,
          thresholdMs: 1000,
        },
        availableGroups: [],
        hasTopologyProvider: true,
        defaultPromptTemplate: '',
      });

      const makeItem = (id: string, title: string) => ({
        id,
        ownerId: 'admin',
        coordinatorId: 'coord-a',
        dedupeKey: id,
        sessionId: 'sess-1',
        sessionTitle: 'Session 1',
        source: 'collector',
        bucket: 'action_needed',
        priority: 'urgent',
        reason: 'turn.completed',
        title,
        summary: 'Summary text',
        status: 'open',
        triageStatus: 'triaged',
        suggestedOptions: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const requestLog: string[] = [];
      let statusHoldResolve: (() => void) | undefined;
      const releaseHeldStatus = () => {
        const fn = statusHoldResolve;
        statusHoldResolve = undefined;
        fn?.();
      };
      let holdNextStatus = false;
      let itemsIssuedWhileStatusPending = false;
      let statusInFlight = false;
      let statusCallsDuringViewMounted = 0;
      let countingMountedStatus = false;

      const clientA = {
        async request(path: string) {
          requestLog.push(path);
          if (path.includes('/status')) {
            if (countingMountedStatus) statusCallsDuringViewMounted += 1;
            statusInFlight = true;
            if (holdNextStatus) {
              holdNextStatus = false;
              await new Promise<void>((resolve) => {
                statusHoldResolve = resolve;
              });
            }
            statusInFlight = false;
            return makeStatus('coord-a');
          }
          if (path.includes('/items')) {
            if (statusInFlight) itemsIssuedWhileStatusPending = true;
            return { items: [makeItem('item-a1', 'Cached Item From Client A')] };
          }
          if (path.includes('/rules')) {
            return { rules: [] };
          }
          if (path.includes('/memories')) {
            return { memories: [] };
          }
          if (path.includes('/audits')) {
            return { audits: [] };
          }
          return {};
        },
      };

      const clientB = {
        async request(path: string) {
          if (path.includes('/status')) {
            // Keep slow so we can inspect initial render before network finishes
            await new Promise((r) => setTimeout(r, 80));
            return makeStatus('coord-b');
          }
          if (path.includes('/items')) {
            await new Promise((r) => setTimeout(r, 80));
            return { items: [makeItem('item-b1', 'Fresh Item From Client B')] };
          }
          return { rules: [], memories: [], audits: [] };
        },
      };

      const listeners = new Set<() => void>();
      let rev = 1;
      let registeredView: {
        mount(el: HTMLElement, ctx: unknown): { dispose(): void };
      } | null = null;

      const host = {
        request: clientA.request,
        getState: () => ({
          sessions: [],
          runtimes: [],
          devices: [],
          principalRole: 'admin',
          catalogRevision: rev,
        }),
        subscribe(fn: () => void) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        selectSession() {},
        refreshCatalog() {},
        invalidate() {},
        invalidateSidePaneTabs() {},
        registerSlot: () => () => {},
        registerSidePaneTab: () => () => {},
        openSidePaneTab() {},
        registerWorkspaceView(v: typeof registeredView) {
          registeredView = v;
          return () => {};
        },
        openWorkspaceView() {},
        registerCommand: () => () => {},
        appendComposerContext: async () => {},
      };

      const disposePlugin = mod.register(host);
      await new Promise((r) => setTimeout(r, 30));

      // 1) Initial mount: /status and /items must fire in parallel, and 0 calls to /rules, /memories, /audits
      requestLog.length = 0;
      holdNextStatus = true;
      const container = document.getElementById('mount-track105')!;
      const mounted1 = registeredView!.mount(container, {
        client: clientA,
        locale: 'zh',
        theme: 'light',
        selectSession() {},
        openSidePaneTab() {},
      });
      await new Promise((r) => setTimeout(r, 30));
      const parallelObserved = itemsIssuedWhileStatusPending;
      releaseHeldStatus();
      await new Promise((r) => setTimeout(r, 50));

      const initialAuxCalls = requestLog.filter(
        (u) => u.includes('/rules') || u.includes('/memories') || u.includes('/audits'),
      ).length;
      const renderedFirstMount = container.textContent ?? '';

      // 2) Open config drawer -> lazy-load /rules, /memories, /audits
      const configBtn = container.querySelector(
        '[data-testid="briefing-config-btn"]',
      ) as HTMLButtonElement | null;
      configBtn?.click();
      await new Promise((r) => setTimeout(r, 50));
      const auxCallsAfterDrawerOpen = requestLog.filter(
        (u) => u.includes('/rules') || u.includes('/memories') || u.includes('/audits'),
      ).length;

      // 3) Burst 4 catalogRevision updates while mounted -> entry.tsx must NOT issue duplicate /status;
      //    BriefingView debounces into a single refresh after 500ms.
      statusCallsDuringViewMounted = 0;
      countingMountedStatus = true;
      for (let i = 0; i < 4; i += 1) {
        rev += 1;
        for (const fn of listeners) fn();
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 700));
      const statusCallsForBurst = statusCallsDuringViewMounted;
      countingMountedStatus = false;

      // 4) Unmount & remount with same clientA while /status is held -> 0ms instant cached render, NO loading state!
      mounted1.dispose();
      await new Promise((r) => setTimeout(r, 30));
      holdNextStatus = true;
      const mounted2 = registeredView!.mount(container, {
        client: clientA,
        locale: 'zh',
        theme: 'dark',
        selectSession() {},
        openSidePaneTab() {},
      });
      await new Promise((r) => setTimeout(r, 15));
      const instantRemountText = container.textContent ?? '';
      releaseHeldStatus();
      await new Promise((r) => setTimeout(r, 40));
      mounted2.dispose();
      await new Promise((r) => setTimeout(r, 30));

      // 5) Mount with a different clientB -> cache must be isolated (must NOT show Client A's item!)
      const mountedB = registeredView!.mount(container, {
        client: clientB,
        locale: 'zh',
        theme: 'light',
        selectSession() {},
        openSidePaneTab() {},
      });
      await new Promise((r) => setTimeout(r, 15));
      const isolatedClientBInitialText = container.textContent ?? '';
      await new Promise((r) => setTimeout(r, 260));
      const isolatedClientBLoadedText = container.textContent ?? '';

      mountedB.dispose();
      disposePlugin();

      return {
        parallelObserved,
        initialAuxCalls,
        auxCallsAfterDrawerOpen,
        renderedFirstMount,
        statusCallsForBurst,
        instantRemountText,
        isolatedClientBInitialText,
        isolatedClientBLoadedText,
      };
    });

    assert.equal(
      result.parallelObserved,
      true,
      'Track 105: /items must be dispatched in parallel while /status is still in flight',
    );
    assert.equal(
      result.initialAuxCalls,
      0,
      'Track 105: Initial render must make 0 requests to /rules, /memories, or /audits',
    );
    assert.ok(
      result.auxCallsAfterDrawerOpen >= 1,
      'Track 105: Opening config drawer must lazy-load /rules, /memories, /audits on demand',
    );
    assert.match(result.renderedFirstMount, /Cached Item From Client A/);
    assert.equal(
      result.statusCallsForBurst,
      1,
      `Track 105: Burst of 4 catalogRevision updates while mounted must coalesce into 1 /status call (no duplicate entry.tsx poll), got ${result.statusCallsForBurst}`,
    );
    assert.match(
      result.instantRemountText,
      /Cached Item From Client A/,
      'Track 105: Remounting BriefingView with same client must render cached items immediately at 0ms',
    );
    assert.doesNotMatch(
      result.instantRemountText,
      /加载中/,
      'Track 105: Remounting with cached snapshot must NOT show loading placeholder',
    );
    assert.doesNotMatch(
      result.isolatedClientBInitialText,
      /Cached Item From Client A/,
      'Track 105: Per-client WeakMap cache must NOT leak Client A items into Client B',
    );
    assert.match(result.isolatedClientBLoadedText, /Fresh Item From Client B/);

    // Verify 390px mobile viewport has no horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, 'Track 105 mobile 390px');
  },
);
