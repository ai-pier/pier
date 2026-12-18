import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, devices, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

const since = new Date(Date.now() - 42_000).toISOString();

function sessions(): NativeSession[] {
  return [
    {
      nativeId: 'wait-idle',
      title: '后台子代理评审',
      cwd: '/tmp/pier-wait-idle',
      updatedAt: new Date().toISOString(),
      activity: {
        state: 'idle',
        waiting: [
          { kind: 'subagent', id: 'agent-1', label: 'Review the patch', since },
          { kind: 'task', id: 'bash-1', label: 'Run targeted tests', count: 2, since },
        ],
      },
    },
    {
      nativeId: 'wait-running',
      title: '前台调研中',
      cwd: '/tmp/pier-wait-running',
      updatedAt: new Date().toISOString(),
      activity: {
        state: 'running',
        since,
        waiting: [{ kind: 'subagent', id: 'agent-2', label: 'Research alternatives', since }],
      },
    },
  ];
}

function messagesFor(id: string): Message[] {
  return [
    { id: id + '-u1', role: 'user', text: '请在后台完成评审并跑测试' },
    { id: id + '-a1', role: 'assistant', text: '好的，我先派出子代理并运行定向测试。' },
  ];
}

async function fixture(t: { after: (fn: () => Promise<void> | void) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wait-web-'));
  const list = sessions();
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return list;
    },
    async lookup(id) {
      const found = list.find((s) => s.nativeId === id);
      assert.ok(found);
      return found;
    },
    async read(id) {
      const session = list.find((s) => s.nativeId === id);
      assert.ok(session);
      return { session, messages: messagesFor(id), access: { mode: 'reply' } };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
  };
  const journal = new SendJournal(dir);
  const server = buildServer({
    service: new PierService([{ adapter, source: 'wait-web' }], () => true),
    journal,
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  return { home: base + '/#token=' + journal.token };
}

async function openIdle(page: Page, home: string, mobile: boolean) {
  await page.goto(home);
  if (mobile) {
    await page.getByTestId('mobile-sidebar-toggle').waitFor();
    await page.getByTestId('mobile-sidebar-toggle').click();
  }
  await page.getByTestId('session-row').first().waitFor({ state: 'visible' });
  const row = page.locator('[data-testid="session-row"]', { hasText: '后台子代理评审' });
  await row.click();
  await page.locator('[data-waiting-line]').first().waitFor();
  return row;
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return { scrollWidth: doc.scrollWidth, innerWidth: window.innerWidth };
  });
  assert.ok(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `${label}: horizontal overflow ${overflow.scrollWidth} > ${overflow.innerWidth}`,
  );
}

async function saveShot(page: Page, name: string) {
  const dir = process.env.PIER_SAVE_SCREENSHOTS_DIR;
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), fullPage: false });
}

