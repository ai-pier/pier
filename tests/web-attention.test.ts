import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

test(
  'Failed attention states can be dismissed individually or in bulk, survive metadata updatedAt drift, exclude paused/stale history, and sync across clients',
  { timeout: 60_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'ai-pier-attention-'));
    const journal = new SendJournal(state);
    const now = Date.now();
    const recentFailAtA = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    const recentFailAtB = new Date(now - 60 * 60 * 1000).toISOString();
    const pausedAt = new Date(now - 30 * 60 * 1000).toISOString();
    const staleFailAt = new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString();

    const failedA = '11111111-1111-4111-8111-111111111111';
    const failedB = '22222222-2222-4222-8222-222222222222';
    const pausedC = '33333333-3333-4333-8333-333333333333';
    const staleD = '44444444-4444-4444-8444-444444444444';
    const sessionA: NativeSession = {
      nativeId: failedA,
      title: '近期失败任务 A',
      cwd: '/tmp/proj-a',
      updatedAt: recentFailAtA,
      activity: { state: 'failed', since: recentFailAtA },
    };
    const sessionB: NativeSession = {
      nativeId: failedB,
      title: '近期失败任务 B',
      cwd: '/tmp/proj-b',
      updatedAt: recentFailAtB,
      activity: { state: 'failed', since: recentFailAtB },
    };
    const sessionPaused: NativeSession = {
      nativeId: pausedC,
      title: '手动暂停任务 C',
      cwd: '/tmp/proj-c',
      updatedAt: pausedAt,
      activity: { state: 'interrupted', since: pausedAt },
    };
    const sessionStale: NativeSession = {
      nativeId: staleD,
      title: '陈旧失败任务 D',
      cwd: '/tmp/proj-d',
      updatedAt: staleFailAt,
      activity: { state: 'failed', since: staleFailAt },
    };
    const allSessions = [sessionA, sessionB, sessionPaused, sessionStale];
    const mcp = journal.sessionMcp('S', () => ({}));
    mcp.remember(failedA, 'read-write');
    const adapter: Adapter = {
      agent: 'codex',
      pierMcpAccess: (id) => mcp.access(id),
      async list() {
        return allSessions;
      },
      async lookup(id) {
        return allSessions.find((s) => s.nativeId === id) ?? sessionA;
      },
      async read(id) {
        const session = allSessions.find((s) => s.nativeId === id) ?? sessionA;
        return {
          session,
          messages: [{ id: 'm1', role: 'user', text: session.title }],
          access: { mode: 'reply' },
          acceptsImages: false,
        };
      },
      async send() {
        return { nativeId: failedA };
      },
    };
    const service = new PierService([{ adapter, source: 'S' }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    let browser;
    try {
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
      await page.goto(address + '/#token=' + encodeURIComponent(journal.token));

      // Unified chronological list (no 协作会话 section split), without noisy sidebar 可协作 tag
      assert.equal(await page.getByRole('region', { name: '协作会话' }).count(), 0);
      const failedRow = page.getByTestId('session-row').filter({ hasText: '近期失败任务 A' });
      await failedRow.waitFor();
      assert.equal(await failedRow.getByTestId('session-collaboration').count(), 0);
      // Manually paused session still displays its own 已中断 badge in the full list
      await page
        .getByTestId('session-row')
        .filter({ hasText: '手动暂停任务 C' })
        .getByText('已中断', { exact: true })
        .waitFor();

      // Collapsible filter tray opens smoothly with custom SelectMenu options
      await page.getByTestId('sidebar-filter-toggle').click();
      await page.getByTestId('sidebar-group-select').click();
      await page.getByRole('option', { name: /按项目/ }).click();
      await page.getByRole('region', { name: 'proj-a' }).waitFor();
      await page.getByTestId('sidebar-group-select').click();
      await page.getByRole('option', { name: /按时间/ }).click();
      await page.getByTestId('sidebar-filter-toggle').click();

      // Attention triage counts ONLY the 2 recent failed sessions (excludes paused C & stale >72h D)
      const attentionTab = page.locator('.triage-tab', { hasText: '待介入' });
      await attentionTab.getByText('2', { exact: true }).waitFor();
      await attentionTab.click();
      await page.getByTestId('attention-clear-bar').waitFor();
      assert.equal(
        await page.getByTestId('session-row').filter({ hasText: '手动暂停任务 C' }).count(),
        0,
      );
      assert.equal(
        await page.getByTestId('session-row').filter({ hasText: '陈旧失败任务 D' }).count(),
        0,
      );

      // Dismiss one individually
      await page
        .locator('.session-item', { hasText: '近期失败任务 A' })
        .getByTestId('session-dismiss-btn')
        .click();
      await attentionTab.getByText('1', { exact: true }).waitFor();

      // Clear remaining failed item via one-click batch clear
      await page.getByTestId('attention-clear-all').click();
      await page.getByText('暂无待介入会话。', { exact: true }).waitFor();
      await page.getByTestId('attention-dismissed-foot').waitFor();
      // Switching away from attention while count is 0 hides the 待介入 tab on demand
      await page.locator('.triage-tab', { hasText: '全部' }).click();
      assert.equal(await attentionTab.count(), 0);

      // Simulate Codex writing thread_settings_applied metadata (updatedAt advances while activity.since stays unchanged!)
      sessionA.updatedAt = new Date(now + 10_000).toISOString();

      // Open a brand new browser context (simulating another device) -> dismissals persist AND survive updatedAt drift!
      const secondContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const phone = await secondContext.newPage();
      await phone.goto(address + '/#token=' + encodeURIComponent(journal.token));
      await openMobileSessionList(phone);
      await phone.getByTestId('session-row').first().waitFor();
      assert.equal(await phone.getByTestId('sidebar-new-chat').isVisible(), false);
      assert.equal(await phone.getByTestId('mobile-new-chat-fab').isVisible(), true);
      // Attention tab stays hidden on demand while 0 items need attention
      assert.equal(await phone.locator('.triage-tab', { hasText: '待介入' }).count(), 0);

      // Now simulate a genuinely NEW failure on sessionA (activity.since advances!) -> MUST resurface!
      const newerFailAt = new Date(now + 20_000).toISOString();
      sessionA.activity = { state: 'failed', since: newerFailAt };
      sessionA.updatedAt = newerFailAt;
      await phone.getByRole('button', { name: '刷新', exact: true }).click();
      const phoneAttentionTab = phone.locator('.triage-tab', { hasText: '待介入' });
      await phoneAttentionTab.getByText('1').waitFor();
      await phoneAttentionTab.click();
      await phone.getByTestId('session-row').filter({ hasText: '近期失败任务 A' }).waitFor();

      // Restore brings both failed items back cleanly
      await phone.getByTestId('attention-restore-all').click();
      await phoneAttentionTab.getByText('2').waitFor();
      await phone.getByTestId('session-row').filter({ hasText: '近期失败任务 A' }).click();
      await phone.getByTestId('thread-alert').click();
      await phone.getByTestId('thread-dismiss-attention').click();
      await phone.getByTestId('thread-alert').waitFor({ state: 'detached' });
      await phone.locator('.thread-attention-count').filter({ hasText: /^1$/ }).waitFor();
      await secondContext.close();
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);
