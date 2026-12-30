import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import {
  formatMentionEnvelope,
  isSessionUnreadByCursor,
  type Adapter,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 8_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.ok(await check(), `condition not met within ${timeoutMs}ms`);
}

test(
  'Track 112-A real dual-device E2E (Desktop 1440px light + Mobile 390px dark): bidirectional read sync, drawer attribution, +4m clock skew immunity, offline PWA resume, and Attention SSE sync with principal isolation',
  { timeout: 90_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'ai-pier-track112a-e2e-'));
    const journal = new SendJournal(state);
    const events = new EventStore(state);
    const now = Date.now();

    const s1CompletedAt = new Date(now - 10 * 60_000).toISOString();
    const s2CompletedAt = new Date(now - 9 * 60_000).toISOString();
    const s3CompletedAt = new Date(now - 8 * 60_000).toISOString();
    const s4CompletedAt = new Date(now - 7 * 60_000).toISOString();
    const failAt = new Date(now - 5 * 60_000).toISOString();

    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    const id3 = '33333333-3333-4333-8333-333333333333';
    const id4 = '44444444-4444-4444-8444-444444444444';
    const idFail = '55555555-5555-4555-8555-555555555555';

    const sourceId = 'codex.000000000000000000000000';

    type TestNativeSession = NativeSession & { lastCompletedAt?: string };
    const session1: TestNativeSession = {
      nativeId: id1,
      title: '双端互读会话 A',
      cwd: '/tmp/proj-a',
      updatedAt: s1CompletedAt,
      lastCompletedAt: s1CompletedAt,
      activity: { state: 'idle' },
    };
    const session2: TestNativeSession = {
      nativeId: id2,
      title: '桌面阅读会话 B',
      cwd: '/tmp/proj-b',
      updatedAt: s2CompletedAt,
      lastCompletedAt: s2CompletedAt,
      activity: { state: 'idle' },
    };
    const session3: TestNativeSession = {
      nativeId: id3,
      title: '抽屉对照会话 C',
      cwd: '/tmp/proj-c',
      updatedAt: s3CompletedAt,
      lastCompletedAt: s3CompletedAt,
      activity: { state: 'idle' },
    };
    const session4: TestNativeSession = {
      nativeId: id4,
      title: '时钟偏移测试会话 D',
      cwd: '/tmp/proj-d',
      updatedAt: s4CompletedAt,
      lastCompletedAt: s4CompletedAt,
      activity: { state: 'idle' },
    };
    const sessionFail: NativeSession = {
      nativeId: idFail,
      title: '跨端失败提醒 E',
      cwd: '/tmp/proj-e',
      updatedAt: failAt,
      activity: { state: 'failed', since: failAt },
    };

    const allSessions = [session1, session2, session3, session4, sessionFail];
    let mentionToS3 = '';

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return allSessions.map((s) => ({ ...s }));
      },
      async lookup(id) {
        const match = allSessions.find((s) => s.nativeId === id) ?? session1;
        return { ...match };
      },
      async read(id) {
        const match = allSessions.find((s) => s.nativeId === id) ?? session1;
        const messages =
          id === id1
            ? [
                {
                  id: 'm-1',
                  role: 'user' as const,
                  text: mentionToS3,
                },
                {
                  id: 'm-2',
                  role: 'assistant' as const,
                  text: '主会话 A 已完成第一轮回复。',
                },
              ]
            : [
                { id: `u-${id}`, role: 'user' as const, text: match.title },
                { id: `a-${id}`, role: 'assistant' as const, text: `${match.title} 回复完成。` },
              ];
        return {
          session: { ...match },
          messages,
          access: { mode: 'reply' },
          acceptsImages: false,
        };
      },
      async send(id) {
        return { nativeId: id };
      },
    };

    const service = new PierService([{ adapter, source: sourceId }], () => true);
    const initialList = await service.list();
    const idByNative = new Map(initialList.sessions.map((s) => [s.nativeId, s.id]));
    const resolvedId = (nativeId: string) => {
      const id = idByNative.get(nativeId);
      assert.ok(id, `missing session id for ${nativeId}`);
      return id;
    };
    mentionToS3 = formatMentionEnvelope('请对照查看', [
      {
        sessionId: resolvedId(id3),
        title: session3.title,
        agent: 'codex',
        hasSummary: false,
      },
    ]);
    const server = buildServer({
      service,
      journal,
      events,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (typeof user === 'string' && user) return { id: user, role: 'user' as const };
          return undefined;
        },
        authorizeSession() {
          return true;
        },
      },
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    const authedUrl = `${address}/#token=${encodeURIComponent(journal.token)}`;

    let browser;
    try {
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });

      // Separate BrowserContexts for Desktop (1440px, light) and Mobile (390px, dark)
      // so localStorage, cookies, and SSE connections are genuinely isolated per device.
      const desktopCtx = await browser.newContext({
        viewport: { width: 1440, height: 960 },
        colorScheme: 'light',
      });
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        colorScheme: 'dark',
      });
      // Inject +4 minute client clock skew on Mobile to prove P0-02 immunity!
      await mobileCtx.addInitScript(() => {
        const SKEW_MS = 4 * 60 * 1000;
        const RealDate = Date;
        const origNow = RealDate.now.bind(RealDate);
        class SkewedDate extends RealDate {
          constructor(...args: unknown[]) {
            if (args.length === 0) {
              super(origNow() + SKEW_MS);
            } else {
              super(...(args as [number]));
            }
          }
          static override now() {
            return origNow() + SKEW_MS;
          }
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as unknown as { Date: typeof Date }).Date = SkewedDate as unknown as typeof Date;
      });

      const desktop = await desktopCtx.newPage();
      const mobile = await mobileCtx.newPage();

      await desktop.goto(authedUrl);
      await mobile.goto(authedUrl);
      await openMobileSessionList(mobile);

      await desktop.getByTestId('session-row').filter({ hasText: session1.title }).waitFor();
      await mobile.getByTestId('session-row').filter({ hasText: session1.title }).waitFor();

      // 1. Mobile (+4m skewed clock) reads S4 -> server cursor anchored strictly to s4CompletedAt (NOT +4m)
      await mobile.getByTestId('session-row').filter({ hasText: session4.title }).click();
      await mobile.getByText(`${session4.title} 回复完成。`).waitFor();
      await waitForCondition(async () => {
        const cursors = await journal.readCursors.get('admin', [resolvedId(id4)]);
        return cursors[resolvedId(id4)] === s4CompletedAt;
      });
      const s4CursorAfterMobileRead = (await journal.readCursors.get('admin', [resolvedId(id4)]))[
        resolvedId(id4)
      ];
      assert.equal(s4CursorAfterMobileRead, s4CompletedAt);
      // A subsequent reply 60s later MUST remain unread (never swallowed by +4m phone clock!)
      const s4NextReplyAt = new Date(Date.parse(s4CompletedAt) + 60_000).toISOString();
      assert.equal(isSessionUnreadByCursor(s4NextReplyAt, s4CursorAfterMobileRead), true);

      // 2. Desktop reads S2 -> persisted cursor advances to s2CompletedAt
      await desktop.getByTestId('session-row').filter({ hasText: session2.title }).click();
      await desktop.getByText(`${session2.title} 回复完成。`).waitFor();
      await waitForCondition(async () => {
        const cursors = await journal.readCursors.get('admin', [resolvedId(id2)]);
        return cursors[resolvedId(id2)] === s2CompletedAt;
      });

      // 3. P0-01 Side-pane drawer reading attribution:
      // Desktop opens S1 in main pane -> S1 marked read at s1CompletedAt
      await desktop.getByTestId('session-row').filter({ hasText: session1.title }).click();
      await desktop.getByText('主会话 A 已完成第一轮回复。').waitFor();
      await waitForCondition(async () => {
        const cursors = await journal.readCursors.get('admin', [resolvedId(id1)]);
        return cursors[resolvedId(id1)] === s1CompletedAt;
      });

      // Desktop clicks mention chip inside the thread to open S3 in the side-pane drawer
      await desktop.locator('main.thread button', { hasText: session3.title }).first().click();
      const sidePane = desktop.getByTestId('pier-side-pane');
      await sidePane.waitFor();
      await sidePane.getByText(`${session3.title} 回复完成。`).waitFor();

      // While S3 is active in drawer, S1 receives a NEW completed reply in the background!
      const s1NewReplyAt = new Date(Date.parse(s1CompletedAt) + 120_000).toISOString();
      session1.lastCompletedAt = s1NewReplyAt;
      session1.updatedAt = s1NewReplyAt;

      // S3 MUST be marked read via the drawer's SessionThreadPane
      await waitForCondition(async () => {
        const cursors = await journal.readCursors.get('admin', [resolvedId(id3)]);
        return cursors[resolvedId(id3)] === s3CompletedAt;
      });
      // Give any erroneous background sync a chance to fire, then assert S1 was NOT falsely marked read!
      await new Promise((resolve) => setTimeout(resolve, 350));
      const s1CursorWhileInDrawer = (await journal.readCursors.get('admin', [resolvedId(id1)]))[
        resolvedId(id1)
      ];
      assert.equal(
        s1CursorWhileInDrawer,
        s1CompletedAt,
        'Background main pane S1 must NOT be marked read while user is reading S3 in side-pane drawer',
      );
      assert.equal(isSessionUnreadByCursor(s1NewReplyAt, s1CursorWhileInDrawer), true);

      // 4. P0-05 Cross-device Attention dismiss & restore via real SSE (zero page reload!)
      // Return Mobile to list and open Attention tab on both devices
      await openMobileSessionList(mobile);
      const desktopAttentionTab = desktop.locator('.triage-tab', { hasText: '待介入' });
      const mobileAttentionTab = mobile.locator('.triage-tab', { hasText: '待介入' });
      await desktopAttentionTab.getByText('1', { exact: true }).waitFor();
      await mobileAttentionTab.getByText('1', { exact: true }).waitFor();

      // Mobile dismisses failed session E -> Desktop automatically updates to 0 (tab disappears) via SSE!
      await mobileAttentionTab.click();
      await mobile
        .locator('.session-item', { hasText: sessionFail.title })
        .getByTestId('session-dismiss-btn')
        .click();
      await mobile.getByText('暂无待介入会话。', { exact: true }).waitFor();
      await desktopAttentionTab.waitFor({ state: 'detached', timeout: 8_000 });

      // Meanwhile, another principal ('other-user') is strictly isolated (still sees 0 dismissals for itself)
      const otherPrincipalRes = await server.inject({
        method: 'GET',
        url: '/api/principal/state',
        headers: { 'x-test-user': 'other-user' },
      });
      assert.equal(otherPrincipalRes.statusCode, 200);
      assert.deepEqual(otherPrincipalRes.json().attentionDismissals, {});
      assert.equal(otherPrincipalRes.json().attentionRevision, 0);

      // Mobile clicks Restore -> Desktop automatically regains 待介入 = 1 via SSE!
      await mobile.getByTestId('attention-restore-all').click();
      await desktopAttentionTab.getByText('1', { exact: true }).waitFor({ timeout: 8_000 });

      // 5. P0-04 Offline -> Online / PWA resume alignment:
      // Mobile goes offline while Desktop dismisses failed session E
      await mobileCtx.setOffline(true);
      await desktopAttentionTab.click();
      await desktop
        .locator('.session-item', { hasText: sessionFail.title })
        .getByTestId('session-dismiss-btn')
        .click();
      await desktop.getByText('暂无待介入会话。', { exact: true }).waitFor();

      // Mobile comes back online and triggers online/visibility resume -> automatically aligns dismissal!
      await mobileCtx.setOffline(false);
      await mobile.evaluate(() => {
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await mobile.getByText('暂无待介入会话。', { exact: true }).waitFor({ timeout: 8_000 });

      await Promise.all([desktopCtx.close(), mobileCtx.close()]);
    } finally {
      await browser?.close();
      await server.close();
      events.close();
      journal.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);
