import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter, Approval, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

test(
  'Cross-view activity projection, stale SSE protection, metadata rename/archive sync, and desktop/mobile attention consistency',
  { timeout: 60_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'ai-pier-presentation-sync-'));
    const journal = new SendJournal(state);
    const events = new EventStore(state);
    const now = Date.now();
    const recentFailAt = new Date(now - 30 * 60 * 1000).toISOString();

    const idResolved = '11111111-1111-4111-8111-111111111111';
    const idApproval = '22222222-2222-4222-8222-222222222222';
    const idWaitingBg = '33333333-3333-4333-8333-333333333333';
    const idFailedStaleWait = '44444444-4444-4444-8444-444444444444';

    const sessionResolved: NativeSession = {
      nativeId: idResolved,
      title: 'Resolved Approval Session',
      cwd: '/tmp/proj-resolved',
      updatedAt: new Date(now - 60_000).toISOString(),
      activity: { state: 'idle' },
    };
    const sessionApproval: NativeSession = {
      nativeId: idApproval,
      title: 'Pending Approval Session',
      cwd: '/tmp/proj-approval',
      updatedAt: new Date(now - 30_000).toISOString(),
      activity: { state: 'waiting-approval', since: new Date(now - 30_000).toISOString() },
    };
    const sessionWaitingBg: NativeSession = {
      nativeId: idWaitingBg,
      title: 'Background Waiting Session',
      cwd: '/tmp/proj-bg',
      updatedAt: new Date(now - 20_000).toISOString(),
      activity: {
        state: 'idle',
        waiting: [{ id: 'w-bg', kind: 'subagent', label: 'worker' }],
      },
    };
    const sessionFailedWithWait: NativeSession = {
      nativeId: idFailedStaleWait,
      title: 'Failed With Leftover Wait',
      cwd: '/tmp/proj-failed',
      updatedAt: recentFailAt,
      activity: {
        state: 'failed',
        since: recentFailAt,
        waiting: [{ id: 'w-stale', kind: 'subagent', label: 'stale' }],
      },
    };

    const allSessions = [sessionResolved, sessionApproval, sessionWaitingBg, sessionFailedWithWait];
    const approvalsByNativeId = new Map<string, Approval[]>([
      [
        idResolved,
        [
          {
            key: 'apr-done',
            title: 'Completed command',
            description: 'Already decided',
            choices: ['accept', 'decline'],
            outcome: 'denied',
          },
        ],
      ],
      [
        idApproval,
        [
          {
            key: 'apr-live',
            title: 'Run deploy script',
            description: 'Needs confirmation',
            choices: ['accept', 'decline'],
          },
        ],
      ],
    ]);

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return allSessions;
      },
      async lookup(id) {
        return allSessions.find((s) => s.nativeId === id) ?? sessionResolved;
      },
      async read(id) {
        const session = allSessions.find((s) => s.nativeId === id) ?? sessionResolved;
        return {
          session,
          messages: [{ id: 'm1', role: 'user', text: session.title }],
          access: { mode: 'reply' },
          acceptsImages: false,
          approvals: approvalsByNativeId.get(id),
        };
      },
      async send() {
        return { nativeId: idResolved };
      },
    };

    const service = new PierService([{ adapter, source: 'S' }], () => true);
    const server = buildServer({
      service,
      journal,
      events,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    const listedInitial = await service.list();
    const fullIdResolved = listedInitial.sessions.find((s) => s.nativeId === idResolved)?.id ?? '';
    const fullIdApproval = listedInitial.sessions.find((s) => s.nativeId === idApproval)?.id ?? '';
    assert.ok(fullIdResolved && fullIdApproval);
    const authHeaders = {
      authorization: `Bearer ${journal.token}`,
      'content-type': 'application/json',
    };

    let browser;
    try {
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });

      // 1. Desktop 1440x900 Light mode verification
      const desktopContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
      });
      await desktopContext.addInitScript(() => {
        localStorage.setItem('ai-pier.theme', 'light');
      });
      const page = await desktopContext.newPage();
      await page.goto(address + '/#token=' + encodeURIComponent(journal.token));

      // Verify Sidebar & ThreadHeader agree on resolved approval (idle, NOT waiting-approval)
      const resolvedRow = page
        .getByTestId('session-row')
        .filter({ hasText: 'Resolved Approval Session' });
      await resolvedRow.waitFor();
      await resolvedRow.click();
      await page
        .getByTestId('thread-title')
        .filter({ hasText: 'Resolved Approval Session' })
        .waitFor();
      assert.equal(
        await page.locator('.thread-head [data-activity="waiting-approval"]').count(),
        0,
        'resolved approval must not render waiting-approval in ThreadHeader',
      );

      // Verify terminal failed session with leftover waiting[] displays Failed, not Waiting
      const failedRow = page
        .getByTestId('session-row')
        .filter({ hasText: 'Failed With Leftover Wait' });
      await failedRow.getByText('执行失败', { exact: true }).waitFor();

      // Verify Running filter includes background waiting session and excludes failed session with leftover wait
      const runningTab = page.locator('.triage-tab', { hasText: '运行中' });
      await runningTab.getByText('1', { exact: true }).waitFor();
      await runningTab.click();
      assert.equal(
        await page
          .getByTestId('session-row')
          .filter({ hasText: 'Background Waiting Session' })
          .count(),
        1,
      );
      assert.equal(
        await page
          .getByTestId('session-row')
          .filter({ hasText: 'Failed With Leftover Wait' })
          .count(),
        0,
      );

      // Verify Attention filter has exactly 2 items (pending approval + recent failure)
      const attentionTab = page.locator('.triage-tab', { hasText: '待介入' });
      await attentionTab.getByText('2', { exact: true }).waitFor();
      await attentionTab.click();
      assert.equal(await page.getByTestId('session-row').count(), 2);

      // Switch back to All and open Pending Approval Session
      await page.locator('.triage-tab', { hasText: '全部' }).click();
      const approvalRow = page
        .getByTestId('session-row')
        .filter({ hasText: 'Pending Approval Session' });
      await approvalRow.click();
      await page.locator('.thread-head [data-activity="waiting-approval"]').waitFor();

      // Resolve approval and refresh catalog/detail to idle
      const resolvedAt = new Date(Date.now() + 5_000).toISOString();
      const staleAt = new Date(Date.now() - 10_000).toISOString();
      approvalsByNativeId.set(idApproval, [
        {
          key: 'apr-live',
          title: 'Run deploy script',
          description: 'Needs confirmation',
          choices: ['accept', 'decline'],
          outcome: 'denied',
        },
      ]);
      sessionApproval.activity = { state: 'idle', since: resolvedAt };
      sessionApproval.updatedAt = resolvedAt;
      events.publishHints(new Map([[fullIdApproval, 'session']]));
      await page.locator('.thread-head [data-activity="idle"]').waitFor();

      // Inject a stale waiting-approval SSE event with an earlier timestamp — must not roll back
      events.appendDeviceEvents('test-stale-sse', 'epoch-1', [
        {
          cwd: '/tmp/proj-approval',
          event: {
            cursor: 1,
            eventId: 'evt-stale-approval',
            agent: 'codex',
            source: 'native',
            sessionId: fullIdApproval,
            type: 'session.activity',
            observedAt: staleAt,
            activity: { state: 'waiting-approval', since: staleAt },
          },
        },
      ]);
      await page.waitForTimeout(300);
      assert.equal(
        await page.locator('.thread-head [data-activity="waiting-approval"]').count(),
        0,
        'stale SSE must not roll back resolved approval in ThreadHeader',
      );
      assert.equal(
        await approvalRow.locator('[data-activity="waiting-approval"]').count(),
        0,
        'stale SSE must not roll back resolved approval in Sidebar',
      );

      // Cross-client rename & archive immediately sync to open ThreadHeader and Sidebar
      await resolvedRow.click();
      await page
        .getByTestId('thread-title')
        .filter({ hasText: 'Resolved Approval Session' })
        .waitFor();

      const renameRes = await fetch(
        `${address}/api/sessions/${encodeURIComponent(fullIdResolved)}`,
        {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ title: 'Synced Renamed Session' }),
        },
      );
      assert.equal(renameRes.status, 200);
      await page
        .getByTestId('thread-title')
        .filter({ hasText: 'Synced Renamed Session' })
        .waitFor();
      await page.getByTestId('session-row').filter({ hasText: 'Synced Renamed Session' }).waitFor();

      const archiveRes = await fetch(
        `${address}/api/sessions/${encodeURIComponent(fullIdResolved)}`,
        {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ archived: true }),
        },
      );
      assert.equal(archiveRes.status, 200);
      await page.getByTestId('archived-section-toggle').getByText('1', { exact: true }).waitFor();

      // Restore approval session back to waiting-approval for mobile badge/filter consistency check
      const pendingAgainAt = new Date(Date.now() + 15_000).toISOString();
      approvalsByNativeId.set(idApproval, [
        {
          key: 'apr-live-2',
          title: 'Run deploy script 2',
          description: 'Needs confirmation',
          choices: ['accept', 'decline'],
        },
      ]);
      sessionApproval.activity = { state: 'waiting-approval', since: pendingAgainAt };
      sessionApproval.updatedAt = pendingAgainAt;
      const refreshRes = await fetch(`${address}/api/sessions/refresh`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      });
      assert.equal(refreshRes.status, 200);
      await desktopContext.close();

      // 2. Mobile 390x844 Dark mode verification
      const mobileContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: 'dark',
      });
      await mobileContext.addInitScript(() => {
        localStorage.setItem('ai-pier.theme', 'dark');
      });
      const mobilePage = await mobileContext.newPage();
      await mobilePage.goto(address + '/#token=' + encodeURIComponent(journal.token));
      await openMobileSessionList(mobilePage);

      const mobileBadge = mobilePage.getByTestId('mobile-tab-attention-badge');
      await mobileBadge.waitFor();
      const badgeCountText = (await mobileBadge.textContent())?.trim();
      assert.equal(badgeCountText, '2', 'mobile tab badge must match effective attention count');

      // Re-tapping active Console tab jumps straight to attention triage filter
      await mobilePage.getByTestId('mobile-tab-console').click();
      await mobilePage.locator('.triage-tab[aria-pressed="true"]', { hasText: '待介入' }).waitFor();
      assert.equal(
        await mobilePage.getByTestId('session-row').count(),
        Number(badgeCountText),
        'filtered attention list count must match mobile badge count exactly',
      );

      await mobileContext.close();
    } finally {
      await browser?.close();
      await server.close();
      events.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);
