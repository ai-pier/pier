import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession, ReplyModels } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { pickPierSelectOption, readPierSelectValue } from './helpers/pier-select.ts';

const SCREENSHOT_DIR = process.env.QUICK_CONFIG_SCREENSHOT_DIR || resolve('dist/quick-config-qa');
const STRESS_SHOT_DIR = process.env.PIER_QC_SHOT_DIR || join(tmpdir(), 'pier-qc-shots');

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
  models?: ReplyModels,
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
    ...(models && {
      async createModels() {
        return models;
      },
    }),
  };
}

let browser: Browser;

before(async () => {
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await mkdir(STRESS_SHOT_DIR, { recursive: true });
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
    colorScheme: theme,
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

async function assertCardHeaderNoWrap(card: Locator, label: string): Promise<void> {
  const metrics = await card.evaluate((el) => {
    const head = el.querySelector('.quick-config-card-head');
    const titleRow = head?.querySelector('.quick-config-card-title-row');
    const actions = head?.querySelector('.quick-config-card-actions');
    if (!head || !titleRow || !actions) return null;
    const headRect = head.getBoundingClientRect();
    const titleRect = titleRow.getBoundingClientRect();
    const actionsRect = actions.getBoundingClientRect();
    const actionBtn = actions.querySelector<HTMLElement>('.quick-config-action-btn');
    const actionBtnRect = actionBtn?.getBoundingClientRect();
    return {
      headRight: headRect.right,
      titleTop: titleRect.top,
      titleBottom: titleRect.bottom,
      titleRight: titleRect.right,
      actionsLeft: actionsRect.left,
      actionsRight: actionsRect.right,
      actionsTop: actionsRect.top,
      actionsBottom: actionsRect.bottom,
      actionBtnHeight: actionBtnRect?.height ?? 0,
    };
  });
  assert.ok(metrics, `${label}: missing card header elements`);
  assert.ok(
    metrics.actionsLeft >= metrics.titleRight - 1,
    `${label}: actions wrapped under title row (${JSON.stringify(metrics)})`,
  );
  assert.ok(
    metrics.actionsRight <= metrics.headRight + 1,
    `${label}: actions overflowed card header (${JSON.stringify(metrics)})`,
  );
  if (metrics.actionBtnHeight > 0) {
    assert.ok(
      metrics.actionBtnHeight <= 36,
      `${label}: header action button wrapped multi-line (${metrics.actionBtnHeight}px)`,
    );
  }
}

test('Quick Config 0-plugin mode: hides native-only rows, PierSelect persists gateway switch, zero wireApi jargon, zero empty banner height', async () => {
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

    // 1. Desktop 1280x800 light: navigate via rail button, switch defaults via PierSelect, reload to prove persistence
    const desktopLight = await newPage({ width: 1280, height: 800 }, 'light');
    try {
      await desktopLight.goto(url);
      const navBtn = desktopLight.getByTestId('nav-quick-config-btn');
      await navBtn.waitFor();
      await navBtn.click();
      await desktopLight.getByTestId('quick-config-page').waitFor();
      await desktopLight.getByTestId('quick-config-runtime-codex').waitFor();
      await desktopLight.getByTestId('quick-config-runtime-claude').waitFor();

      // Native-only runtime is hidden from rows and summarized at card bottom
      assert.equal(await desktopLight.getByTestId('quick-config-runtime-local-cli').count(), 0);
      assert.equal(
        await desktopLight.locator('[data-testid^="quick-config-native-only-"]').count(),
        1,
      );
      assert.equal(
        (await desktopLight.getByTestId('quick-config-native-only-summary').innerText()).trim(),
        '其余 1 个运行时仅支持原生通道',
      );
      assert.equal(
        await desktopLight.locator('select').count(),
        0,
        'must not render native <select>',
      );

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

      // Switch Codex default to gateway-alpha via PierSelect and verify PUT + reload persistence
      const codexSelect = desktopLight.getByTestId('quick-config-select-codex');
      assert.equal(await readPierSelectValue(codexSelect), 'native');

      const putReqPromise = desktopLight.waitForRequest(
        (req) =>
          req.method() === 'PUT' && req.url().includes('/api/providers/defaults/openai-responses'),
      );
      await pickPierSelectOption(desktopLight, codexSelect, 'gateway-alpha');
      const putReq = await putReqPromise;
      assert.deepEqual(putReq.postDataJSON(), { providerId: 'gateway-alpha' });
      await desktopLight
        .locator(
          '[data-testid="quick-config-select-codex"][data-value="gateway-alpha"]:not(:disabled)',
        )
        .waitFor();
      await desktopLight.waitForTimeout(150);

      assert.equal(await overflowPx(desktopLight), 0, 'desktop light overflow');
      await desktopLight.evaluate(() => document.fonts.ready);
      await desktopLight.screenshot({
        path: join(SCREENSHOT_DIR, 'v5-quick-config-desktop-light.png'),
      });

      // Reload and confirm gateway-alpha remains selected
      await desktopLight.reload();
      await desktopLight.getByTestId('quick-config-page').waitFor();
      await desktopLight
        .locator('[data-testid="quick-config-select-codex"][data-value="gateway-alpha"]')
        .waitFor();

      // Switch back to Native and verify providerId: null
      const resetReqPromise = desktopLight.waitForRequest(
        (req) =>
          req.method() === 'PUT' && req.url().includes('/api/providers/defaults/openai-responses'),
      );
      await pickPierSelectOption(desktopLight, codexSelect, 'native');
      const resetReq = await resetReqPromise;
      assert.deepEqual(resetReq.postDataJSON(), { providerId: null });
      await desktopLight
        .locator('[data-testid="quick-config-select-codex"][data-value="native"]:not(:disabled)')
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

test('Quick Config generic plugin mode: plugin sections render above defaults, all-native state shows compact line, order/collapse/settings work', async () => {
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
      await page.getByTestId('quick-config-all-native-status').waitFor();

      assert.equal(
        (await page.getByTestId('quick-config-all-native-status').innerText()).trim(),
        '当前所有已检出运行时均使用原生通道',
      );
      await page.getByTestId('quick-config-manage-providers').waitFor();

      // Plugin sections appear above New Session Defaults
      const alphaTop = await page
        .getByTestId('quick-config-section-mock-qc-plugin-alpha-section')
        .evaluate((el) => el.getBoundingClientRect().top);
      const defaultsTop = await page
        .getByTestId('quick-config-new-session-defaults')
        .evaluate((el) => el.getBoundingClientRect().top);
      assert.ok(
        alphaTop < defaultsTop,
        `expected plugin section (${alphaTop}) above defaults (${defaultsTop})`,
      );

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

test('Quick Config stress 4-quadrant QA: Matters top-first, 3 switchable x 5 long gateways + 4 native-only, 6 real Chromium screenshots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-qc-stress-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const providerStore = new ProviderStore(dir, {});
    const openaiGateways = [
      ['oa-enterprise-flash', 'DeepSeek V4.1 Flash × Codex Responses Gateway Enterprise'],
      ['oa-primary-pool', 'Cloud Proxy Gateway · Primary Production Pool'],
      ['oa-backup-relay', 'Backup Workspace Relay · High-Throughput Channel'],
      ['oa-edge-mesh', 'Edge Inference Mesh · Multi-Region Low-Latency Route'],
      ['oa-sandbox-pool', 'Dedicated Sandbox Cluster · Overflow Capacity Pool'],
    ] as const;
    const anthropicGateways = [
      ['an-enterprise-relay', 'Anthropic Enterprise Relay · Primary Production Pool'],
      ['an-secondary-pool', 'Cloud Proxy Gateway · Secondary High-Throughput Channel'],
      ['an-bridge-mesh', 'Multi-Region Workspace Bridge · Low-Latency Cluster'],
      ['an-coding-route', 'Dedicated Coding Mesh · Long-Context Enterprise Route'],
      ['an-backup-relay', 'Backup Workspace Relay · Overflow Capacity Channel'],
    ] as const;
    const chatGateways = [
      ['ch-global-prod', 'Global Chat Completions Gateway · Production Pool'],
      ['ch-fast-stream', 'Cloud Proxy Gateway · Ultra-Fast Streaming Channel'],
      ['ch-backup-mesh', 'Backup Workspace Relay · Cross-Region Mesh Route'],
      ['ch-enterprise-hub', 'Enterprise Inference Hub · High-Throughput Pool'],
      ['ch-eval-cluster', 'Dedicated Evaluation Cluster · Isolated Route'],
    ] as const;

    for (const [id, label] of openaiGateways) {
      providerStore.upsert({
        id,
        label,
        wireApi: 'openai-responses',
        baseUrl: `https://${id}.example.test/v1`,
        apiKey: `key-${id}`,
      });
    }
    for (const [id, label] of anthropicGateways) {
      providerStore.upsert({
        id,
        label,
        wireApi: 'anthropic-messages',
        baseUrl: `https://${id}.example.test/v1`,
        apiKey: `key-${id}`,
      });
    }
    for (const [id, label] of chatGateways) {
      providerStore.upsert({
        id,
        label,
        wireApi: 'openai-chat',
        baseUrl: `https://${id}.example.test/v1`,
        apiKey: `key-${id}`,
      });
    }
    providerStore.setDefault('oa-enterprise-flash');

    const basicModels: ReplyModels = {
      controls: { model: true, effort: true },
      models: [
        {
          id: 'default-pro',
          name: 'Default Pro',
          isDefault: true,
          acceptsImages: true,
          efforts: [{ id: 'high', description: '高' }],
        },
      ],
    };

    const service = new PierService(
      [
        {
          adapter: makeAdapter('codex', ['openai-responses'], basicModels),
          label: 'Codex',
          source: 'stress-codex',
        },
        {
          adapter: makeAdapter('claude', ['anthropic-messages'], basicModels),
          label: 'Claude Code',
          source: 'stress-claude',
        },
        {
          adapter: makeAdapter('gemini', ['openai-chat'], basicModels),
          label: 'Gemini CLI',
          source: 'stress-gemini',
        },
        { adapter: makeAdapter('opencode'), label: 'OpenCode', source: 'stress-opencode' },
        { adapter: makeAdapter('aider'), label: 'Aider CLI', source: 'stress-aider' },
        { adapter: makeAdapter('goose'), label: 'Goose', source: 'stress-goose' },
        { adapter: makeAdapter('local-cli'), label: 'Local CLI', source: 'stress-local' },
      ],
      () => true,
    );

    const journal = new SendJournal(dir);
    server = buildServer({
      service,
      journal,
      providers: providerStore,
      webRoot: resolve('apps/web/dist'),
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const url = `${base}/?view=quick-config#token=${encodeURIComponent(journal.token)}`;

    const verifyStressInvariants = async (page: Page, label: string) => {
      const collabCard = page.getByTestId('quick-config-section-matters-collaboration-recipes');
      const defaultsCard = page.getByTestId('quick-config-new-session-defaults');
      await collabCard.waitFor();
      await defaultsCard.waitFor();
      await page.getByTestId('collaboration-recipes-section').waitFor();
      await page.getByTestId('quick-config-runtime-codex').waitFor();

      // Collaboration section must appear above New Session Defaults
      const [collabTop, defaultsTop] = await Promise.all([
        collabCard.evaluate((el) => el.getBoundingClientRect().top),
        defaultsCard.evaluate((el) => el.getBoundingClientRect().top),
      ]);
      assert.ok(
        collabTop < defaultsTop,
        `${label}: expected collaboration card (${collabTop}) above defaults card (${defaultsTop})`,
      );

      // 4 native-only runtimes take 0 rows and are summarized in one bottom line
      const rowAgents = await page
        .locator('[data-testid^="quick-config-runtime-"]')
        .evaluateAll((els) =>
          els
            .map((el) => el.getAttribute('data-testid'))
            .filter(
              (id): id is string =>
                Boolean(id) &&
                id !== 'quick-config-runtime-list' &&
                id !== 'quick-config-runtime-expand-toggle',
            ),
        );
      assert.deepEqual(rowAgents, [
        'quick-config-runtime-codex',
        'quick-config-runtime-claude',
        'quick-config-runtime-gemini',
      ]);
      assert.equal(
        (await page.getByTestId('quick-config-native-only-summary').innerText()).trim(),
        '其余 4 个运行时仅支持原生通道',
      );
      assert.equal(
        (await page.getByTestId('quick-config-defaults-footnote').innerText()).trim(),
        '仅影响 AI Pier 新建会话，不改动老会话与本机终端配置',
      );

      // Every runtime row stays compact single-row (<= 56px)
      const rowHeights = await page
        .locator('.quick-config-runtime-row')
        .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
      assert.equal(rowHeights.length, 3);
      for (const h of rowHeights) {
        assert.ok(h <= 56, `${label}: runtime row height ${h}px exceeds 56px`);
      }

      await assertCardHeaderNoWrap(collabCard, `${label} collab-header`);
      await assertCardHeaderNoWrap(defaultsCard, `${label} defaults-header`);
      assert.equal(await page.locator('select').count(), 0, `${label}: zero native <select>`);
      assert.equal(await overflowPx(page), 0, `${label}: zero horizontal overflow`);
    };

    // 1. Mobile 390x844 Light & Dark: first screen + bottom sheet open (4 shots)
    for (const theme of ['light', 'dark'] as const) {
      const mobile = await newPage({ width: 390, height: 844 }, theme, true);
      const errors: string[] = [];
      mobile.on('pageerror', (err) => errors.push(err.message));
      mobile.on('console', (msg) => {
        if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
          errors.push(msg.text());
        }
      });
      try {
        await mobile.goto(url);
        await verifyStressInvariants(mobile, `mobile-${theme}`);
        await mobile.evaluate(() => document.fonts.ready);
        await mobile.screenshot({
          path: join(STRESS_SHOT_DIR, `qc-mobile-390-${theme}-first-screen.png`),
          animations: 'disabled',
        });

        // Open PierSelect bottom sheet for Codex (5 long gateways + Native)
        const codexSelect = mobile.getByTestId('quick-config-select-codex');
        await codexSelect.scrollIntoViewIfNeeded();
        await codexSelect.click();
        const sheet = mobile.getByTestId('quick-config-select-codex-sheet');
        await sheet.waitFor({ state: 'visible' });
        assert.equal(await sheet.locator('[role="option"]').count(), 6);
        assert.equal(await overflowPx(mobile), 0, `mobile-${theme}-sheet overflow`);
        await mobile.evaluate(() => document.fonts.ready);
        await mobile.screenshot({
          path: join(STRESS_SHOT_DIR, `qc-mobile-390-${theme}-sheet-open.png`),
          animations: 'disabled',
        });

        await sheet.getByTestId('pier-select-sheet-close').click();
        await sheet.waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
      } finally {
        await mobile.context().close();
      }
    }

    // 2. Desktop 1280x800 Light: first screen + dropdown open
    const desktopLight = await newPage({ width: 1280, height: 800 }, 'light');
    try {
      await desktopLight.goto(url);
      await verifyStressInvariants(desktopLight, 'desktop-light');
      const codexSelect = desktopLight.getByTestId('quick-config-select-codex');
      await codexSelect.click();
      const popover = desktopLight.getByTestId('quick-config-select-codex-popover');
      await popover.waitFor({ state: 'visible' });
      assert.equal(await popover.locator('[role="option"]').count(), 6);
      assert.equal(await overflowPx(desktopLight), 0, 'desktop-light dropdown overflow');
      await desktopLight.evaluate(() => document.fonts.ready);
      await desktopLight.screenshot({
        path: join(STRESS_SHOT_DIR, 'qc-desktop-1280-light-dropdown.png'),
        animations: 'disabled',
      });
    } finally {
      await desktopLight.context().close();
    }

    // 3. Desktop 1280x800 Dark: first screen
    const desktopDark = await newPage({ width: 1280, height: 800 }, 'dark');
    try {
      await desktopDark.goto(url);
      await verifyStressInvariants(desktopDark, 'desktop-dark');
      await desktopDark.evaluate(() => document.fonts.ready);
      await desktopDark.screenshot({
        path: join(STRESS_SHOT_DIR, 'qc-desktop-1280-dark-first-screen.png'),
        animations: 'disabled',
      });
    } finally {
      await desktopDark.context().close();
    }
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Quick Config >4 switchable runtimes: stably promotes active proxy rows first, collapses to 4 rows, and expands/collapses cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-qc-collapse-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const providerStore = new ProviderStore(dir, {});
    providerStore.upsert({
      id: 'gw-responses',
      label: 'Responses Gateway',
      wireApi: 'openai-responses',
      baseUrl: 'https://resp.example.test/v1',
      apiKey: 'test-key-1',
    });
    providerStore.upsert({
      id: 'gw-anthropic-active',
      label: 'Anthropic Active Gateway',
      wireApi: 'anthropic-messages',
      baseUrl: 'https://anth.example.test/v1',
      apiKey: 'test-key-2',
    });
    // Only the 5th registered runtime uses anthropic-messages so it should be promoted to row 1
    providerStore.setDefault('gw-anthropic-active');

    const service = new PierService(
      [
        {
          adapter: makeAdapter('rt-alpha', ['openai-responses']),
          label: 'Alpha Runtime',
          source: 'c-1',
        },
        {
          adapter: makeAdapter('rt-beta', ['openai-responses']),
          label: 'Beta Runtime',
          source: 'c-2',
        },
        {
          adapter: makeAdapter('rt-gamma', ['openai-responses']),
          label: 'Gamma Runtime',
          source: 'c-3',
        },
        {
          adapter: makeAdapter('rt-delta', ['openai-responses']),
          label: 'Delta Runtime',
          source: 'c-4',
        },
        {
          adapter: makeAdapter('rt-epsilon', ['anthropic-messages']),
          label: 'Epsilon Runtime',
          source: 'c-5',
        },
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

    const page = await newPage({ width: 390, height: 844 }, 'light', true);
    try {
      await page.goto(`${base}/?view=quick-config#token=${encodeURIComponent(journal.token)}`);
      await page.getByTestId('quick-config-runtime-rt-epsilon').waitFor();

      const readVisibleRowAgents = () =>
        page
          .locator('.quick-config-runtime-row')
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));

      // Default collapsed to 4 rows with active non-native runtime promoted to top
      assert.deepEqual(await readVisibleRowAgents(), [
        'quick-config-runtime-rt-epsilon',
        'quick-config-runtime-rt-alpha',
        'quick-config-runtime-rt-beta',
        'quick-config-runtime-rt-gamma',
      ]);
      const toggleBtn = page.getByTestId('quick-config-runtime-expand-toggle');
      assert.equal((await toggleBtn.innerText()).trim(), '展开更多 (1) ▾');

      // Expand reveals the 5th runtime
      await toggleBtn.click();
      assert.deepEqual(await readVisibleRowAgents(), [
        'quick-config-runtime-rt-epsilon',
        'quick-config-runtime-rt-alpha',
        'quick-config-runtime-rt-beta',
        'quick-config-runtime-rt-gamma',
        'quick-config-runtime-rt-delta',
      ]);
      assert.equal((await toggleBtn.innerText()).trim(), '收起 ▴');

      // Collapse returns to 4 rows
      await toggleBtn.click();
      assert.equal((await readVisibleRowAgents()).length, 4);
      assert.equal((await toggleBtn.innerText()).trim(), '展开更多 (1) ▾');
    } finally {
      await page.context().close();
    }
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
