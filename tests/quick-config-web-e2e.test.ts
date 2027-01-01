import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

const SCREENSHOT_DIR = process.env.QUICK_CONFIG_SCREENSHOT_DIR || resolve('dist/quick-config-qa');

const sessions: NativeSession[] = [
  {
    nativeId: 'qc-session-1',
    title: '常用配置验收会话',
    cwd: join(tmpdir(), 'qc-workspace'),
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  },
];

const messages: Message[] = [
  { id: 'm1', role: 'user', text: '测试常用配置视图' },
  { id: 'm2', role: 'assistant', text: '已就绪。' },
];

function makeAdapter(
  agent: string,
  supportedWireApis?: readonly ('openai-responses' | 'anthropic-messages' | 'openai-chat')[],
): Adapter {
  const lookup = async (id: string) => {
    const record = sessions.find((session) => session.nativeId === id);
    assert.ok(record);
    return record;
  };
  return {
    agent,
    supportsPierMcp: true,
    ...(supportedWireApis && { supportedWireApis }),
    async list() {
      return agent === 'codex' ? sessions : [];
    },
    lookup,
    async read(id) {
      return { session: await lookup(id), messages, access: { mode: 'reply' } };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };
}

let browser: Browser;

before(async () => {
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
});

after(async () => {
  await browser?.close();
});

async function newPage(
  viewport: { width: number; height: number },
  theme: 'light' | 'dark',
  mobile = false,
): Promise<Page> {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport,
    hasTouch: mobile,
  });
  await context.addInitScript((mode: string) => {
    localStorage.setItem('ai-pier.theme', mode);
  }, theme);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return page;
}

async function overflowPx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
}

