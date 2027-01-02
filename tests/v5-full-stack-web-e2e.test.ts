import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { QuotaExhaustionStore } from '../apps/daemon/src/quota-exhaustion.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createStandbyPlugin, StandbyClient } from '../plugins/standby/src/index.ts';
import { listPierSelectOptions, pickPierSelectOption } from './helpers/pier-select.ts';

const CONFIGURED_SCREENSHOT_DIR =
  process.env.V5_FULLSTACK_SCREENSHOT_DIR || process.env.PIER_SCREENSHOT_DIR;
let screenshotDir = '';
let cleanupScreenshotDir = false;

let browser: Browser;

before(async () => {
  if (CONFIGURED_SCREENSHOT_DIR) {
    screenshotDir = CONFIGURED_SCREENSHOT_DIR;
    await mkdir(screenshotDir, { recursive: true });
  } else {
    screenshotDir = await mkdtemp(join(tmpdir(), 'pier-v5-fullstack-screenshots-'));
    cleanupScreenshotDir = true;
  }
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
});

after(async () => {
  await browser?.close();
  if (cleanupScreenshotDir && screenshotDir) {
    await rm(screenshotDir, { recursive: true, force: true });
  }
});

async function newPage(
  viewport: { width: number; height: number },
  theme: 'light' | 'dark',
  mobile = false,
): Promise<Page> {
  const context = await browser.newContext({
    locale: 'zh-CN',
    viewport,
    colorScheme: theme,
    hasTouch: mobile,
    isMobile: mobile,
  });
  await context.addInitScript((mode: string) => {
    localStorage.setItem('ai-pier.theme', mode);
    localStorage.setItem('pier.theme', mode);
    localStorage.setItem('pier.locale', 'zh');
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

function createFullStackMockRuntime(cwd: string) {
  const sessions = new Map<string, NativeSession>();
  const providerById = new Map<string, string>();
  const modelById = new Map<string, string>();
  let seq = 0;

  const seed = (
    agent: string,
    nativeId: string,
    title: string,
    provider?: string,
    model?: string,
  ) => {
    if (provider) providerById.set(nativeId, provider);
    if (model) modelById.set(nativeId, model);
    sessions.set(`${agent}:${nativeId}`, {
      nativeId,
      title,
      cwd,
      ...(provider && { provider }),
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
  };

  seed('codex', 'fs-lead-primary', '核心研发主控', undefined, 'codex-pro');

  const makeAdapter = (
    agent: string,
    models: ReplyModels,
    supportedWireApis: readonly ('openai-responses' | 'anthropic-messages')[],
  ): Adapter => {
    const lookup = async (nativeId: string) => {
      const found = sessions.get(`${agent}:${nativeId}`);
      if (!found) throw new PierError('session_not_found', `Missing ${agent}:${nativeId}`, 404);
      return found;
    };
    return {
      agent,
      supportsPierMcp: true,
      supportedWireApis,
      async list() {
        const out: NativeSession[] = [];
        for (const [k, v] of sessions.entries()) {
          if (k.startsWith(`${agent}:`)) out.push(v);
        }
        return out;
      },
      lookup,
      sessionProvider(nativeId) {
        return providerById.get(nativeId);
      },
      async read(nativeId) {
        const s = await lookup(nativeId);
        const provider = providerById.get(nativeId);
        const model = modelById.get(nativeId);
        const messages: Message[] = [
          {
            id: `u-${nativeId}`,
            role: 'user',
            text: '请推进 V5 全链路验收任务。',
            at: s.updatedAt,
          },
          {
            id: `a-${nativeId}`,
            role: 'assistant',
            text: '已接手当前进展，逻辑会话组与协作方案状态正常。',
            at: s.updatedAt,
          },
        ];
        return {
          session: s,
          ...(provider && { provider }),
          ...((provider || model) && {
            replySelection: {
              ...(provider && { provider }),
              ...(model && { model }),
            },
          }),
          messages,
          turns: [{ id: `t-${nativeId}`, status: 'completed' }],
          access: { mode: 'reply' },
        };
      },
      async createModels() {
        return models;
      },
      async create(targetCwd: string, _text: string, _images, settings?: ReplySettings) {
        seq += 1;
        const nativeId = `${agent}-standby-${seq}`;
        const provider = settings?.provider;
        const model = settings?.model;
        if (provider) providerById.set(nativeId, provider);
        if (model) modelById.set(nativeId, model);
        sessions.set(`${agent}:${nativeId}`, {
          nativeId,
          title: `核心研发主控 · 接力 ${seq}`,
          cwd: targetCwd,
          ...(provider && { provider }),
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        });
        return { nativeId, turnId: `t-create-${seq}` };
      },
      async send(nativeId: string) {
        await lookup(nativeId);
        return { nativeId, turnId: `t-send-${randomUUID().slice(0, 6)}` };
      },
    };
  };

  return { makeAdapter };
}

test('V5 Full-Stack Web E2E (Matters + Standby + Captain + ProviderExtension): Quick Config linking, 3-state lead failover into SessionGroup, topbar switcher recovered badge & one-click return', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-v5-fullstack-e2e-'));
  let nowMs = Date.parse('2027-01-02T02:00:00.000Z');
  let nativeRemainingPct = 80;

  const rt = createFullStackMockRuntime(stateDir);
  const service = new PierService(
    [
      {
        adapter: rt.makeAdapter(
          'codex',
          {
            controls: { model: true, effort: true },
            models: [
              {
                id: 'codex-pro',
                name: 'Codex Pro',
                isDefault: true,
                acceptsImages: true,
                efforts: [],
              },
              {
                id: 'cloud-codex-fast',
                name: 'Cloud Codex Fast',
                acceptsImages: true,
                efforts: [],
              },
            ],
          },
          ['openai-responses'],
        ),
        label: 'Codex',
        source: join(stateDir, 'codex'),
      },
      {
        adapter: rt.makeAdapter(
          'claude',
          {
            controls: { model: true, effort: true },
            models: [
              {
                id: 'claude-sonnet',
                name: 'Claude Sonnet',
                isDefault: true,
                acceptsImages: true,
                efforts: [],
              },
              {
                id: 'cloud-claude-pro',
                name: 'Cloud Claude Pro',
                acceptsImages: true,
                efforts: [],
              },
            ],
          },
          ['anthropic-messages'],
        ),
        label: 'Claude Code',
        source: join(stateDir, 'claude'),
      },
    ],
    () => true,
  );

  // Generic mock ProviderExtension declaring 2 recommended recipes + live quota summary
  const mockProviderPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'cloud-gateway',
    name: 'Cloud Gateway',
    description: 'Generic cloud gateway extension for V5 E2E verification.',
    server(host) {
      host.registerProviderExtension?.({
        providers: [
          {
            id: 'cloud-gw-openai',
            label: '云端通道',
            wireApi: 'openai-responses',
            baseUrl: 'https://cloud-gw.example.test/v1',
            resolveCredentials: () => ({ apiKey: 'mock-cloud-key' }),
            defaultModel: 'cloud-codex-fast',
            models: ['cloud-codex-fast'],
            listModels: async () => [
              { id: 'cloud-codex-fast', name: 'Cloud Codex Fast', acceptsImages: true },
            ],
          },
          {
            id: 'cloud-gw-claude',
            label: '云端通道',
            wireApi: 'anthropic-messages',
            baseUrl: 'https://cloud-gw.example.test/anthropic',
            resolveCredentials: () => ({ apiKey: 'mock-cloud-key' }),
            defaultModel: 'cloud-claude-pro',
            models: ['cloud-claude-pro'],
            listModels: async () => [
              { id: 'cloud-claude-pro', name: 'Cloud Claude Pro', acceptsImages: true },
            ],
          },
        ],
        quickConfig: {
          label: { zh: '云端通道快捷搭配', en: 'Cloud Gateway Quick Recipes' },
          settingsPluginId: 'cloud-gateway',
          recommendedRecipes: [
            {
              id: 'hybrid-native-lead',
              name: { zh: '本机主力主控 + 云端干活', en: 'Local Lead + Cloud Worker' },
              description: {
                zh: '原生主控统筹，云端通道高频干活',
                en: 'Native lead with cloud worker',
              },
              order: 1,
              lead: { useLocalNativeLead: true },
              worker: { agent: 'claude', provider: 'cloud-gw-claude', model: 'cloud-claude-pro' },
            },
            {
              id: 'all-cloud-gateway',
              name: { zh: '全走云端通道主力', en: 'All Cloud Gateway' },
              description: {
                zh: '主控与干活统一走云端通道',
                en: 'Both lead and worker via cloud gateway',
              },
              order: 2,
              lead: { agent: 'codex', provider: 'cloud-gw-openai', model: 'cloud-codex-fast' },
              worker: { agent: 'claude', provider: 'cloud-gw-claude', model: 'cloud-claude-pro' },
            },
          ],
          readQuotaSummary: async () => ({
            label: { zh: '剩余额度 82%', en: '82% remaining' },
            tone: 'normal',
          }),
        },
      });
      host.registerQuotaOverviewProvider?.(async () => [
        {
          deviceId: 'local',
          status: 'ready' as const,
          views: [
            {
              target: {
                deviceId: 'local',
                sourceBindingId: 'codex',
                owner: { kind: 'runtime', agent: 'codex' },
                quotaScopeId: 'scope-codex',
                accountGeneration: 'gen-1',
              },
              capabilities: { active: 'supported', passive: false },
              freshness: 'fresh',
              connectivity: 'online',
              fetchedAt: new Date(nowMs).toISOString(),
              current: {
                kind: 'available',
                snapshot: {
                  version: 1,
                  target: {
                    deviceId: 'local',
                    sourceBindingId: 'codex',
                    owner: { kind: 'runtime', agent: 'codex' },
                    quotaScopeId: 'scope-codex',
                    accountGeneration: 'gen-1',
                  },
                  label: 'Codex',
                  observedAt: new Date(nowMs).toISOString(),
                  completeness: 'complete',
                  windows: [
                    {
                      id: 'w1',
                      label: '5h',
                      metric: {
                        kind: 'percent',
                        usedPercent: 100 - nativeRemainingPct,
                        remainingPercent: nativeRemainingPct,
                      },
                      modelMatch: { kind: 'all' },
                      source: 'active',
                      observedAt: new Date(nowMs).toISOString(),
                      windowSeconds: 18000,
                    },
                  ],
                },
              },
            },
          ],
        },
      ]);
    },
  };

  const journal = new SendJournal(stateDir);
  const quotaExhaustions = new QuotaExhaustionStore(stateDir, { clock: () => nowMs });
  const app = buildServer({
    service,
    journal,
    quotaExhaustions,
    webRoot: resolve('apps/web/dist'),
    plugins: [
      createMattersPlugin({ coalesceMs: 20 }),
      createStandbyPlugin({ clock: () => nowMs }),
      createCaptainPlugin(),
      mockProviderPlugin,
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(client);
  const standby = new StandbyClient(client);

  t.after(async () => {
    await app.close();
    quotaExhaustions.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const originSessionId = listed.find((s) => s.nativeId === 'fs-lead-primary')!.id;
  const matter = await matters.createMatter({ title: 'V5 全栈协作事项' });
  await matters.assignSessionMatter(matter.id, {
    sessionId: originSessionId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const attachErrorListeners = (page: Page, label: string) => {
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${label}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${label}] ${err.message}`));
  };

  // === STEP 1: Desktop 1280x800 Dark — Full Quick Config setup & standby recipe linking ===
  const qcDarkPage = await newPage({ width: 1280, height: 800 }, 'dark', false);
  attachErrorListeners(qcDarkPage, 'qc-desktop-dark');
  try {
    await qcDarkPage.goto(
      `${baseUrl}/?view=quick-config#token=${encodeURIComponent(journal.token)}`,
      { waitUntil: 'domcontentloaded' },
    );
    await qcDarkPage.getByTestId('quick-config-page').waitFor();
    await qcDarkPage.getByTestId('quick-config-new-session-defaults').waitFor();
    await qcDarkPage.getByTestId('collaboration-recipes-section').waitFor();
    await qcDarkPage.getByTestId('standby-recipe-footer').waitFor();

    // Verify idle banner slot takes 0px height
    const idleBannerHeight = await qcDarkPage
      .getByTestId('quick-config-banner-slot')
      .evaluate((el) => el.getBoundingClientRect().height);
    assert.equal(idleBannerHeight, 0, 'idle quick-config banner slot must be 0px height');

    // Verify provider quick group, quota capsule, and gateway settings button exist
    const pageText = await qcDarkPage.getByTestId('quick-config-page').innerText();
    assert.match(pageText, /云端通道快捷搭配/);
    assert.match(pageText, /剩余额度 82%/);
    assert.match(pageText, /通道配置/);

    // Apply 1st recommended recipe ("本机主力主控 + 云端干活") as active primary recipe
    const presetSnapshot = await matters.listDispatchPresets();
    const hybridPreset = presetSnapshot.presets.find((p) => p.id.includes('hybrid-native-lead'));
    assert.equal(
      hybridPreset?.status,
      'ready',
      `hybrid preset should be ready, got issues: ${JSON.stringify(hybridPreset?.issues)}`,
    );
    const applyBtn = qcDarkPage
      .locator('[data-testid^="cr-recipe-card-"]')
      .filter({ hasText: '本机主力主控 + 云端干活' })
      .locator('[data-testid^="cr-recipe-apply-"]')
      .first();
    await applyBtn.click();
    await qcDarkPage
      .locator('[data-testid="cr-active-title"]')
      .filter({ hasText: '本机主力主控 + 云端干活' })
      .waitFor();

    // Link 2nd recommended recipe ("全走云端通道主力") as standby via Standby embedded footer
    const standbySelect = qcDarkPage.getByTestId('standby-recipe-link-select');
    const standbyOptions = await listPierSelectOptions(qcDarkPage, standbySelect);
    const secondOptionValue =
      standbyOptions.find((o) => o.label.includes('全走云端通道主力'))?.value ?? '';
    assert.ok(secondOptionValue, '2nd recommended recipe must be selectable as standby');
    const linkSaved = qcDarkPage.waitForResponse(
      (res) => res.url().includes('/api/plugins/standby/policy') && res.status() === 200,
    );
    await pickPierSelectOption(qcDarkPage, standbySelect, secondOptionValue);
    await linkSaved;

    // Enable Auto Standby switch
    const autoToggle = qcDarkPage.getByTestId('standby-recipe-auto-toggle');
    if ((await autoToggle.getAttribute('aria-checked')) !== 'true') {
      const toggleSaved = qcDarkPage.waitForResponse(
        (res) => res.url().includes('/api/plugins/standby/policy') && res.status() === 200,
      );
      await autoToggle.click();
      await toggleSaved;
    }
    await qcDarkPage.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="standby-recipe-auto-toggle"]')
          ?.getAttribute('aria-checked') === 'true',
    );

    // Matters card for the linked recipe MUST now display "已设为替补" badge!
    const linkedCardText = await qcDarkPage
      .locator('[data-testid^="cr-recipe-card-"]')
      .filter({ hasText: '全走云端通道主力' })
      .first()
      .innerText();
    assert.match(linkedCardText, /已设为替补/);

    assert.equal(await overflowPx(qcDarkPage), 0, 'qc desktop dark overflow');
    await qcDarkPage.evaluate(() => document.fonts.ready);
    await qcDarkPage.screenshot({
      path: join(screenshotDir, 'v5-fullstack-quick-config-desktop-dark.png'),
    });
  } finally {
    await qcDarkPage.context().close();
  }

  // === STEP 2: Mobile 390x844 Light — Verify mobile tabbar + full Quick Config layout ===
  const qcMobLightPage = await newPage({ width: 390, height: 844 }, 'light', true);
  attachErrorListeners(qcMobLightPage, 'qc-mobile-light');
  try {
    await qcMobLightPage.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    const tabbar = qcMobLightPage.getByTestId('mobile-tabbar');
    await tabbar.waitFor();
    await tabbar.locator('.mobile-tab-label', { hasText: '船长' }).waitFor();
    const tabLabels = await tabbar.locator('.mobile-tab-label').allInnerTexts();
    assert.deepEqual(tabLabels, ['会话', '船长', '常用', '更多']);

    await qcMobLightPage.getByTestId('mobile-tab-quick-config').click();
    await qcMobLightPage.getByTestId('quick-config-page').waitFor();
    await qcMobLightPage.getByTestId('standby-recipe-footer').waitFor();
    assert.equal(await overflowPx(qcMobLightPage), 0, 'qc mobile light overflow');
    await qcMobLightPage.evaluate(() => document.fonts.ready);
    await qcMobLightPage.screenshot({
      path: join(screenshotDir, 'v5-fullstack-quick-config-mobile-light.png'),
    });
  } finally {
    await qcMobLightPage.context().close();
  }

  // === STEP 3: Trigger primary lead exhaustion -> auto-failover into Core SessionGroup -> advance & recover ===
  quotaExhaustions.record({
    agent: 'codex',
    providerId: 'native',
    code: 'quota_exhausted',
    nowMs,
  });

  let standbySessionId = '';
  let groupId = '';
  for (let i = 0; i < 40; i++) {
    const st = await standby.getStatus();
    if (st.activeDuties.length > 0 && st.activeDuties[0]!.standbySessionId) {
      standbySessionId = st.activeDuties[0]!.standbySessionId;
      groupId = st.activeDuties[0]!.groupId ?? '';
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(standbySessionId, 'lead exhaustion should trigger standby failover');
  assert.ok(groupId, 'standby failover must bind to Core SessionGroup');

  // Advance past 30m hysteresis and trigger recovery with numeric proof (80% remaining)
  nativeRemainingPct = 80;
  nowMs += 35 * 60_000;
  quotaExhaustions.clear('codex', 'native', 'turn_succeeded', nowMs);
  for (let i = 0; i < 40; i++) {
    const st = await standby.getStatus();
    if (st.activeDuties[0]?.status === 'origin_recovered') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal((await standby.getStatus()).activeDuties[0]?.status, 'origin_recovered');

  // === STEP 4: Mobile 390x844 Dark — Session Detail Topbar Switcher (0 ⚡, 0 role words, "已恢复" badge) ===
  const groupMobDarkPage = await newPage({ width: 390, height: 844 }, 'dark', true);
  attachErrorListeners(groupMobDarkPage, 'group-mobile-dark');
  try {
    await groupMobDarkPage.goto(
      `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(standbySessionId)}`,
      { waitUntil: 'domcontentloaded' },
    );
    const switcher = groupMobDarkPage.getByTestId('session-group-switcher');
    await switcher.waitFor();

    // Assert ZERO ⚡ icon, ZERO duplicate Standby capsule, ZERO hardcoded role words in topbar switcher
    const headerText = await groupMobDarkPage.locator('header.thread-head').innerText();
    assert.equal(headerText.includes('⚡'), false, 'topbar must NEVER show lightning icon ⚡');
    const switcherText = await switcher.innerText();
    assert.equal(
      /主力|替补|试跑/.test(switcherText),
      false,
      'switcher pill must not hardcode role words',
    );
    assert.equal(
      await groupMobDarkPage.locator('[data-testid="standby-compact-capsule"]').count(),
      0,
    );
    assert.equal(await groupMobDarkPage.locator('[data-standby-capsule="true"]').count(), 0);

    // Open switcher drawer and assert origin member row has "已恢复" badge
    await switcher.click();
    await groupMobDarkPage.getByTestId('session-group-menu-content').waitFor();
    const recoveredBadge = groupMobDarkPage.getByTestId(
      `session-group-plugin-badge-${originSessionId}`,
    );
    await recoveredBadge.waitFor();
    assert.equal((await recoveredBadge.innerText()).trim(), '已恢复');

    assert.equal(await overflowPx(groupMobDarkPage), 0, 'group mobile dark overflow');
    await groupMobDarkPage.evaluate(() => document.fonts.ready);
    await groupMobDarkPage.screenshot({
      path: join(screenshotDir, 'v5-fullstack-group-recovered-mobile-dark.png'),
    });
  } finally {
    await groupMobDarkPage.context().close();
  }

  // === STEP 5: Desktop 1280x800 Dark — Quick Config Recovery Banner + One-click Return to Primary ===
  const recoveredDarkPage = await newPage({ width: 1280, height: 800 }, 'dark', false);
  attachErrorListeners(recoveredDarkPage, 'recovered-desktop-dark');
  try {
    await recoveredDarkPage.goto(
      `${baseUrl}/?view=quick-config#token=${encodeURIComponent(journal.token)}`,
      { waitUntil: 'domcontentloaded' },
    );
    const banner = recoveredDarkPage.getByTestId('standby-quick-config-banner');
    await banner.waitFor();
    assert.equal(await banner.getAttribute('data-state'), 'recovered');
    assert.match(await banner.innerText(), /原主力已恢复/);

    const returnBtn = recoveredDarkPage.getByTestId('standby-quick-config-return-btn');
    await returnBtn.waitFor();
    assert.match(await returnBtn.innerText(), /一键切回主力方案/);

    assert.equal(await overflowPx(recoveredDarkPage), 0, 'recovered desktop dark overflow');
    await recoveredDarkPage.evaluate(() => document.fonts.ready);
    await recoveredDarkPage.screenshot({
      path: join(screenshotDir, 'v5-fullstack-recovered-banner-desktop-dark.png'),
    });

    // Click "一键切回主力方案" -> restores exact originSessionId in the same group & clears banner!
    const returnDone = recoveredDarkPage.waitForResponse(
      (res) => res.url().includes('/api/plugins/standby/return-recipe') && res.status() === 200,
    );
    await returnBtn.click();
    await returnDone;
    await banner.waitFor({ state: 'detached' });

    const finalBannerHeight = await recoveredDarkPage
      .getByTestId('quick-config-banner-slot')
      .evaluate((el) => el.getBoundingClientRect().height);
    assert.equal(finalBannerHeight, 0, 'banner slot must collapse back to 0px after return');

    const finalGroup = await client.getSessionGroup(groupId);
    assert.equal(
      finalGroup.activeSessionId,
      originSessionId,
      'originSessionId must be sole active',
    );
    assert.equal((await standby.getStatus()).activeDuties.length, 0);
  } finally {
    await recoveredDarkPage.context().close();
  }

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
