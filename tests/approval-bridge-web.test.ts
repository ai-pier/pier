import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, devices, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Decision, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

/**
 * P0 regression: a waiting-approval session with a projected tri-state card
 * must render the card inside the read-only composer state, round-trip the
 * `always` decision, expose the live permission-tier switch, and surface the
 * stale-approval hint when the owning connection is gone.
 */
const WAIT_ID = 'bridge-wait';
const STALE_ID = 'bridge-stale';
const staleAt = '2026-12-19T17:38:09.000Z';

function sessions(): NativeSession[] {
  return [
    {
      nativeId: WAIT_ID,
      title: '审批桥接等待会话',
      cwd: '/tmp/approval-bridge-wait',
      updatedAt: '2026-12-19T17:38:10.000Z',
      activity: { state: 'waiting-approval' },
    },
    {
      nativeId: STALE_ID,
      title: '审批连接失效会话',
      cwd: '/tmp/approval-bridge-stale',
      updatedAt: '2026-12-19T17:42:00.000Z',
      activity: { state: 'idle' },
    },
  ];
}

function messagesFor(id: string): Message[] {
  return [
    { id: id + '-u1', role: 'user', text: '运行测试并批准命令' },
    { id: id + '-a1', role: 'assistant', text: '需要执行 npm test。' },
  ];
}

async function fixture(t: { after: (fn: () => Promise<void> | void) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-approval-web-'));
  const list = sessions();
  const decisions: Array<{ nativeId: string; key: string; decision: Decision }> = [];
  const modeCalls: string[] = [];
  const pending = new Set(['approval-bridge-1']);
  const adapter: Adapter = {
    agent: 'agy',
    async list() {
      return list;
    },
    async lookup(id) {
      const found = list.find((s) => s.nativeId === id);
      assert.ok(found);
      return found;
    },
    async locate(id) {
      const found = list.find((s) => s.nativeId === id);
      assert.ok(found);
      return { nativeId: id, cwd: found.cwd };
    },
    async read(id) {
      const session = list.find((s) => s.nativeId === id);
      assert.ok(session);
      if (id === WAIT_ID) {
        return {
          session,
          messages: messagesFor(id),
          access: { mode: 'read-only', reason: 'Agy CLI 正在等待原生审批。' },
          canReview: true,
          approvals: pending.has('approval-bridge-1')
            ? [
                {
                  key: 'approval-bridge-1',
                  title: 'Agy CLI 请求执行命令',
                  description: 'npm test',
                  choices: ['accept', 'always', 'decline'] as Decision[],
                },
              ]
            : [],
        };
      }
      return {
        session: { ...session, activity: { state: 'idle' } },
        messages: messagesFor(id),
        access: { mode: 'read-only', reason: '原审批连接已失效。' },
        staleApproval: { at: staleAt },
      };
    },
    async permissionModes() {
      return [
        { id: 'default', label: '默认（请求批准）', description: '' },
        { id: 'accept-edits', label: '自动接受编辑', description: '' },
        { id: 'auto', label: '自动模式', description: '' },
      ];
    },
    async setPermissionMode(id, mode) {
      modeCalls.push(mode);
      return { permissionMode: mode };
    },
    async decideApproval(id, key, decision) {
      decisions.push({ nativeId: id, key, decision });
      pending.delete(key);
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
    service: new PierService([{ adapter, source: 'approval-web' }], () => true),
    journal,
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  return {
    home: base + '/#token=' + journal.token,
    decisions,
    modeCalls,
    repend: () => pending.add('approval-bridge-1'),
  };
}

async function openSession(page: Page, home: string, title: string, mobile = false) {
  await page.goto(home);
  if (mobile) await openMobileSessionList(page);
  await page.getByTestId('session-row').first().waitFor({ state: 'visible' });
  const row = page.locator('[data-testid="session-row"]', { hasText: title });
  await row.click();
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    overflow.scrollWidth <= overflow.innerWidth + 1,
    `${label}: horizontal overflow ${overflow.scrollWidth} > ${overflow.innerWidth}`,
  );
}

test(
  'waiting approval projects a tri-state card, always decision round-trips, and the tier switch is usable',
  { timeout: 120_000 },
  async (t) => {
    const ctx = await fixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const errors: string[] = [];

    // Desktop light: the deadlock path must show the card inside the read-only state.
    {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (error) => errors.push(error.message));
      await openSession(page, ctx.home, '审批桥接等待会话');

      const card = page.getByTestId('approval-card');
      await card.waitFor();
      await card.getByText('npm test').waitFor();
      await page.getByTestId('approval-decision-accept').waitFor();
      await page.getByTestId('approval-decision-always').waitFor();
      await page.getByTestId('approval-decision-decline').waitFor();

      // The never-locked live composer remains editable during waiting-approval and hosts the live tier switcher.
      await page.getByTestId('reply-input').waitFor();
      await page.getByTestId('composer-exec-trigger').click();
      const execPanel = page.getByTestId('execution-panel');
      await execPanel.waitFor();
      await execPanel.getByRole('menuitemradio', { name: /自动接受编辑/ }).click();
      {
        const deadline = Date.now() + 10_000;
        while (!ctx.modeCalls.includes('accept-edits') && Date.now() < deadline) {
          await page.waitForTimeout(25);
        }
        assert.ok(
          ctx.modeCalls.includes('accept-edits'),
          'expected accept-edits permission change',
        );
      }
      await page.keyboard.press('Escape');
      await execPanel.waitFor({ state: 'detached' });

      // The always decision reaches the adapter with the tri-state value.
      await page.getByTestId('approval-decision-always').click();
      {
        const deadline = Date.now() + 10_000;
        while (!ctx.decisions.some((item) => item.decision === 'always') && Date.now() < deadline) {
          await page.waitForTimeout(25);
        }
        assert.ok(
          ctx.decisions.some((item) => item.decision === 'always'),
          'expected always approval decision',
        );
      }
      assert.deepEqual(ctx.decisions, [
        { nativeId: WAIT_ID, key: 'approval-bridge-1', decision: 'always' },
      ]);
      assert.deepEqual(ctx.modeCalls, ['accept-edits']);
      await page.getByTestId('approval-card').waitFor({ state: 'detached' });

      await assertNoHorizontalOverflow(page, 'desktop-light-approval');
    }

    // Desktop dark: stale-approval hint is visible and legible.
    {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript(() => localStorage.setItem('ai-pier.theme', 'dark'));
      await openSession(page, ctx.home, '审批连接失效会话');
      const hint = page.getByTestId('stale-approval-hint');
      await hint.waitFor();
      await hint.getByText('原审批请求所在连接已失效').waitFor();
      await assertNoHorizontalOverflow(page, 'desktop-dark-stale');
    }

    // Narrow mobile: card actions and tier switch stay reachable without overflow.
    {
      const page = await browser.newPage({ ...devices['Pixel 7'], locale: 'zh-CN' });
      t.after(() => page.close());
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (error) => errors.push(error.message));
      ctx.repend();
      await openSession(page, ctx.home, '审批桥接等待会话', true);
      await page.getByTestId('approval-card').waitFor();
      await page.getByTestId('approval-decision-always').waitFor({ state: 'visible' });
      await page.getByTestId('composer-exec-trigger').waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, 'mobile-approval');
    }

    assert.deepEqual(errors, []);
  },
);