test('Quick Config 0-plugin mode: desktop/mobile light & dark, new-session default switching persists, zero wireApi jargon, zero empty banner height', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-qc-zero-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const providerStore = new ProviderStore(dir, {});
    providerStore.upsert({
      id: 'gateway-alpha',
      label: 'Alpha 代理',
      wireApi: 'openai-responses',
      baseUrl: 'https://alpha.example.test/v1',
      apiKey: 'test-alpha-key',
    });
    providerStore.upsert({
      id: 'gateway-beta',
      label: 'Beta 代理',
      wireApi: 'anthropic-messages',
      baseUrl: 'https://beta.example.test/v1',
      apiKey: 'test-beta-key',
    });

    const service = new PierService(
      [
        { adapter: makeAdapter('codex', ['openai-responses']), label: 'Codex', source: 'qc-codex' },
        {
          adapter: makeAdapter('claude', ['anthropic-messages']),
          label: 'Claude Code',
          source: 'qc-claude',
        },
        { adapter: makeAdapter('local-cli'), label: 'Local CLI', source: 'qc-local' },
      ],
      () => true,
    );
    const journal = new SendJournal(dir);
    server = buildServer({
      service,
      journal,
      providers: providerStore,
      webRoot: resolve('apps/web/dist'),
      plugins: [],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const url = `${base}/#token=${encodeURIComponent(journal.token)}`;

    // 1. Desktop 1280x800 light: navigate via rail button, switch defaults, reload to prove persistence
    const desktopLight = await newPage({ width: 1280, height: 800 }, 'light');
    try {
      await desktopLight.goto(url);
      const navBtn = desktopLight.getByTestId('nav-quick-config-btn');
      await navBtn.waitFor();
      await navBtn.click();
      await desktopLight.getByTestId('quick-config-page').waitFor();
      await desktopLight.getByTestId('quick-config-runtime-codex').waitFor();
      await desktopLight.getByTestId('quick-config-native-only-local-cli').waitFor();

      // Empty banner slot must take 0px height and no visible border
      const bannerBox = await desktopLight
        .getByTestId('quick-config-banner-slot')
        .evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { height: rect.height, display: getComputedStyle(el).display };
        });
      assert.equal(bannerBox.height, 0, 'empty banner slot must not occupy vertical space');
      assert.equal(bannerBox.display, 'none');

      // Zero protocol jargon in visible page copy
      const pageText = await desktopLight.getByTestId('quick-config-page').innerText();
      assert.equal(
        pageText.includes('openai-responses'),
        false,
        'must not expose openai-responses',
      );
      assert.equal(
        pageText.includes('anthropic-messages'),
        false,
        'must not expose anthropic-messages',
      );
      assert.equal(pageText.includes('openai-chat'), false, 'must not expose openai-chat');

      // Switch Codex default to gateway-alpha and verify PUT + reload persistence
      const putReqPromise = desktopLight.waitForRequest(
        (req) =>
          req.method() === 'PUT' && req.url().includes('/api/providers/defaults/openai-responses'),
      );
      await desktopLight.getByTestId('quick-config-choice-codex-gateway-alpha').click();
      const putReq = await putReqPromise;
      assert.deepEqual(putReq.postDataJSON(), { providerId: 'gateway-alpha' });
      await desktopLight
        .locator(
          '[data-testid="quick-config-choice-codex-gateway-alpha"][aria-checked="true"]:not(:disabled)',
        )
        .waitFor();
      await desktopLight.waitForTimeout(200);

      assert.equal(await overflowPx(desktopLight), 0, 'desktop light overflow');
      await desktopLight.evaluate(() => document.fonts.ready);
      await desktopLight.screenshot({
        path: join(SCREENSHOT_DIR, 'v5-quick-config-desktop-light.png'),
      });

      // Reload and confirm gateway-alpha remains selected
      await desktopLight.reload();
      await desktopLight.getByTestId('quick-config-page').waitFor();
      await desktopLight
        .locator('[data-testid="quick-config-choice-codex-gateway-alpha"][aria-checked="true"]')
        .waitFor();

      // Switch back to Native and verify providerId: null
      const resetReqPromise = desktopLight.waitForRequest(
        (req) =>
          req.method() === 'PUT' && req.url().includes('/api/providers/defaults/openai-responses'),
      );
      await desktopLight.getByTestId('quick-config-choice-codex-native').click();
      const resetReq = await resetReqPromise;
      assert.deepEqual(resetReq.postDataJSON(), { providerId: null });
      await desktopLight
        .locator('[data-testid="quick-config-choice-codex-native"][aria-checked="true"]')
        .waitFor();
    } finally {
      await desktopLight.context().close();
    }

    // 2. Desktop 1280x800 dark screenshot
    const desktopDark = await newPage({ width: 1280, height: 800 }, 'dark');
    try {
      await desktopDark.goto(
        `${base}/?view=quick-config#token=${encodeURIComponent(journal.token)}`,
      );
      await desktopDark.getByTestId('quick-config-runtime-codex').waitFor();
      assert.equal(await overflowPx(desktopDark), 0, 'desktop dark overflow');
      await desktopDark.evaluate(() => document.fonts.ready);
      await desktopDark.screenshot({
        path: join(SCREENSHOT_DIR, 'v5-quick-config-desktop-dark.png'),
      });
    } finally {
      await desktopDark.context().close();
    }

    // 3. Mobile 390x844 light & dark: verify bottom tab bar is [会话, 常用, 更多]
    for (const theme of ['light', 'dark'] as const) {
      const mobile = await newPage({ width: 390, height: 844 }, theme, true);
      try {
        await mobile.goto(url);
        const tabbar = mobile.getByTestId('mobile-tabbar');
        await tabbar.waitFor();
        const labels = await tabbar.locator('.mobile-tab-label').allInnerTexts();
        assert.deepEqual(labels, ['会话', '常用', '更多']);

        await mobile.getByTestId('mobile-tab-quick-config').click();
        await mobile.getByTestId('quick-config-page').waitFor();
        await mobile.getByTestId('quick-config-runtime-codex').waitFor();
        assert.equal(await overflowPx(mobile), 0, `mobile ${theme} overflow`);
        await mobile.evaluate(() => document.fonts.ready);
        await mobile.screenshot({
          path: join(SCREENSHOT_DIR, `v5-quick-config-mobile-${theme}.png`),
        });
      } finally {
        await mobile.context().close();
      }
    }
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Quick Config generic plugin mode: quick-config.banner, order-sorted sections, collapse toggle, and openPluginSettings direct navigation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-qc-plugin-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const entryFile = join(dir, 'mock-qc-plugin.js');
    await writeFile(
      entryFile,
      `
      export function register(host) {
        const offBanner = host.registerSlot('quick-config.banner', (container, ctx) => {
          const box = document.createElement('div');
          box.setAttribute('data-testid', 'mock-qc-banner');
          box.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-radius:10px;border:1px solid var(--border-default);background:var(--bg-elevated);';
          const text = document.createElement('span');
          text.textContent = ctx.isEn ? 'Live plugin banner active' : '插件动态横幅已生效';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.setAttribute('data-testid', 'mock-qc-banner-open-settings');
          btn.textContent = ctx.isEn ? 'Open plugin settings' : '直达插件配置';
          btn.addEventListener('click', () => ctx.openPluginSettings('mock-qc-plugin'));
          box.append(text, btn);
          container.replaceChildren(box);
          return () => container.replaceChildren();
        });

        const offLater = host.registerQuickConfigSection({
          id: 'beta-section',
          title: { zh: '次高频插件开关', en: 'Secondary Plugin Toggle' },
          summary: { zh: '默认折叠的高频项', en: 'Collapsed by default' },
          icon: 'bell',
          order: 350,
          defaultCollapsed: true,
          mount(container) {
            const el = document.createElement('div');
            el.setAttribute('data-testid', 'mock-qc-beta-body');
            el.textContent = 'Beta controls mounted';
            container.replaceChildren(el);
            return () => container.replaceChildren();
          },
        });

        const offEarlier = host.registerQuickConfigSection({
          id: 'alpha-section',
          title: { zh: '核心插件快捷卡', en: 'Primary Plugin Quick Card' },
          summary: { zh: '应排在次高频项之前', en: 'Renders before secondary section' },
          icon: 'sliders',
          order: 200,
          onOpenFullSettings(ctx) {
            ctx.openPluginSettings('mock-qc-plugin');
          },
          mount(container) {
            const el = document.createElement('div');
            el.setAttribute('data-testid', 'mock-qc-alpha-body');
            el.textContent = 'Alpha controls mounted';
            container.replaceChildren(el);
            return () => container.replaceChildren();
          },
        });

        const offSettings = host.registerSlot('settings.plugin', (container) => {
          const panel = document.createElement('div');
          panel.setAttribute('data-testid', 'mock-qc-plugin-settings');
          panel.textContent = 'Mock Plugin Full Settings Panel';
          container.replaceChildren(panel);
          return () => container.replaceChildren();
        });

        return () => {
          offBanner();
          offLater();
          offEarlier();
          offSettings();
        };
      }
      `,
    );

    const providerStore = new ProviderStore(dir, {});
    const service = new PierService(
      [{ adapter: makeAdapter('codex', ['openai-responses']), label: 'Codex', source: 'qc-p' }],
      () => true,
    );
    const journal = new SendJournal(dir);
    server = buildServer({
      service,
      journal,
      providers: providerStore,
      webRoot: resolve('apps/web/dist'),
      plugins: [
        {
          id: 'mock-qc-plugin',
          name: 'Mock Quick Plugin',
          protocolVersion: 1,
          web: { entryFile },
        },
      ],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const page = await newPage({ width: 1280, height: 800 }, 'light');
    try {
      await page.goto(`${base}/?view=quick-config#token=${encodeURIComponent(journal.token)}`);
      await page.getByTestId('mock-qc-banner').waitFor();
      await page.getByTestId('mock-qc-alpha-body').waitFor();

      // Verify order sorting: alpha-section (order 200) renders before beta-section (order 350)
      const sectionOrder = await page
        .locator('[data-quick-config-section]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-quick-config-section')));
      assert.deepEqual(sectionOrder, ['alpha-section', 'beta-section']);

      // Beta section starts collapsed, expands on toggle click, and collapses again
      assert.equal(await page.getByTestId('mock-qc-beta-body').count(), 0);
      await page.getByTestId('quick-config-section-toggle-beta-section').click();
      await page.getByTestId('mock-qc-beta-body').waitFor();
      await page.getByTestId('quick-config-section-toggle-beta-section').click();
      assert.equal(await page.getByTestId('mock-qc-beta-body').count(), 0);

      // Clicking section's onOpenFullSettings jumps directly to mock-qc-plugin settings.plugin panel
      await page.getByTestId('quick-config-section-settings-alpha-section').click();
      await page.getByTestId('plugin-settings-panel').waitFor();
      assert.equal(
        await page.getByTestId('plugin-settings-panel').getAttribute('data-plugin-id'),
        'mock-qc-plugin',
      );
      await page.getByTestId('mock-qc-plugin-settings').waitFor();

      // Banner's openPluginSettings also jumps straight to the settings panel
      await page.getByTestId('nav-quick-config-btn').click();
      await page.getByTestId('mock-qc-banner-open-settings').click();
      await page.getByTestId('mock-qc-plugin-settings').waitFor();

      // Settings page Integrations group also offers a direct shortcut to mock-qc-plugin settings
      await page.goto(`${base}/?view=settings#token=${encodeURIComponent(journal.token)}`);
      await page.getByTestId('settings-plugin-shortcut-mock-qc-plugin').click();
      await page.getByTestId('mock-qc-plugin-settings').waitFor();
    } finally {
      await page.context().close();
    }
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
