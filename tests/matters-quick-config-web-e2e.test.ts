import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession, ReplyModels } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const SCREENSHOT_DIR =
  process.env.MATTERS_QC_SCREENSHOT_DIR || resolve('dist/matters-quick-config-qa');

const sessions: NativeSession[] = [
  {
    nativeId: 'mqc-session-1',
    title: '协作方案验收会话',
    cwd: join(tmpdir(), 'mqc-workspace'),
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  },
];

const messages: Message[] = [
  { id: 'm1', role: 'user', text: '测试 2 档协作方案' },
  { id: 'm2', role: 'assistant', text: '已就绪。' },
];

function makeAdapter(
  agent: string,
  models: ReplyModels,
  supportedWireApis?: readonly ('openai-responses' | 'anthropic-messages')[],
): Adapter {
  const lookup = async (id: string) => {
    const record = sessions.find((s) => s.nativeId === id);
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
    async createModels() {
      return models;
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

test('Scenario A (Matters only, 0 provider extensions, 0 footer slots): hides quick groups & footer slot, supports 2-tier create, apply, undo and 10-role drawer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-qc-only-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const providerStore = new ProviderStore(dir, {});
    const service = new PierService(
      [
        {
          adapter: makeAdapter(
            'codex',
            {
              controls: { model: true, effort: true },
              models: [
                {
                  id: 'codex-pro',
                  name: 'Codex Pro',
                  isDefault: true,
                  acceptsImages: true,
                  efforts: [{ id: 'high', description: '高' }],
                },
              ],
            },
            ['openai-responses'],
          ),
          label: 'Codex',
          source: 'mqc-codex',
        },
        {
          adapter: makeAdapter(
            'claude',
            {
              controls: { model: true, effort: true },
              models: [
                {
                  id: 'claude-dev',
                  name: 'Claude Dev',
                  isDefault: true,
                  acceptsImages: true,
                  efforts: [{ id: 'medium', description: '中' }],
                },
              ],
            },
            ['anthropic-messages'],
          ),
          label: 'Claude Code',
          source: 'mqc-claude',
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
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const url = `${base}/?view=quick-config#token=${encodeURIComponent(journal.token)}`;

    // 1. Desktop 1280x800 light: verify co-existence, empty hides, create/apply/undo & 10-role drawer
    const desktop = await newPage({ width: 1280, height: 800 }, 'light');
    const pageErrors: string[] = [];
    desktop.on('pageerror', (err) => pageErrors.push(err.message));
    try {
      await desktop.goto(url);
      await desktop.getByTestId('quick-config-new-session-defaults').waitFor();
      await desktop.getByTestId('quick-config-section-matters-collaboration-recipes').waitFor();
      await desktop.getByTestId('collaboration-recipes-section').waitFor();
      await desktop.getByTestId('cr-active-hero').waitFor();

      // Dynamic provider quick groups MUST NOT render when 0 extensions exist
      assert.equal(await desktop.getByTestId('cr-provider-groups').count(), 0);

      // Footer slot MUST be :empty with display: none and 0px height
      const footerSlotBox = await desktop
        .getByTestId('collaboration-recipe-footer-slot')
        .evaluate((el) => ({
          height: el.getBoundingClientRect().height,
          display: getComputedStyle(el).display,
          childCount: el.childElementCount,
        }));
      assert.equal(footerSlotBox.childCount, 0);
      assert.equal(footerSlotBox.height, 0);
      assert.equal(footerSlotBox.display, 'none');

      // Create a 2-tier custom recipe via modal
      await desktop.getByTestId('cr-new-recipe-btn').click();
      await desktop.getByTestId('cr-recipe-editor').waitFor();
      await desktop.getByTestId('cr-editor-name').fill('纯原生省心版');
      await desktop.getByTestId('cr-editor-desc').fill('主控 Codex · 干活 Claude');

      // Pick Lead runtime (defaults to first available runtime on first click)
      await desktop.getByTestId('cr-editor-picker-lead').click();
      await desktop.getByTestId('cr-editor-picker-lead-clear').waitFor();

      // Pick Worker runtime and switch to Claude Code
      await desktop.getByTestId('cr-editor-picker-worker').click();
      await desktop.getByTestId('cr-editor-picker-worker-clear').waitFor();
      await desktop.getByTestId('cr-editor-picker-worker').click();
      const execPanel = desktop.getByTestId('execution-panel');
      await execPanel.waitFor();
      await execPanel.getByTestId('exec-runtime-claude').click();
      await desktop.keyboard.press('Escape');

      await desktop.getByTestId('cr-editor-submit').click();
      await desktop.getByTestId('cr-recipe-editor').waitFor({ state: 'detached' });

      const customCard = desktop.locator('[data-recipe-id^="custom:"]').first();
      await customCard.waitFor();
      const customId = (await customCard.getAttribute('data-recipe-id'))!;
      assert.match(await customCard.innerText(), /纯原生省心版/);

      // One-click apply ("设为默认")
      await desktop.getByTestId(`cr-recipe-apply-${customId}`).click();
      await desktop
        .getByTestId(`cr-recipe-status-${customId}`)
        .filter({ hasText: '主力' })
        .waitFor();
      assert.equal(await desktop.getByTestId('cr-active-title').innerText(), '纯原生省心版');
      assert.match(await desktop.getByTestId('cr-active-badge').innerText(), /生效中/);

      // Undo button appears and restores automatic routing
      await desktop.getByTestId('cr-undo-btn').click();
      await desktop.getByTestId('cr-active-title').filter({ hasText: '默认自动路由' }).waitFor();

      // Expand 10-role fine-tuning drawer
      await desktop.getByTestId('cr-role-adjustments-toggle').click();
      await desktop.getByTestId('cr-roles-drawer').waitFor();
      await desktop.getByTestId('cr-role-row-coordinator').waitFor();
      assert.equal(await desktop.locator('[data-testid^="cr-role-row-"]').count(), 10);
      await desktop.getByTestId('cr-role-adjustments-toggle').click();
      assert.equal(await desktop.getByTestId('cr-roles-drawer').count(), 0);

      // Re-apply custom recipe so mobile screenshot shows active 2-tier state cleanly
      await desktop.getByTestId(`cr-recipe-apply-${customId}`).click();
      await desktop.getByTestId(`cr-recipe-status-${customId}`).waitFor();
      assert.equal(await overflowPx(desktop), 0, 'desktop overflow');
      assert.deepEqual(pageErrors, []);
    } finally {
      await desktop.context().close();
    }

    // 2. Mobile 390x844 light screenshot (Scenario A)
    const mobile = await newPage({ width: 390, height: 844 }, 'light', true);
    try {
      await mobile.goto(url);
      await mobile.getByTestId('cr-active-hero').waitFor();
      assert.equal(await mobile.getByTestId('cr-provider-groups').count(), 0);
      await mobile
        .getByTestId('quick-config-section-matters-collaboration-recipes')
        .scrollIntoViewIfNeeded();
      assert.equal(await overflowPx(mobile), 0, 'mobile light overflow');
      await mobile.evaluate(() => document.fonts.ready);
      await mobile.screenshot({
        path: join(SCREENSHOT_DIR, 'v5-matters-only-mobile-light.png'),
      });
    } finally {
      await mobile.context().close();
    }
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Scenario B (Matters + mock ProviderExtension + mock footer slot): quick groups, quota pill, settings shortcut, linked backup tag & delete confirmation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-qc-provider-'));
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const mockPluginEntry = join(dir, 'mock-provider-slot-plugin.js');
    await writeFile(
      mockPluginEntry,
      `
      export function register(host) {
        let linkedId = '';
        const offFooter = host.registerSlot('collaboration-recipe.footer', (container, initialCtx) => {
          let ctx = initialCtx;
          const bar = document.createElement('div');
          bar.setAttribute('data-testid', 'mock-footer-link-bar');
          bar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:12.5px;';

          const left = document.createElement('div');
          left.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;';
          const badge = document.createElement('span');
          badge.style.cssText = 'padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--tone-attention-bg);border:1px solid var(--tone-attention-border);color:var(--tone-attention);';
          badge.textContent = '↳ 关联替补方案';

          const select = document.createElement('select');
          select.setAttribute('data-testid', 'mock-footer-backup-select');
          select.style.cssText = 'padding:4px 8px;border-radius:7px;border:1px solid var(--border-default);background:var(--bg-elevated);color:var(--ink-primary);font:inherit;font-size:12px;';

          const hint = document.createElement('span');
          hint.style.cssText = 'color:var(--ink-muted);font-size:11.5px;';
          hint.textContent = '主控或干活耗尽时按档自动顶班';

          left.append(badge, select);
          bar.append(left, hint);
          container.replaceChildren(bar);

          function syncOptions(nextCtx) {
            ctx = nextCtx;
            const payload = ctx.payload || {};
            const prev = linkedId;
            select.replaceChildren();
            const noneOpt = document.createElement('option');
            noneOpt.value = '';
            noneOpt.textContent = '未关联';
            select.append(noneOpt);
            for (const r of payload.recipes || []) {
              if (r.id === payload.activeRecipeId) continue;
              const opt = document.createElement('option');
              opt.value = r.id;
              opt.textContent = r.name;
              select.append(opt);
            }
            if (prev && [...select.options].some((o) => o.value === prev)) {
              select.value = prev;
            } else {
              select.value = '';
            }
          }

          select.addEventListener('change', () => {
            linkedId = select.value;
            ctx.payload?.onLinkedRecipeChange?.(linkedId || undefined);
          });

          syncOptions(initialCtx);
          return {
            update(nextCtx) {
              syncOptions(nextCtx);
            },
            dispose() {
              container.replaceChildren();
            },
          };
        });

        const offSettings = host.registerSlot('settings.plugin', (container) => {
          const panel = document.createElement('div');
          panel.setAttribute('data-testid', 'mock-provider-settings-panel');
          panel.textContent = 'Mock Gateway Provider Settings';
          container.replaceChildren(panel);
          return () => container.replaceChildren();
        });

        return () => {
          offFooter();
          offSettings();
        };
      }
      `,
    );

    const providerStore = new ProviderStore(dir, {});
    providerStore.registerDynamicExtension('demo-fast', {
      providers: [
        {
          id: 'demo-gw',
          label: '演示高速网关',
          wireApi: 'openai-responses',
          baseUrl: 'https://demo-gw.example.test/v1',
          defaultModel: 'gw-coder-v2',
          models: ['gw-pro-v2', 'gw-coder-v2'],
          listModels: async () => [
            { id: 'gw-pro-v2', name: 'GW Pro v2', acceptsImages: true },
            { id: 'gw-coder-v2', name: 'GW Coder v2', acceptsImages: true },
          ],
        },
        {
          id: 'demo-anthropic',
          label: '演示高速网关',
          wireApi: 'anthropic-messages',
          baseUrl: 'https://demo-gw.example.test/anthropic',
          defaultModel: 'gw-fast-v2',
          models: ['gw-fast-v2'],
          listModels: async () => [{ id: 'gw-fast-v2', name: 'GW Fast v2', acceptsImages: true }],
        },
      ],
      quickConfig: {
        label: { zh: '高速云通道', en: 'Fast Cloud Gateway' },
        settingsPluginId: 'mock-provider-plugin',
        readQuotaSummary: () => ({
          label: { zh: '剩 $1,280.5', en: '$1,280.5 left' },
          tone: 'normal',
        }),
        recommendedRecipes: [
          {
            id: 'hybrid',
            name: { zh: '本机原生主控 + 高速通道干活', en: 'Native Lead + Cloud Worker' },
            order: 1,
            lead: { useLocalNativeLead: true },
            worker: { agent: 'codex', provider: 'demo-gw', model: 'gw-coder-v2' },
          },
          {
            id: 'full-cloud',
            name: { zh: '全走高速通道（主力）', en: 'Full Cloud Gateway' },
            order: 2,
            lead: { agent: 'codex', provider: 'demo-gw', model: 'gw-pro-v2' },
            worker: { agent: 'claude', provider: 'demo-anthropic', model: 'gw-fast-v2' },
          },
        ],
      },
    });

    const service = new PierService(
      [
        {
          adapter: makeAdapter('local-lead', {
            controls: { model: true, effort: true },
            models: [
              {
                id: 'native-lead-pro',
                name: 'Native Lead Pro',
                isDefault: true,
                acceptsImages: true,
                efforts: [],
              },
            ],
          }),
          label: 'Local Lead CLI',
          source: 'mqc-lead',
        },
        {
          adapter: makeAdapter(
            'codex',
            {
              controls: { model: true, effort: true },
              models: [
                {
                  id: 'codex-native-v1',
                  name: 'Codex Native v1',
                  isDefault: true,
                  acceptsImages: true,
                  efforts: [],
                },
              ],
            },
            ['openai-responses'],
          ),
          label: 'Codex',
          source: 'mqc-codex',
        },
        {
          adapter: makeAdapter(
            'claude',
            {
              controls: { model: true, effort: true },
              models: [
                {
                  id: 'claude-native-v1',
                  name: 'Claude Native v1',
                  isDefault: true,
                  acceptsImages: true,
                  efforts: [],
                },
              ],
            },
            ['anthropic-messages'],
          ),
          label: 'Claude Code',
          source: 'mqc-claude',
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
      plugins: [
        createMattersPlugin(),
        {
          id: 'mock-provider-plugin',
          name: 'Mock Provider Plugin',
          protocolVersion: 1,
          web: { entryFile: mockPluginEntry },
        },
      ],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const url = `${base}/?view=quick-config#token=${encodeURIComponent(journal.token)}`;

    // 1. Desktop 1280x800 dark: verify dynamic provider group, quota pill, apply, footer slot link, warning & settings jump
    const desktopDark = await newPage({ width: 1280, height: 800 }, 'dark');
    const pageErrors: string[] = [];
    desktopDark.on('pageerror', (err) => pageErrors.push(err.message));
    try {
      await desktopDark.goto(url);
      await desktopDark.getByTestId('cr-provider-group-demo-fast').waitFor();
      assert.match(
        await desktopDark.getByTestId('cr-provider-quota-demo-fast').innerText(),
        /剩 \$1,280\.5/,
      );
      await desktopDark.getByTestId('mock-footer-link-bar').waitFor();

      // Apply recommended hybrid recipe
      await desktopDark.getByTestId('cr-recipe-apply-ext:demo-fast:hybrid').click();
      await desktopDark
        .getByTestId('cr-recipe-status-ext:demo-fast:hybrid')
        .filter({ hasText: '主力' })
        .waitFor();
      assert.equal(
        await desktopDark.getByTestId('cr-active-title').innerText(),
        '本机原生主控 + 高速通道干活',
      );
      assert.match(
        await desktopDark.getByTestId('cr-active-lead-row').innerText(),
        /Local Lead CLI[\s\S]*原生/,
      );

      // Create a custom recipe so we can test linked-backup delete warning
      await desktopDark.getByTestId('cr-new-recipe-btn').click();
      await desktopDark.getByTestId('cr-editor-name').fill('纯原生省心版');
      await desktopDark.getByTestId('cr-editor-picker-lead').click();
      await desktopDark.getByTestId('cr-editor-picker-worker').click();
      await desktopDark.getByTestId('cr-editor-submit').click();
      await desktopDark.getByTestId('cr-recipe-editor').waitFor({ state: 'detached' });

      const customCard = desktopDark.locator('[data-recipe-id^="custom:"]').first();
      await customCard.waitFor();
      const customId = (await customCard.getAttribute('data-recipe-id'))!;

      // Link recommended full-cloud recipe as backup first, capture desktop dark screenshot
      await desktopDark
        .getByTestId('mock-footer-backup-select')
        .selectOption('ext:demo-fast:full-cloud');
      await desktopDark
        .getByTestId('cr-recipe-status-ext:demo-fast:full-cloud')
        .filter({ hasText: '已设为替补' })
        .waitFor();

      assert.equal(await overflowPx(desktopDark), 0, 'desktop dark overflow');
      await desktopDark.evaluate(() => document.fonts.ready);
      await desktopDark.screenshot({
        path: join(SCREENSHOT_DIR, 'v5-matters-provider-desktop-dark.png'),
        fullPage: true,
      });

      // Now link the custom recipe as backup and verify delete triggers linked-backup confirmation warning
      await desktopDark.getByTestId('mock-footer-backup-select').selectOption(customId);
      await desktopDark
        .getByTestId(`cr-recipe-status-${customId}`)
        .filter({ hasText: '已设为替补' })
        .waitFor();

      await desktopDark.getByTestId(`cr-recipe-delete-${customId}`).click();
      const confirmDialog = desktopDark.getByTestId('cr-confirm-dialog');
      await confirmDialog.waitFor();
      assert.equal(await confirmDialog.getAttribute('role'), 'alertdialog');
      assert.match(await confirmDialog.innerText(), /已被关联为替补方案/);
      await desktopDark.getByTestId('cr-confirm-cancel').click();
      await confirmDialog.waitFor({ state: 'detached' });
      assert.equal(await desktopDark.locator(`[data-recipe-id="${customId}"]`).count(), 1);

      // Click "通道配置 ⚙" and verify direct navigation to mock provider settings.plugin panel
      await desktopDark.getByTestId('cr-provider-settings-demo-fast').click();
      await desktopDark.getByTestId('plugin-settings-panel').waitFor();
      assert.equal(
        await desktopDark.getByTestId('plugin-settings-panel').getAttribute('data-plugin-id'),
        'mock-provider-plugin',
      );
      await desktopDark.getByTestId('mock-provider-settings-panel').waitFor();
      assert.deepEqual(pageErrors, []);
    } finally {
      await desktopDark.context().close();
    }

    // 2. Desktop 1280x800 light screenshot (Scenario B)
    const desktopLight = await newPage({ width: 1280, height: 800 }, 'light');
    try {
      await desktopLight.goto(url);
      await desktopLight.getByTestId('cr-provider-group-demo-fast').waitFor();
      await desktopLight
        .getByTestId('mock-footer-backup-select')
        .selectOption('ext:demo-fast:full-cloud');
      await desktopLight
        .getByTestId('cr-recipe-status-ext:demo-fast:full-cloud')
        .filter({ hasText: '已设为替补' })
        .waitFor();
      await desktopLight
        .getByTestId('quick-config-section-matters-collaboration-recipes')
        .scrollIntoViewIfNeeded();
      assert.equal(await overflowPx(desktopLight), 0, 'desktop light overflow');
      await desktopLight.evaluate(() => document.fonts.ready);
      await desktopLight.screenshot({
        path: join(SCREENSHOT_DIR, 'v5-matters-provider-desktop-light.png'),
      });
    } finally {
      await desktopLight.context().close();
    }

    // 3. Mobile 390x844 dark screenshot (Scenario B)
    const mobileDark = await newPage({ width: 390, height: 844 }, 'dark', true);
    try {
      await mobileDark.goto(url);
      await mobileDark.getByTestId('cr-provider-group-demo-fast').waitFor();
      await mobileDark
        .getByTestId('mock-footer-backup-select')
        .selectOption('ext:demo-fast:full-cloud');
      await mobileDark
        .getByTestId('cr-recipe-status-ext:demo-fast:full-cloud')
        .filter({ hasText: '已设为替补' })
        .waitFor();
      await mobileDark
        .getByTestId('quick-config-section-matters-collaboration-recipes')
        .scrollIntoViewIfNeeded();
      assert.equal(await overflowPx(mobileDark), 0, 'mobile dark overflow');
      await mobileDark.evaluate(() => document.fonts.ready);
      await mobileDark.screenshot({
        path: join(SCREENSHOT_DIR, 'v5-matters-provider-mobile-dark.png'),
      });
    } finally {
      await mobileDark.context().close();
    }
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
