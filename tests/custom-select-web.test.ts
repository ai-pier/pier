import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, devices, type Page } from 'playwright';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { openMobileCompose } from './helpers/mobile-nav.ts';
import { readPierSelectValue } from './helpers/pier-select.ts';

const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const NATIVE_CONTROL_RE = /<select\b|window\.(?:confirm|alert|prompt)\b/;

async function listPluginSourceRoots(): Promise<string[]> {
  const entries = await readdir('plugins', { withFileTypes: true });
  const roots: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const srcDir = join('plugins', entry.name, 'src');
    try {
      await readdir(srcDir);
      roots.push(srcDir);
    } catch {
      /* Skip plugin folders without a src/ tree. */
    }
  }
  return roots.sort();
}

test('static guard: zero native <select> and zero window.confirm/alert/prompt across web, react, and official plugins', async () => {
  const roots = ['apps/web/src', 'packages/react/src', ...(await listPluginSourceRoots())];
  const violations: string[] = [];

  for (const root of roots) {
    const files = await readdir(root, { recursive: true, encoding: 'utf8' });
    for (const rel of files) {
      if (!SOURCE_FILE_RE.test(rel)) continue;
      const fullPath = join(root, rel).replaceAll('\\', '/');
      const content = await readFile(fullPath, 'utf8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (NATIVE_CONTROL_RE.test(lines[i]!)) {
          violations.push(`${fullPath}:${i + 1}: ${lines[i]!.trim()}`);
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found forbidden native <select> or window.confirm/alert/prompt:\n${violations.join('\n')}`,
  );
});

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-custom-select-qa-'));
  const projectCwd = join(root, 'work', 'ai-pier-demo');
  await mkdir(projectCwd, { recursive: true });

  const sessions = new Map<string, NativeSession>([
    [
      'seed-1',
      {
        nativeId: 'seed-1',
        title: '设计系统组件走查',
        cwd: projectCwd,
        updatedAt: new Date(Date.UTC(2026, 5, 1, 10, 0, 0)).toISOString(),
        activity: { state: 'idle' },
      },
    ],
  ]);

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const rec = sessions.get(id);
      if (!rec) throw new Error('not_found');
      return rec;
    },
    async read(id) {
      const rec = sessions.get(id);
      if (!rec) throw new Error('not_found');
      return {
        session: rec,
        messages: [{ id: 'm1', role: 'user', text: rec.title }],
        canConfigureReply: true,
        access: { mode: 'reply' },
      };
    },
    async create(cwd, text, _images, _settings, options) {
      const nativeId = options?.requestId ?? randomUUID();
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
      return {
        controls: { model: true, effort: true },
        models: [
          {
            id: 'gpt-5.4',
            name: 'gpt-5.4',
            defaultEffort: 'high',
            efforts: [
              { id: 'medium', description: 'Balanced' },
              { id: 'high', description: 'Deep' },
            ],
          },
        ],
        current: { model: 'gpt-5.4', effort: 'high' },
      };
    },
    async permissionModes() {
      return [
        { id: 'ask-user', label: '请求批准', description: '执行前询问' },
        { id: 'full-access', label: '完全访问', description: '无需逐项授权' },
      ];
    },
  };

  const hub = await createPierHub({
    stateDir: join(root, 'state'),
    name: 'Local Dev Hub',
    bindings: [{ source: 'codex-fixture', adapter: codexAdapter, label: 'Codex' }],
    plugins: [createMattersPlugin()],
    webRoot: resolve('apps/web/dist'),
  });
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  const base = await hub.listen();
  const client = new PierClient({ baseUrl: base, token: hub.masterToken });
  const matters = new MattersClient(client);

  const seedMatters = [
    {
      title: '移动端交互体验打磨',
      summary: '消除原生下拉弹窗与系统确认框，统一底部抽屉规范',
    },
    {
      title: '多端会话同步协议升级',
      summary: '优化跨设备流式增量更新与断线恢复稳定性',
    },
    {
      title: '插件生态沙箱边界治理',
      summary: '完善官方插件隔离测试与声明式扩展槽位',
    },
    {
      title: '远程终端 PTY 稳定性专项',
      summary: '改善弱网重连与终端尺寸自适应体验',
    },
    {
      title: '通知防打扰与审批闭环',
      summary: '按会话焦点自动静默并支持交互卡片快速决策',
    },
    {
      title: 'Token 用量与额度可观测性',
      summary: '统一多引擎账单解析与跨设备聚合视图',
    },
  ];
  const createdMatters: Array<{ id: string; title: string }> = [];
  for (const item of seedMatters) {
    const res = await matters.createMatter(item);
    createdMatters.push({ id: res.id, title: res.title });
  }

  return {
    base,
    token: hub.masterToken,
    matters: createdMatters,
  };
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`);
}

test(
  'PierSelect replaces native selects with desktop popover + mobile bottom sheet, search, keyboard nav, in-app confirm, and 4 QA screenshots',
  { timeout: 120_000 },
  async (t) => {
    const qaDir = process.env.PIER_CUSTOM_SELECT_QA_DIR || '/tmp/custom-select-qa';
    await mkdir(qaDir, { recursive: true });
    const ctx = await createFixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const mobileDevice = devices['iPhone 14'];
    const targetMatter = ctx.matters.find((m) => m.title.includes('远程终端'))!;

    // 1. Mobile 390x844 (Light & Dark): Bottom Sheet, header title, search filter, zero "事项：" prefix, >=44px touch targets
    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({
        ...mobileDevice,
        viewport: { width: 390, height: 844 },
        locale: 'zh-CN',
        colorScheme: theme,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      const nativeDialogs: string[] = [];
      page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
      });
      page.on('response', (res) => {
        if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`);
      });
      page.on('dialog', (dialog) => {
        nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
        void dialog.dismiss();
      });

      await page.addInitScript((mode) => {
        localStorage.setItem('ai-pier.theme', mode);
      }, theme);
      await page.goto(`${ctx.base}/#token=${encodeURIComponent(ctx.token)}`);
      await page.locator(`html[data-theme="${theme}"]`).waitFor();
      await openMobileCompose(page);

      const home = page.getByTestId('home-composer');
      await home.waitFor();
      await home.getByTestId('home-env-summary').click();
      const envPanel = page.getByTestId('home-env-panel');
      await envPanel.waitFor({ state: 'visible' });

      const matterTrigger = envPanel.getByTestId('new-session-matter-select');
      await matterTrigger.waitFor({ state: 'visible' });
      assert.equal(await matterTrigger.getAttribute('role'), 'combobox');
      assert.equal(await page.locator('select').count(), 0, 'DOM must contain zero <select>');

      await matterTrigger.click();
      const sheet = page.getByTestId('new-session-matter-select-sheet');
      await sheet.waitFor({ state: 'visible' });

      // Header title & close button >= 44px
      await sheet.getByRole('heading', { name: '选择关联事项', exact: true }).waitFor();
      const closeBox = await sheet.getByTestId('pier-select-sheet-close').boundingBox();
      assert.ok(closeBox && closeBox.width >= 44 && closeBox.height >= 44, 'close button >= 44px');

      // Search input visible (>= 6 options) & zero redundant "事项：" prefix
      const searchInput = sheet.getByTestId('new-session-matter-select-search');
      await searchInput.waitFor({ state: 'visible' });
      const optionMetrics = await sheet.locator('[role="option"]').evaluateAll((els) =>
        els.map((el) => ({
          text: (el.textContent ?? '').trim(),
          height: el.getBoundingClientRect().height,
        })),
      );
      assert.equal(optionMetrics.length, ctx.matters.length + 1);
      for (const opt of optionMetrics) {
        assert.doesNotMatch(opt.text, /事项[：:]/, `redundant prefix found in option: ${opt.text}`);
        assert.ok(opt.height >= 44, `mobile option touch height < 44px: ${JSON.stringify(opt)}`);
      }

      // Theme surface verification
      const sheetBg = await sheet.evaluate((el) => getComputedStyle(el).backgroundColor);
      if (theme === 'dark') {
        assert.notEqual(sheetBg, 'rgb(255, 255, 255)', 'dark mobile sheet must not be white');
      }

      await assertNoHorizontalOverflow(page, `mobile-${theme}-sheet`);
      await page.screenshot({
        path: join(qaDir, `mobile-${theme}-sheet.png`),
        animations: 'disabled',
      });

      // Verify search filtering, empty state, and selection commit on light pass
      if (theme === 'light') {
        await searchInput.fill('远程终端');
        assert.equal(await sheet.locator('[role="option"]').count(), 1);
        await searchInput.fill('不存在的测试词xyz');
        await sheet.getByText('没有匹配的选项', { exact: true }).waitFor();
        await sheet.getByRole('button', { name: '清空搜索' }).click();
        assert.equal(await sheet.locator('[role="option"]').count(), ctx.matters.length + 1);

        await sheet
          .locator(`[role="option"][data-value=${JSON.stringify(targetMatter.id)}]`)
          .click();
        await sheet.waitFor({ state: 'detached' });
        assert.equal(await readPierSelectValue(matterTrigger), targetMatter.id);
        await envPanel.getByTestId('new-session-matter-role-select').waitFor({ state: 'visible' });
      } else {
        await sheet.getByTestId('pier-select-sheet-close').click();
        await sheet.waitFor({ state: 'detached' });
      }

      assert.deepEqual(nativeDialogs, []);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // 2. Desktop 1280x800 (Light & Dark): Floating UI Popover, keyboard nav, Escape layering, and in-app delete confirm
    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        locale: 'zh-CN',
        colorScheme: theme,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      const nativeDialogs: string[] = [];
      page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
      });
      page.on('response', (res) => {
        if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`);
      });
      page.on('dialog', (dialog) => {
        nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
        void dialog.dismiss();
      });

      await page.addInitScript((mode) => {
        localStorage.setItem('ai-pier.theme', mode);
      }, theme);
      await page.goto(`${ctx.base}/#token=${encodeURIComponent(ctx.token)}`);
      await page.locator(`html[data-theme="${theme}"]`).waitFor();

      const home = page.getByTestId('home-composer');
      await home.waitFor();
      await home.getByTestId('home-env-summary').click();
      const envPanel = page.getByTestId('home-env-panel');
      await envPanel.waitFor({ state: 'visible' });

      const matterTrigger = envPanel.getByTestId('new-session-matter-select');
      await matterTrigger.waitFor({ state: 'visible' });
      assert.equal(await page.locator('select').count(), 0, 'DOM must contain zero <select>');

      await matterTrigger.click();
      const popover = page.getByTestId('new-session-matter-select-popover');
      await popover.waitFor({ state: 'visible' });

      const popBox = await popover.boundingBox();
      assert.ok(
        popBox &&
          popBox.x >= 0 &&
          popBox.y >= 0 &&
          popBox.x + popBox.width <= 1280 + 1 &&
          popBox.y + popBox.height <= 800 + 1,
        `desktop ${theme} popover must stay inside viewport: ${JSON.stringify(popBox)}`,
      );

      const popBg = await popover.evaluate((el) => getComputedStyle(el).backgroundColor);
      if (theme === 'dark') {
        assert.notEqual(popBg, 'rgb(255, 255, 255)', 'dark desktop popover must not be white');
      }

      await assertNoHorizontalOverflow(page, `desktop-${theme}-popover`);
      await page.screenshot({
        path: join(qaDir, `desktop-${theme}-popover.png`),
        animations: 'disabled',
      });

      if (theme === 'light') {
        // Escape closes ONLY the select popover, keeping envPanel open
        await page.keyboard.press('Escape');
        await popover.waitFor({ state: 'detached' });
        assert.equal(await envPanel.isVisible(), true, 'parent envPanel must remain open on Esc');

        // Keyboard navigation: open with ArrowDown, move down to first matter, confirm with Enter
        await matterTrigger.focus();
        await page.keyboard.press('ArrowDown');
        await popover.waitFor({ state: 'visible' });
        const firstMatterOptionId = await popover
          .locator('[role="option"]')
          .nth(1)
          .getAttribute('data-value');
        assert.ok(firstMatterOptionId, 'expected a matter option after standalone');
        const firstMatter = ctx.matters.find((m) => m.id === firstMatterOptionId);
        assert.ok(firstMatter, `unknown matter option ${firstMatterOptionId}`);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await popover.waitFor({ state: 'detached' });
        assert.equal(await readPierSelectValue(matterTrigger), firstMatter.id);
        await home
          .getByTestId('home-env-summary')
          .getByText(firstMatter.title, { exact: true })
          .waitFor();

        // Close env panel & verify MatterDrawer delete uses in-app PierConfirmDialog (zero window.confirm!)
        await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
        await envPanel.waitFor({ state: 'hidden' });

        await page.getByTestId('matter-picker-btn').click();
        await page
          .locator(`[data-testid="matter-picker-item"][data-matter-id="${firstMatter.id}"]`)
          .click();
        await page.locator('[data-testid="matter-focus-head"] .matter-focus-title').click();
        const drawer = page.getByTestId('matter-drawer');
        await drawer.waitFor({ state: 'visible' });
        await drawer.getByRole('button', { name: '删除事项', exact: true }).click();
        const confirmDialog = page.getByTestId('matter-delete-confirm-dialog');
        await confirmDialog.waitFor({ state: 'visible' });
        await confirmDialog.getByTestId('matter-delete-confirm-dialog-cancel').click();
        await confirmDialog.waitFor({ state: 'detached' });
      }

      assert.deepEqual(nativeDialogs, []);
      assert.deepEqual(errors, []);
      await context.close();
    }
  },
);
