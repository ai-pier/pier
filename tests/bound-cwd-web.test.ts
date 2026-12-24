import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openMobileCompose } from './helpers/mobile-nav.ts';

const webRoot = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

async function setupBoundCwdApp(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-bound-cwd-web-')));
  const promoDir = join(root, 'ai-pier-promo');
  const workspaceDir = join(root, 'ide-workspace');
  const subDir = join(workspaceDir, 'sub-pkg');
  const manualDir = join(workspaceDir, 'manual-dir');
  await mkdir(promoDir, { recursive: true });
  await mkdir(subDir, { recursive: true });
  await mkdir(manualDir, { recursive: true });

  const createCalls: Array<{ agent: string; cwd: string; text: string }> = [];
  const sessions = new Map<string, NativeSession>([
    [
      'seed-1',
      {
        nativeId: 'seed-1',
        cwd: promoDir,
        title: 'Promo Draft',
        updatedAt: '2026-12-24T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);

  const makeRead = (agent: string): Pick<Adapter, 'list' | 'lookup' | 'read' | 'send'> => ({
    list: async () => (agent === 'codex' ? [...sessions.values()] : []),
    lookup: async (nativeId) => {
      const found = sessions.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return found;
    },
    read: async (nativeId) => ({
      session: sessions.get(nativeId)!,
      access: { mode: 'reply' },
      messages: [
        { id: 'm1', role: 'user', text: 'Created prompt', at: '2026-12-24T00:01:00.000Z' },
      ],
    }),
    send: async (nativeId) => ({ nativeId }),
  });

  const recordCreate = (agent: string, cwd: string, text: string) => {
    createCalls.push({ agent, cwd, text });
    const nativeId = `${agent}-created-${createCalls.length}`;
    sessions.set(nativeId, {
      nativeId,
      cwd,
      title: text.slice(0, 60),
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
    return { nativeId, turnId: `turn-${createCalls.length}` };
  };

  const codexAdapter: Adapter = {
    agent: 'codex',
    ...makeRead('codex'),
    create: async (cwd, text) => recordCreate('codex', cwd, text),
  };

  const ideSidecarAdapter: Adapter = {
    agent: 'ide-sidecar',
    boundCwd: workspaceDir,
    ...makeRead('ide-sidecar'),
    create: async (cwd, text) => {
      if (cwd !== workspaceDir && !cwd.startsWith(workspaceDir + '/')) {
        throw new PierError(
          'invalid_directory',
          `IDE Sidecar 当前绑定项目目录为 ${workspaceDir}，请在该目录下新建会话。`,
          409,
          undefined,
          { boundCwd: workspaceDir },
        );
      }
      return recordCreate('ide-sidecar', cwd, text);
    },
  };

  // Legacy adapter: does NOT expose boundCwd on RuntimeSource, returns legacy Chinese message on wrong dir.
  const legacySidecarAdapter: Adapter = {
    agent: 'legacy-sidecar',
    ...makeRead('legacy-sidecar'),
    create: async (cwd, text) => {
      if (cwd !== workspaceDir && !cwd.startsWith(workspaceDir + '/')) {
        throw new PierError(
          'invalid_directory',
          `Legacy IDE Sidecar 当前绑定项目目录为 ${workspaceDir}，请在该目录下新建会话。`,
          409,
        );
      }
      return recordCreate('legacy-sidecar', cwd, text);
    },
  };

  // Structured adapter: does NOT expose boundCwd proactively, returns structured details.boundCwd.
  const structuredSidecarAdapter: Adapter = {
    agent: 'structured-sidecar',
    ...makeRead('structured-sidecar'),
    create: async (cwd, text) => {
      if (cwd !== workspaceDir && !cwd.startsWith(workspaceDir + '/')) {
        throw new PierError(
          'invalid_directory',
          'Workspace directory changed in IDE.',
          409,
          undefined,
          { boundCwd: workspaceDir },
        );
      }
      return recordCreate('structured-sidecar', cwd, text);
    },
  };

  const service = new PierService(
    [
      { adapter: codexAdapter, source: join(root, 's-codex'), label: 'Codex' },
      { adapter: ideSidecarAdapter, source: join(root, 's-ide'), label: 'IDE Sidecar' },
      { adapter: legacySidecarAdapter, source: join(root, 's-legacy'), label: 'Legacy Sidecar' },
      {
        adapter: structuredSidecarAdapter,
        source: join(root, 's-structured'),
        label: 'Structured Sidecar',
      },
    ],
    () => true,
  );

  const journal = new SendJournal(root);
  const app = buildServer({ service, journal, webRoot });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch();

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    baseUrl,
    token: journal.token,
    browser,
    promoDir,
    workspaceDir,
    subDir,
    manualDir,
    createCalls,
  };
}

async function openHome(
  page: Page,
  baseUrl: string,
  token: string,
  options: { theme: 'light' | 'dark'; lang: 'zh' | 'en'; mobile?: boolean; lastCwd?: string },
) {
  await page.addInitScript(({ theme, lang, lastCwd }) => {
    localStorage.setItem('ai-pier.theme', theme);
    localStorage.setItem('ai-pier.showcase-lang', lang);
    localStorage.setItem('ai-pier.last-agent', 'codex');
    if (lastCwd) localStorage.setItem('ai-pier.last-cwd', lastCwd);
  }, options);
  await page.goto(`${baseUrl}/?lang=${options.lang}#token=${encodeURIComponent(token)}`);
  if (options.mobile) {
    await openMobileCompose(page);
  } else {
    await page.getByTestId('home-composer').waitFor();
  }
}

async function selectRuntimeInPanel(page: Page, agentId: string) {
  await page.getByTestId('new-session-exec-trigger').click();
  const runtimeTab = page.getByRole('tab', { name: '运行时' });
  if (await runtimeTab.isVisible().catch(() => false)) {
    await runtimeTab.click();
  }
  await page.getByTestId(`exec-runtime-${agentId}`).waitFor({ state: 'visible' });
  await page.getByTestId(`exec-runtime-${agentId}`).click();
  await page.keyboard.press('Escape');
}

async function readDisplayedCwdTitle(page: Page): Promise<string | null> {
  return page.locator('.home-env-cwd').getAttribute('title');
}

async function setManualCwd(page: Page, nextCwd: string) {
  await page.getByTestId('home-env-summary').click();
  const panel = page.getByTestId('home-env-panel');
  await panel.waitFor({ state: 'visible' });
  const input = panel.locator('input[aria-label="本机工作目录"]');
  await input.click();
  await input.fill(nextCwd);
  // Close panel via Escape or close button
  await panel.locator('.home-env-close').click();
}

async function typePrompt(page: Page, text: string) {
  const editor = page.getByTestId('home-prompt');
  await editor.click();
  await page.keyboard.type(text);
}

test('Web NewSession auto-aligns boundCwd, preserves subdirectories, restores prior cwd on switch-back, and respects manual edits', async (t) => {
  const ctx = await setupBoundCwdApp(t);
  const context = await ctx.browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  t.after(() => context.close());

  await openHome(page, ctx.baseUrl, ctx.token, {
    theme: 'light',
    lang: 'zh',
    lastCwd: ctx.promoDir,
  });

  // 1. Initial unrestricted runtime shows promoDir and no boundCwd hint.
  await page.waitForFunction(
    (expected) => document.querySelector('.home-env-cwd')?.getAttribute('title') === expected,
    ctx.promoDir,
  );
  assert.equal(await page.getByTestId('home-env-bound-cwd-hint').count(), 0);

  // 2. Switch to ide-sidecar -> auto-aligns cwd to workspaceDir & shows subtle hint.
  await selectRuntimeInPanel(page, 'ide-sidecar');
  await page.waitForFunction(
    (expected) => document.querySelector('.home-env-cwd')?.getAttribute('title') === expected,
    ctx.workspaceDir,
  );
  const hint = page.getByTestId('home-env-bound-cwd-hint');
  await hint.waitFor({ state: 'visible' });
  assert.match((await hint.textContent()) ?? '', /当前运行时绑定 IDE 工作区/);

  // 3. Switch back to codex without manual edit -> seamlessly restores promoDir and hides hint!
  await selectRuntimeInPanel(page, 'codex');
  await page.waitForFunction(
    (expected) => document.querySelector('.home-env-cwd')?.getAttribute('title') === expected,
    ctx.promoDir,
  );
  assert.equal(await page.getByTestId('home-env-bound-cwd-hint').count(), 0);

  // 4. Set cwd to a subdirectory INSIDE boundCwd, then switch to ide-sidecar -> subdirectory preserved!
  await setManualCwd(page, ctx.subDir);
  assert.equal(await readDisplayedCwdTitle(page), ctx.subDir);
  await selectRuntimeInPanel(page, 'ide-sidecar');
  await page.getByTestId('home-env-bound-cwd-hint').waitFor({ state: 'visible' });
  assert.equal(
    await readDisplayedCwdTitle(page),
    ctx.subDir,
    'subdirectory inside boundCwd must be preserved instead of overwritten',
  );

  // 5. Switch back to codex -> subDir stays (since it was not auto-overwritten), then switch to promoDir,
  //    then ide-sidecar (auto-aligned), then manual edit to manualDir, then back to codex -> manual edit kept!
  await selectRuntimeInPanel(page, 'codex');
  await setManualCwd(page, ctx.promoDir);
  await selectRuntimeInPanel(page, 'ide-sidecar');
  await page.waitForFunction(
    (expected) => document.querySelector('.home-env-cwd')?.getAttribute('title') === expected,
    ctx.workspaceDir,
  );
  await setManualCwd(page, ctx.manualDir);
  await selectRuntimeInPanel(page, 'codex');
  assert.equal(
    await readDisplayedCwdTitle(page),
    ctx.manualDir,
    'manual directory edit must not be reverted when switching back',
  );

  // 6. Switch back to ide-sidecar (still in manualDir inside boundCwd) and send -> creates session in manualDir!
  await selectRuntimeInPanel(page, 'ide-sidecar');
  await typePrompt(page, 'Verify subdir creation');
  await page.getByTestId('home-send').click();
  await page.waitForURL(/#session=/);
  const lastCall = ctx.createCalls.at(-1);
  assert.deepEqual(lastCall, {
    agent: 'ide-sidecar',
    cwd: ctx.manualDir,
    text: 'Verify subdir creation',
  });
});

test('Web NewSession invalid_directory upgrades FailedSendBanner to one-click switch-to-bound-cwd & send (legacy Chinese message + structured details, zh & en)', async (t) => {
  const ctx = await setupBoundCwdApp(t);

  const scenarios: Array<{
    agent: string;
    lang: 'zh' | 'en';
    theme: 'light' | 'dark';
    expectedButton: string;
  }> = [
    {
      agent: 'legacy-sidecar',
      lang: 'zh',
      theme: 'light',
      expectedButton: '切到绑定目录并立即发送',
    },
    {
      agent: 'structured-sidecar',
      lang: 'en',
      theme: 'dark',
      expectedButton: 'Switch to bound directory & send',
    },
  ];

  for (const scenario of scenarios) {
    const context = await ctx.browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    try {
      await openHome(page, ctx.baseUrl, ctx.token, {
        theme: scenario.theme,
        lang: scenario.lang,
        lastCwd: ctx.promoDir,
      });
      await selectRuntimeInPanel(page, scenario.agent);
      await typePrompt(page, `One-click recover ${scenario.agent}`);
      await page.getByTestId('home-send').click();

      const retryBtn = page.getByTestId('failed-send-retry');
      await retryBtn.waitFor({ state: 'visible' });
      assert.equal((await retryBtn.textContent())?.trim(), scenario.expectedButton);

      // Click one-click recovery -> updates cwd to workspaceDir and immediately submits!
      await retryBtn.click();
      await page.waitForURL(/#session=/);
      const lastCall = ctx.createCalls.at(-1);
      assert.deepEqual(lastCall, {
        agent: scenario.agent,
        cwd: ctx.workspaceDir,
        text: `One-click recover ${scenario.agent}`,
      });
    } finally {
      await context.close();
    }
  }
});

test('boundCwd hint and invalid_directory recovery banner render cleanly in light, dark, and narrow mobile viewports', async (t) => {
  const ctx = await setupBoundCwdApp(t);

  const viewports: Array<{
    label: string;
    theme: 'light' | 'dark';
    width: number;
    height: number;
    mobile: boolean;
  }> = [
    { label: 'desktop-light', theme: 'light', width: 1280, height: 860, mobile: false },
    { label: 'desktop-dark', theme: 'dark', width: 1280, height: 860, mobile: false },
    { label: 'mobile-light', theme: 'light', width: 390, height: 844, mobile: true },
    { label: 'mobile-dark', theme: 'dark', width: 390, height: 844, mobile: true },
  ];

  for (const vp of viewports) {
    const context = await ctx.browser.newContext({
      viewport: { width: vp.width, height: vp.height },
    });
    const page = await context.newPage();
    try {
      await openHome(page, ctx.baseUrl, ctx.token, {
        theme: vp.theme,
        lang: 'zh',
        mobile: vp.mobile,
        lastCwd: ctx.promoDir,
      });

      // Verify boundCwd hint layout
      await selectRuntimeInPanel(page, 'ide-sidecar');
      await page.getByTestId('home-env-bound-cwd-hint').waitFor({ state: 'visible' });
      const hintMetrics = await page.evaluate(() => {
        const hint = document.querySelector<HTMLElement>('[data-testid="home-env-bound-cwd-hint"]');
        const rect = hint?.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          viewportWidth: window.innerWidth,
          left: rect?.left ?? -1,
          right: rect?.right ?? -1,
          height: rect?.height ?? 0,
        };
      });
      assert.ok(
        hintMetrics.docOverflow <= 1,
        `${vp.label}: hint docOverflow=${hintMetrics.docOverflow}`,
      );
      assert.ok(
        hintMetrics.left >= 0 && hintMetrics.right <= hintMetrics.viewportWidth + 1,
        `${vp.label}: hint clipped (${hintMetrics.left}..${hintMetrics.right} vs ${hintMetrics.viewportWidth})`,
      );
      assert.ok(hintMetrics.height > 0, `${vp.label}: hint height must be > 0`);

      // Verify invalid_directory recovery banner layout
      await selectRuntimeInPanel(page, 'legacy-sidecar');
      await typePrompt(page, `Viewport test ${vp.label}`);
      await page.getByTestId('home-send').click();
      await page.getByTestId('failed-send-banner').waitFor({ state: 'visible' });

      const bannerMetrics = await page.evaluate(() => {
        const banner = document.querySelector<HTMLElement>('[data-testid="failed-send-banner"]');
        const retry = document.querySelector<HTMLElement>('[data-testid="failed-send-retry"]');
        const rect = retry?.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          bannerOverflow: banner ? banner.scrollWidth - banner.clientWidth : -1,
          viewportWidth: window.innerWidth,
          retryLeft: rect?.left ?? -1,
          retryRight: rect?.right ?? -1,
          retryHeight: rect?.height ?? 0,
        };
      });
      assert.ok(
        bannerMetrics.docOverflow <= 1,
        `${vp.label}: banner docOverflow=${bannerMetrics.docOverflow}`,
      );
      assert.ok(
        bannerMetrics.bannerOverflow <= 1,
        `${vp.label}: banner overflow=${bannerMetrics.bannerOverflow}`,
      );
      assert.ok(
        bannerMetrics.retryLeft >= 0 && bannerMetrics.retryRight <= bannerMetrics.viewportWidth + 1,
        `${vp.label}: retry button clipped`,
      );
      assert.ok(
        bannerMetrics.retryHeight >= 26,
        `${vp.label}: retry button height too small (${bannerMetrics.retryHeight}px)`,
      );
    } finally {
      await context.close();
    }
  }
});

test('Web NewSession hides mismatched-target failedSend banner and prevents double-click duplicate create submissions', async (t) => {
  const ctx = await setupBoundCwdApp(t);
  const context = await ctx.browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  t.after(() => context.close());

  // 1. Seed a failedSend belonging to another device/runtime -> must NOT surface on local codex.
  await page.addInitScript(
    ({ promoDir, workspaceDir }) => {
      localStorage.setItem('ai-pier.theme', 'light');
      localStorage.setItem('ai-pier.showcase-lang', 'zh');
      localStorage.setItem('ai-pier.last-agent', 'codex');
      localStorage.setItem('ai-pier.last-cwd', promoDir);
      localStorage.setItem(
        'ai-pier.draft.home-composer',
        JSON.stringify({
          text: 'Draft text',
          draftVersion: 'v1',
          failedSend: {
            message: `Legacy IDE Sidecar 当前绑定项目目录为 ${workspaceDir}，请在该目录下新建会话。`,
            code: 'invalid_directory',
            at: Date.now(),
            boundCwd: workspaceDir,
            agent: 'legacy-sidecar',
            deviceId: 'remote-device-999',
          },
        }),
      );
    },
    { promoDir: ctx.promoDir, workspaceDir: ctx.workspaceDir },
  );
  await page.goto(`${ctx.baseUrl}/?lang=zh#token=${encodeURIComponent(ctx.token)}`);
  await page.getByTestId('home-composer').waitFor();
  assert.equal(
    await page.getByTestId('failed-send-banner').count(),
    0,
    'mismatched-target failedSend must not be rendered on another runtime/device',
  );

  // 2. Trigger invalid_directory on legacy-sidecar, switch to codex -> banner disappears & never sends to wrong target.
  await selectRuntimeInPanel(page, 'legacy-sidecar');
  await page.getByTestId('home-send').click();
  await page.getByTestId('failed-send-retry').waitFor({ state: 'visible' });
  await selectRuntimeInPanel(page, 'codex');
  assert.equal(await page.getByTestId('failed-send-banner').count(), 0);

  // 3. Rapid double-click on send button must submit at most once (synchronous submittingRef guard).
  const beforeCount = ctx.createCalls.length;
  await page.getByTestId('home-send').dblclick();
  await page.waitForURL(/#session=/);
  assert.equal(ctx.createCalls.length - beforeCount, 1);
});
