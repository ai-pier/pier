import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, devices, type Page } from 'playwright';
import { pickPierSelectOption } from './helpers/pier-select.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type {
  Adapter,
  NativeSession,
  ReplyModels,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { openMobileCompose } from './helpers/mobile-nav.ts';

const catalog: ReplyModels = {
  controls: { model: true, effort: true },
  models: [
    {
      id: 'gpt-5.4',
      name: 'gpt-5.4',
      defaultEffort: 'high',
      efforts: [
        { id: 'medium', description: 'Balanced' },
        { id: 'high', description: 'Deep' },
        { id: 'xhigh', description: 'Extended' },
      ],
    },
    {
      id: 'gemini-4-neon',
      name: 'gemini-4-neon',
      defaultEffort: 'xhigh',
      efforts: [
        { id: 'high', description: 'Deep' },
        { id: 'xhigh', description: 'Extended' },
      ],
    },
  ],
  current: { model: 'gpt-5.4', effort: 'high' },
};

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-new-session-stage-'));
  const projectCwd = join(root, 'work', 'agent-dialogue-github');
  const altCwd = join(root, 'work', 'olh-collection');
  await mkdir(projectCwd, { recursive: true });
  await mkdir(altCwd, { recursive: true });
  const providers = new ProviderStore(join(root, 'state'), {});
  providers.upsert({
    id: 'relay-gateway',
    label: 'Relay Gateway',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:1/v1',
    defaultModel: 'gpt-5.4-relay',
  });

  const sessions = new Map<string, NativeSession>([
    [
      'seed-1',
      {
        nativeId: 'seed-1',
        title: 'Homepage redesign review',
        cwd: projectCwd,
        updatedAt: new Date(Date.UTC(2026, 5, 1, 10, 0, 0)).toISOString(),
        activity: { state: 'idle' },
      },
    ],
    [
      'seed-2',
      {
        nativeId: 'seed-2',
        title: 'Collection audit',
        cwd: altCwd,
        updatedAt: new Date(Date.UTC(2026, 5, 1, 9, 0, 0)).toISOString(),
        activity: { state: 'idle' },
      },
    ],
  ]);

  const createdPayloads: Array<{
    cwd: string;
    text: string;
    settings?: ReplySettings;
    pierMcp?: string;
  }> = [];

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const record = sessions.get(id);
      if (!record) throw new Error('not_found');
      return record;
    },
    async read(id) {
      const record = sessions.get(id);
      if (!record) throw new Error('not_found');
      return {
        session: record,
        messages: [{ id: 'm1', role: 'user', text: record.title }],
        canConfigureReply: true,
        access: { mode: 'reply' },
      };
    },
    async create(cwd, text, _images, settings, options) {
      const nativeId = options?.requestId ?? randomUUID();
      createdPayloads.push({ cwd, text, settings, pierMcp: options?.pierMcp });
      sessions.set(nativeId, {
        nativeId,
        title: text,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
    async send(id) {
      return { nativeId: id };
    },
    async createModels() {
      return catalog;
    },
    async permissionModes() {
      return [
        { id: 'ask-user', label: '请求批准', description: '执行前询问' },
        { id: 'full-access', label: '完全访问', description: '无需逐项授权' },
      ];
    },
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    supportsPierMcp: true,
    async list() {
      return [];
    },
    async lookup() {
      throw new Error('not_found');
    },
    async read() {
      throw new Error('not_found');
    },
    async create() {
      throw new Error('unexpected');
    },
    async send() {
      throw new Error('unexpected');
    },
    async permissionModes() {
      return [{ id: 'plan', label: '计划模式', description: '只读规划' }];
    },
  };

  const service = new PierService(
    [
      { adapter: codexAdapter, source: 'codex-fixture', label: 'Codex' },
      { adapter: claudeAdapter, source: 'claude-fixture', label: 'Claude Code' },
    ],
    () => true,
  );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({
    service,
    journal,
    providers,
    webRoot: resolve('apps/web/dist'),
    plugins: [createMattersPlugin()],
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: base, token: journal.token });

  // Seed persisted presets: native presets WITH legacy redundant providerLabel plus a proxy preset.
  await client.recordExecutionPreset({
    agent: 'codex',
    agentLabel: 'Codex',
    providerId: 'native',
    providerLabel: '原生（默认）',
    model: 'gemini-4-neon',
    modelLabel: 'gemini-4-neon',
    effort: 'xhigh',
    pin: true,
  });
  await client.recordExecutionPreset({
    agent: 'codex',
    agentLabel: 'Codex',
    providerId: 'relay-gateway',
    providerLabel: 'Relay Gateway',
    model: 'gpt-5.4-relay',
    modelLabel: 'gpt-5.4',
    effort: 'high',
  });
  await client.recordExecutionPreset({
    agent: 'claude',
    agentLabel: 'Claude Code',
    providerId: 'native',
    providerLabel: 'Native (default)',
    model: 'claude-sonnet-4.6',
    modelLabel: 'claude-sonnet-4.6',
    effort: 'high',
    permissionMode: 'plan',
  });

  const matters = new MattersClient(client);
  const matter = await matters.createMatter({
    title: 'Design System Polish',
    summary: 'Minimal NewSession stage',
  });

  return {
    base,
    token: journal.token,
    matterId: matter.id,
    projectCwd,
    altCwd,
    createdPayloads,
  };
}

async function attachRemoteDeviceMock(page: Page) {
  await page.route('**/api/devices', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        json: {
          id: 'local-dev',
          name: 'Local Devbox',
          role: 'center',
          devices: [],
        },
      });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/agent-tools', async (route) => {
    const body = route.request().postDataJSON() as { tool?: string } | null;
    if (body?.tool === 'workspace_devices') {
      await route.fulfill({
        json: {
          changed: true,
          revision: 'rev-1',
          devices: [
            {
              id: 'remote-mac',
              name: 'MacBook Pro',
              online: true,
              creationAgents: ['codex'],
              creationAgentLabels: { codex: 'Codex' },
            },
          ],
        },
      });
      return;
    }
    await route.continue();
  });
  await page.route('**/api/runtimes?deviceId=remote-mac', async (route) => {
    await route.fulfill({
      json: [{ id: 'codex', label: 'Codex', canCreate: true, canListModels: false }],
    });
  });
  await page.route('**/api/providers?deviceId=remote-mac', async (route) => {
    await route.fulfill({ json: [] });
  });
}

