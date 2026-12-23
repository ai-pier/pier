import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import {
  PierError,
  type Adapter,
  type BrokerBlockingDetails,
  type NativeSession,
  type RuntimeBrokerReloadResult,
  type RuntimeBrokerStatusSummary,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { editorValue } from './fixtures/editor.ts';
import { openMobileCompose } from './helpers/mobile-nav.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

async function setupReloadApp(t: TestContext, options: { busyOnGraceful: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-rb-ux-'));
  let needsReload = true;
  let busy = options.busyOnGraceful;
  let reloadCalls: Array<{ force: boolean }> = [];
  let createCalls = 0;

  const sessions = new Map<string, NativeSession>([
    [
      'existing-1',
      {
        nativeId: 'existing-1',
        cwd: dir,
        title: 'Existing Codex Thread',
        updatedAt: '2026-12-23T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);

  const blockingDetails = (): BrokerBlockingDetails =>
    busy
      ? {
          activeSessions: 1,
          activeOperations: 0,
          unsettledReceipts: 0,
          unackedDurableEvents: 0,
          pendingApprovals: 1,
          pendingQuestions: 0,
          unknownRuntimes: 0,
          blockingRuntimes: [{ agent: 'codex', reason: 'active-session', activeSessions: 1 }],
          blockingSessions: [
            {
              agent: 'codex',
              sessionId: 'codex.src.existing-1',
              nativeId: 'existing-1',
              title: 'Fix release pipeline',
              state: 'waiting-approval',
            },
          ],
          pendingUpgrade: true,
          reloadRecommended: false,
        }
      : {
          activeSessions: 0,
          activeOperations: 0,
          unsettledReceipts: 0,
          unackedDurableEvents: 0,
          pendingApprovals: 0,
          pendingQuestions: 0,
          unknownRuntimes: 0,
          blockingRuntimes: [],
          blockingSessions: [],
          pendingUpgrade: false,
          reloadRecommended: needsReload,
        };

  const statusSummary = (): RuntimeBrokerStatusSummary => ({
    running: true,
    hosted: true,
    pid: needsReload ? 1111 : 2222,
    epoch: needsReload ? 'epoch-old' : 'epoch-new',
    startedAt: '2026-12-23T00:00:00.000Z',
    brokerVersion: needsReload ? '0.15.9' : '0.16.0',
    hostVersion: '0.16.0',
    agents: ['codex'],
    ...blockingDetails(),
    pendingUpgrade: needsReload && busy,
    reloadRecommended: needsReload && !busy,
  });

  const adapter: Adapter = {
    agent: 'codex',
    list: async () => [...sessions.values()],
    lookup: async (nativeId) => {
      const found = sessions.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return found;
    },
    read: async (nativeId) => ({
      session: await adapter.lookup(nativeId),
      access: { mode: 'reply' },
      messages: [
        {
          id: 'm1',
          role: 'user',
          text: 'Recovered prompt',
          at: '2026-12-23T00:01:00.000Z',
        },
      ],
    }),
    send: async (nativeId) => ({ nativeId }),
    create: async (cwd, text) => {
      createCalls += 1;
      if (needsReload) {
        throw new PierError(
          'runtime_reload_required',
          '该运行时的环境或配置已变更，当前有 1 个托管中的活跃会话（codex）尚未结束，请等待其结束或重载运行时后再新建或派生会话。',
          409,
          undefined,
          blockingDetails(),
        );
      }
      const nativeId = `created-${createCalls}`;
      sessions.set(nativeId, {
        nativeId,
        cwd,
        title: text.slice(0, 60),
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `turn-${createCalls}` };
    },
  };

  const journal = new SendJournal(dir);
  const app = buildServer({
    service: new PierService([{ adapter, source: dir }], () => true),
    journal,
    webRoot,
    runtimeBroker: {
      status: async () => statusSummary(),
      reload: async (opts) => {
        const force = opts?.force === true;
        reloadCalls.push({ force });
        if (!force && busy) {
          throw new PierError(
            'runtime_busy',
            '运行时仍有 1 个活跃会话（codex）尚未结束，请先完成或使用 --force。',
            409,
            undefined,
            blockingDetails(),
          );
        }
        needsReload = false;
        busy = false;
        return {
          reloaded: true,
          forced: force,
          previousPid: 1111,
          status: statusSummary(),
        } satisfies RuntimeBrokerReloadResult;
      },
    },
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    baseUrl,
    token: journal.token,
    dir,
    browser,
    getReloadCalls: () => reloadCalls,
    getCreateCalls: () => createCalls,
    resetReloadState: (nextBusy: boolean) => {
      needsReload = true;
      busy = nextBusy;
      reloadCalls = [];
    },
  };
}

async function openHomePage(
  page: Page,
  baseUrl: string,
  token: string,
  options: { theme: 'light' | 'dark'; lang: 'zh' | 'en'; mobile?: boolean },
) {
  await page.addInitScript(({ theme, lang }) => {
    localStorage.setItem('ai-pier.theme', theme);
    localStorage.setItem('ai-pier.showcase-lang', lang);
  }, options);
  await page.goto(`${baseUrl}/?lang=${options.lang}#token=${encodeURIComponent(token)}`);
  if (options.mobile) {
    await openMobileCompose(page);
  } else {
    await page.getByTestId('home-composer').waitFor();
  }
}

async function assertBannerLayoutClean(page: Page, label: string) {
  const metrics = await page.evaluate(() => {
    const banner = document.querySelector<HTMLElement>('[data-testid="failed-send-banner"]');
    const panel = document.querySelector<HTMLElement>('[data-testid="runtime-reload-panel"]');
    const buttons = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="runtime-reload-panel"] button'),
    ].map((btn) => {
      const rect = btn.getBoundingClientRect();
      return {
        testId: btn.dataset.testid ?? '',
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    });
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      viewportWidth: window.innerWidth,
      bannerOverflow: banner ? banner.scrollWidth - banner.clientWidth : -1,
      panelVisible: Boolean(panel && panel.getBoundingClientRect().height > 0),
      buttons,
    };
  });
  assert.ok(metrics.panelVisible, `${label}: reload panel should be visible`);
  assert.ok(metrics.docOverflow <= 1, `${label}: document overflow=${metrics.docOverflow}`);
  assert.ok(metrics.bannerOverflow <= 1, `${label}: banner overflow=${metrics.bannerOverflow}`);
  assert.ok(metrics.buttons.length > 0, `${label}: expected reload buttons`);
  for (const btn of metrics.buttons) {
    assert.ok(
      btn.left >= 0 && btn.right <= metrics.viewportWidth + 1,
      `${label}: button ${btn.testId} clipped`,
    );
    assert.ok(btn.height >= 28, `${label}: button ${btn.testId} too short (${btn.height}px)`);
  }
}

test('Web NewSession surfaces blocker attribution, two-step force reload when busy, clears banner and recovers send (zh & en)', async (t) => {
  const ctx = await setupReloadApp(t, { busyOnGraceful: true });

  for (const lang of ['zh', 'en'] as const) {
    ctx.resetReloadState(true);
    const context = await ctx.browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    try {
      await openHomePage(page, ctx.baseUrl, ctx.token, {
        theme: lang === 'zh' ? 'light' : 'dark',
        lang,
      });

      const promptText = lang === 'zh' ? '升级后继续修复发布流程' : 'Continue after upgrade';
      const promptInput = page.getByTestId('home-prompt');
      await promptInput.click();
      await promptInput.fill(promptText);
      await page.getByTestId('home-send').click();

      // 1. Banner displays structured blocker summary & reload button while keeping draft intact.
      await page.getByTestId('failed-send-banner').waitFor();
      await page.getByTestId('runtime-reload-panel').waitFor();
      const summaryText = (await page.getByTestId('runtime-reload-summary').textContent()) ?? '';
      assert.match(summaryText, /codex/);
      assert.match(summaryText, /Fix release pipeline/);
      assert.equal(await editorValue(promptInput), promptText);
      await assertBannerLayoutClean(page, `desktop-${lang}`);

      // 2. First click attempts graceful reload -> 409 runtime_busy -> reveals explicit force-confirm step.
      await page.getByTestId('runtime-reload-btn').click();
      await page.getByTestId('runtime-force-reload-confirm').waitFor();
      assert.deepEqual(ctx.getReloadCalls(), [{ force: false }]);

      // 3. Confirm force reload -> clears banner automatically, keeps draft text intact.
      await page.getByTestId('runtime-force-reload-confirm-btn').click();
      await page.getByTestId('failed-send-banner').waitFor({ state: 'detached' });
      assert.deepEqual(ctx.getReloadCalls(), [{ force: false }, { force: true }]);
      assert.equal(await editorValue(promptInput), promptText);

      // 4. Clicking Send now succeeds and navigates into the newly created session!
      await page.getByTestId('home-send').click();
      await page.waitForFunction(() => location.hash.includes('session='), undefined, {
        timeout: 10_000,
      });
    } finally {
      await context.close();
    }
  }
});

test('Web NewSession one-click graceful reload works cleanly at 390px narrow mobile in both Light and Dark themes', async (t) => {
  const ctx = await setupReloadApp(t, { busyOnGraceful: false });

  for (const theme of ['light', 'dark'] as const) {
    ctx.resetReloadState(false);
    const context = await ctx.browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    try {
      await openHomePage(page, ctx.baseUrl, ctx.token, { theme, lang: 'zh', mobile: true });
      const promptInput = page.getByTestId('home-prompt');
      await promptInput.click();
      await promptInput.fill('移动端一键重载验证');
      await page.getByTestId('home-send').click();

      await page.getByTestId('failed-send-banner').waitFor();
      await page.getByTestId('runtime-reload-panel').waitFor();
      await assertBannerLayoutClean(page, `mobile-390-${theme}`);

      const reloadBtn = page.getByTestId('runtime-reload-btn');
      const box = await reloadBtn.boundingBox();
      assert.ok(box && box.height >= 36, `mobile-390-${theme}: expected >=36px touch target`);

      // One-click graceful reload succeeds without needing force confirmation.
      await reloadBtn.click();
      await page.getByTestId('failed-send-banner').waitFor({ state: 'detached' });
      assert.deepEqual(ctx.getReloadCalls(), [{ force: false }]);
      assert.equal(await editorValue(promptInput), '移动端一键重载验证');

      await page.getByTestId('home-send').click();
      await page.waitForFunction(() => location.hash.includes('session='), undefined, {
        timeout: 10_000,
      });
    } finally {
      await context.close();
    }
  }
});