test(
  'waiting events render bilingual badges, expandable details and safe geometry',
  { timeout: 120_000 },
  async (t) => {
    const { home } = await fixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const errors: string[] = [];

    // 1440px light, Chinese: sidebar + header badge, line, details, composer stays usable.
    {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(8000);
      page.on('pageerror', (error) => errors.push(error.message));
      const row = await openIdle(page, home, false);

      const sideBadge = row.locator('[data-activity="waiting"]');
      assert.equal(await sideBadge.count(), 1);
      assert.equal(await sideBadge.getAttribute('data-waiting-count'), '3');
      const headBadge = page.locator('.thread-head [data-activity="waiting"]');
      await headBadge.waitFor();
      assert.equal(await headBadge.getAttribute('data-waiting-count'), '3');

      const line = page.locator('[data-waiting-line]').first();
      assert.equal(await line.getAttribute('data-waiting-count'), '3');
      await line
        .locator('.flow-waiting-label')
        .filter({ hasText: '等待子代理 · Review the patch' })
        .waitFor();
      await line.locator('.flow-waiting-clock').first().waitFor();

      const toggle = line.getByRole('button', { name: /等待子代理/ });
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await toggle.click();
      await line.locator('.flow-waiting-detail').waitFor();
      await line
        .locator('[data-waiting-kind="subagent"]')
        .filter({ hasText: 'Review the patch' })
        .waitFor();
      const taskRow = line
        .locator('[data-waiting-kind="task"]')
        .filter({ hasText: 'Run targeted tests' });
      await taskRow.waitFor();
      assert.match((await taskRow.textContent()) ?? '', /后台任务/);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');

      // Idle parent + background wait must not lock the composer.
      const draft = page.getByTestId('reply-input');
      assert.equal(await draft.isDisabled(), false);
      await draft.fill('继续');
      assert.equal(await page.getByTestId('send').isDisabled(), false);

      await assertNoHorizontalOverflow(page, 'desktop-light');
      const box = await line.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 1440, 'waiting line inside viewport');
      await saveShot(page, 'waiting-1440-light-zh');
    }

    // 1440px dark: theme attribute and readable contrast.
    {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(8000);
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript(() => localStorage.setItem('ai-pier.theme', 'dark'));
      await openIdle(page, home, false);
      await page.locator('html[data-theme="dark"]').waitFor();
      const contrast = await page
        .locator('[data-waiting-line] .flow-waiting-label')
        .evaluate((node) => {
          const label = getComputedStyle(node);
          const body = getComputedStyle(document.body);
          return { color: label.color, background: body.backgroundColor };
        });
      const luminance = (rgb: string) => {
        const match = rgb.match(/\d+/g)!.map(Number);
        const channels = match.slice(0, 3).map((value) => {
          const c = value / 255;
          return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
      };
      const ratio = (luminance(contrast.color) + 0.05) / (luminance(contrast.background) + 0.05);
      assert.ok(ratio >= 4.5, `dark waiting label contrast ${ratio.toFixed(2)}`);
      await assertNoHorizontalOverflow(page, 'desktop-dark');
      await saveShot(page, 'waiting-1440-dark-zh');
    }

    // English locale via query parameter.
    {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(8000);
      page.on('pageerror', (error) => errors.push(error.message));
      await openIdle(page, home.replace('/#', '/?lang=en#'), false);
      const line = page.locator('[data-waiting-line]').first();
      await line
        .locator('.flow-waiting-label')
        .filter({ hasText: 'Waiting for subagent · Review the patch' })
        .waitFor();
      await line.getByRole('button', { name: /Waiting for subagent/ }).click();
      const taskKind = line.locator('[data-waiting-kind="task"] .flow-waiting-detail-kind');
      await taskKind.getByText('background tasks').waitFor();
      await saveShot(page, 'waiting-1440-light-en');
    }

    // 390px mobile light and dark: drawer navigation and no overflow.
    for (const theme of ['light', 'dark'] as const) {
      const page = await browser.newPage({
        ...devices['Pixel 7'],
        viewport: { width: 390, height: 844 },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(8000);
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript((value) => localStorage.setItem('ai-pier.theme', value), theme);
      await openIdle(page, home, true);
      if (theme === 'dark') await page.locator('html[data-theme="dark"]').waitFor();
      const line = page.locator('[data-waiting-line]').first();
      await line
        .locator('.flow-waiting-label')
        .filter({ hasText: '等待子代理 · Review the patch' })
        .waitFor();
      const box = await line.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `mobile line bounds ${theme}`);
      await assertNoHorizontalOverflow(page, `mobile-${theme}`);
      assert.equal(await page.getByTestId('reply-input').isDisabled(), false);
      await saveShot(page, `waiting-390-${theme}`);
    }

    // Blocking foreground wait keeps the running bar alongside the waiting line.
    {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(8000);
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(home);
      await page.getByTestId('session-row').first().waitFor();
      await page.locator('[data-testid="session-row"]', { hasText: '前台调研中' }).click();
      const bar = page.locator('[data-running-bar][data-activity="running"]');
      await bar.waitFor();
      await bar.getByText('正在工作').waitFor();
      await page
        .locator('[data-waiting-line]')
        .first()
        .locator('.flow-waiting-label')
        .filter({ hasText: '等待子代理 · Research alternatives' })
        .waitFor();
      await assertNoHorizontalOverflow(page, 'running');
      await saveShot(page, 'waiting-running-1440');
    }

    assert.deepEqual(errors, []);
  },
);