async function assertZeroOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `${label}: horizontal overflow ${JSON.stringify(overflow)}`,
  );
}

test(
  'NewSession redesigned stage: denoised presets, fade mask, compact cwd summary, desktop popover & mobile sheet',
  { timeout: 90_000 },
  async (t) => {
    const { base, token, matterId, projectCwd, altCwd, createdPayloads } = await createFixture(t);
    const qaDir = process.env.PIER_NEW_SESSION_QA_DIR;
    if (qaDir) await mkdir(qaDir, { recursive: true });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const viewports = [
      { kind: 'desktop', width: 1280, height: 800, mobile: false },
      { kind: 'mobile', width: 390, height: 844, mobile: true },
    ] as const;

    for (const vp of viewports) {
      for (const theme of ['light', 'dark'] as const) {
        const context = await browser.newContext({
          ...(vp.mobile ? devices['Pixel 7'] : {}),
          locale: 'zh-CN',
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        await context.addInitScript(
          ({ tkn, thm }) => {
            sessionStorage.setItem('ai-pier.token', tkn);
            localStorage.setItem('ai-pier.theme', thm);
          },
          { tkn: token, thm: theme },
        );
        const page = await context.newPage();
        page.setDefaultTimeout(9000);
        const errors: string[] = [];
        page.on('pageerror', (err) => errors.push(err.message));
        await attachRemoteDeviceMock(page);
        if (vp.mobile) {
          const cdp = await context.newCDPSession(page);
          await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
        }

        await page.goto(base + '/');
        await page.locator(`html[data-theme="${theme}"]`).waitFor();
        if (vp.mobile) {
          await openMobileCompose(page);
        }
        const home = page.getByTestId('home-composer');
        await home.waitFor();
        await page.getByTestId('execution-presets').waitFor();
        await page.evaluate(() => document.fonts.ready);

        // 1. Denoised presets: no "原生（默认）" / "Native (default)", proxy keeps "Relay Gateway"
        const presetTexts = await page
          .locator('[data-testid="execution-presets"] .execution-preset-select')
          .allInnerTexts();
        assert.ok(presetTexts.length >= 3, JSON.stringify(presetTexts));
        for (const text of presetTexts) {
          assert.doesNotMatch(text, /原生（默认）|Native \(default\)/, text);
        }
        assert.ok(
          presetTexts.some((t) => t.includes('gemini-4-neon') && t.includes('很高')),
          JSON.stringify(presetTexts),
        );
        assert.ok(
          presetTexts.some((t) => t.includes('Relay Gateway') && t.includes('gpt-5.4')),
          JSON.stringify(presetTexts),
        );

        // Mobile narrow viewport enables right edge fade mask and avoids stray "..." button next to pin dot
        if (vp.mobile) {
          const fadeRight = await page
            .locator('.home-form > .execution-presets')
            .getAttribute('data-fade-right');
          assert.equal(fadeRight, 'true', 'mobile preset track must apply right fade mask');
          const moreVisibleCount = await page
            .locator('[data-testid="execution-presets"] .execution-preset-more:visible')
            .count();
          assert.equal(
            moreVisibleCount,
            0,
            'mobile touch preset chips must not show inline "..." action icon by default',
          );
          const firstChipOverflow = await page
            .locator('[data-testid="execution-presets"] .execution-preset-select > span')
            .first()
            .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
          assert.equal(
            firstChipOverflow,
            false,
            'first mobile preset chip label must not be truncated with ellipsis',
          );
        }

        // 2. Default collapsed environment summary: trailing folder name, device name, matter status, no MCP noise
        const summary = home.getByTestId('home-env-summary');
        await summary.waitFor();
        await summary.getByText('…/agent-dialogue-github', { exact: true }).waitFor();
        await summary.getByText('本机', { exact: true }).waitFor();
        await summary.getByText('独立会话', { exact: true }).waitFor();
        assert.equal(await home.getByTestId('home-env-mcp-badge').count(), 0);
        assert.equal(await home.getByTestId('home-env-panel').isVisible(), false);
        assert.equal(await page.getByRole('dialog').count(), 0);
        await assertZeroOverflow(page, `${vp.kind}-${theme}-closed`);

        if (qaDir) {
          const shotName = `${vp.kind}-${theme}-closed.png`;
          await page.screenshot({ path: join(qaDir, shotName), animations: 'disabled' });
        }

        // 3. Open unified environment panel
        await summary.click();
        const panel = home.getByTestId('home-env-panel');
        await panel.waitFor({ state: 'visible' });
        await panel.getByText('运行环境与归属', { exact: true }).waitFor();
        await assertZeroOverflow(page, `${vp.kind}-${theme}-open`);

        // Panel directory field displays trailing project name when unfocused while keeping full path value/title
        const compactDirDisplay = panel.getByTestId('dir-picker-compact-display');
        await compactDirDisplay.waitFor({ state: 'visible' });
        assert.equal((await compactDirDisplay.textContent())?.trim(), '…/agent-dialogue-github');
        assert.equal(await panel.getByTestId('new-session-cwd-input').inputValue(), projectCwd);
        assert.equal(
          await panel.getByTestId('new-session-cwd-input').getAttribute('title'),
          projectCwd,
        );

        if (vp.mobile) {
          // Bottom sheet chrome + >=16px input font-size guard
          await panel.locator('.home-env-handle').waitFor();
          await panel.getByRole('button', { name: '完成', exact: true }).waitFor();
          const cwdFont = await panel
            .getByTestId('new-session-cwd-input')
            .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
          assert.ok(cwdFont >= 16, `mobile cwd input font-size must be >= 16px, got ${cwdFont}`);
        } else if (theme === 'light') {
          // Desktop layered Escape: first Escape closes DirectoryPicker, second closes env panel
          const cwdInput = panel.getByTestId('new-session-cwd-input');
          await cwdInput.click();
          await page.getByTestId('dir-picker-popover').waitFor({ state: 'visible' });
          await page.keyboard.press('Escape');
          await page.getByTestId('dir-picker-popover').waitFor({ state: 'detached' });
          assert.equal(
            await panel.isVisible(),
            true,
            'first Escape must close DirectoryPicker without closing home-env-panel',
          );
          await page.keyboard.press('Escape');
          await panel.waitFor({ state: 'hidden' });
          // Re-open for subsequent checks
          await summary.click();
          await panel.waitFor({ state: 'visible' });
        }

        // Toggle MCP switch + select matter inside panel to capture rich open state & verify sync
        const mcpSwitch = panel.getByTestId('home-mcp-toggle');
        assert.equal(await mcpSwitch.getAttribute('role'), 'switch');
        assert.equal(await mcpSwitch.getAttribute('aria-checked'), 'false');
        await mcpSwitch.click();
        assert.equal(await mcpSwitch.getAttribute('aria-checked'), 'true');
        await home.getByTestId('home-env-mcp-badge').waitFor();

        // Matter row uses distinct icon and summary omits redundant "事项：" prefix
        const matterSelect = panel.getByLabel('所属事项');
        await pickPierSelectOption(page, matterSelect, matterId);
        await summary.getByText('Design System Polish', { exact: true }).waitFor();
        assert.doesNotMatch((await summary.textContent()) ?? '', /事项[：:]/);

        // Capture open screenshots for all 4 viewports (desktop-light, desktop-dark, mobile-light, mobile-dark)
        if (!vp.mobile) {
          const panelGeometry = await panel.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const body = el.querySelector<HTMLElement>('.home-env-panel-body')!;
            return {
              top: rect.top,
              bottom: rect.bottom,
              viewportHeight: window.innerHeight,
              bodyScrollHeight: body.scrollHeight,
              bodyClientHeight: body.clientHeight,
            };
          });
          assert.ok(
            panelGeometry.top >= 0 && panelGeometry.bottom <= panelGeometry.viewportHeight,
            `desktop ${theme} env panel must stay inside viewport: ${JSON.stringify(panelGeometry)}`,
          );
          assert.ok(
            panelGeometry.bodyScrollHeight <= panelGeometry.bodyClientHeight + 1,
            `desktop ${theme} env panel body must not clip or scroll vertically: ${JSON.stringify(panelGeometry)}`,
          );
        }

        if (qaDir) {
          const shotName = `${vp.kind}-${theme}-open.png`;
          await page.screenshot({ path: join(qaDir, shotName), animations: 'disabled' });
        }

        // Mobile selected-matter + MCP collapsed state: verify clean 2-line legibility and capture QA shot
        if (vp.mobile && theme === 'light') {
          await panel.getByRole('button', { name: '完成', exact: true }).click();
          await panel.waitFor({ state: 'hidden' });
          await assertZeroOverflow(page, 'mobile-light-closed-selected');
          const summaryMetrics = await summary.evaluate((el) => {
            const cwdEl = el.querySelector<HTMLElement>('.home-env-cwd-text')!;
            const devEl = el.querySelector<HTMLElement>('.home-env-device > span')!;
            const matterEl = el.querySelector<HTMLElement>('.home-env-context > span')!;
            return {
              cwdTruncated: cwdEl.scrollWidth > cwdEl.clientWidth + 1,
              devTruncated: devEl.scrollWidth > devEl.clientWidth + 1,
              matterTruncated: matterEl.scrollWidth > matterEl.clientWidth + 1,
              cwdWidth: cwdEl.getBoundingClientRect().width,
              matterWidth: matterEl.getBoundingClientRect().width,
            };
          });
          assert.equal(
            summaryMetrics.cwdTruncated,
            false,
            `mobile selected summary cwd truncated: ${JSON.stringify(summaryMetrics)}`,
          );
          assert.equal(
            summaryMetrics.devTruncated,
            false,
            `mobile selected summary device truncated: ${JSON.stringify(summaryMetrics)}`,
          );
          assert.equal(
            summaryMetrics.matterTruncated,
            false,
            `mobile selected summary matter truncated: ${JSON.stringify(summaryMetrics)}`,
          );
          if (qaDir) {
            await page.screenshot({
              path: join(qaDir, 'mobile-light-closed-selected.png'),
              animations: 'disabled',
            });
          }
        }

        // Exercise device switch -> remote -> back to local, edit cwd, and submit once on mobile-dark
        // (run on the final viewport so the newly created session does not alter default recent cwd for earlier shots).
        if (vp.mobile && theme === 'dark') {
          await panel.getByTestId('new-session-device-select').click();
          await page.getByRole('option', { name: 'MacBook Pro' }).click();
          await summary.getByText('MacBook Pro', { exact: true }).waitFor();
          await panel.getByTestId('new-session-device-select').click();
          await page.getByRole('option', { name: '本机' }).click();
          await summary.getByText('本机', { exact: true }).waitFor();

          const cwdInput = panel.getByTestId('new-session-cwd-input');
          await cwdInput.fill(altCwd);
          await cwdInput.press('Escape');
          await panel.getByRole('button', { name: '完成', exact: true }).click();
          await panel.waitFor({ state: 'hidden' });
          await summary.getByText('…/olh-collection', { exact: true }).waitFor();

          await home.getByLabel('首条消息').fill('Verify redesigned NewSession submission');
          const createRes = page.waitForResponse(
            (res) =>
              res.request().method() === 'POST' && res.url().endsWith('/api/sessions') && res.ok(),
          );
          await home.getByTestId('home-send').click();
          const body = (await createRes).request().postDataJSON();
          assert.equal(body.cwd, altCwd);
          assert.equal(body.pierMcp, 'read-write');
          assert.equal(body.pluginData?.matters?.matterId, matterId);
          assert.equal(createdPayloads.length, 1);
          assert.equal(createdPayloads[0].cwd, altCwd);
        }

        assert.deepEqual(errors, []);
        await context.close();
      }
    }
  },
);
