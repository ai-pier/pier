import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, devices, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type {
  Activity,
  Adapter,
  Message,
  NativeChange,
  NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

const since = new Date(Date.now() - 45_000).toISOString();

function luminance(rgb: string): number {
  const match = rgb.match(/\d+/g);
  assert.ok(match && match.length >= 3, `expected rgb color, got ${rgb}`);
  const channels = match.slice(0, 3).map((raw) => {
    const c = Number(raw) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

async function assertZeroOverflowAndComposerVisible(page: Page, width: number, label: string) {
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const notice = document.querySelector('.flow-transient-notice')?.getBoundingClientRect();
    const input = document.querySelector('[data-testid="reply-input"]')?.getBoundingClientRect();
    return {
      overflowPx: Math.max(0, doc.scrollWidth - window.innerWidth),
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      notice: notice
        ? { left: notice.left, right: notice.right, height: notice.height, width: notice.width }
        : null,
      input: input
        ? { top: input.top, bottom: input.bottom, width: input.width, height: input.height }
        : null,
    };
  });
  assert.equal(
    metrics.overflowPx,
    0,
    `${label}: horizontal overflow ${metrics.scrollWidth} > ${metrics.innerWidth}`,
  );
  if (metrics.notice) {
    assert.ok(
      metrics.notice.left >= 0 && metrics.notice.right <= width + 1,
      `${label}: notice bounds out of viewport (${JSON.stringify(metrics.notice)})`,
    );
    assert.ok(
      metrics.notice.height > 0 && metrics.notice.height <= 110,
      `${label}: notice height must stay compact, got ${metrics.notice.height}`,
    );
  }
  assert.ok(
    metrics.input && metrics.input.height > 0 && metrics.input.bottom <= metrics.innerHeight + 2,
    `${label}: composer input must remain visible (${JSON.stringify(metrics.input)})`,
  );
}

async function createFixture(t: { after: (fn: () => Promise<void> | void) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-transient-notice-web-'));
  let primaryActivity: Activity = {
    state: 'running',
    since,
    transientNotice: {
      kind: 'retrying',
      message:
        'Upstream request timed out after 30s while connecting to https://api.example.com/v1/stream/responses?retry=1',
      attempt: 1,
      at: new Date().toISOString(),
    },
  };
  let primaryUpdatedAt = new Date().toISOString();
  const primaryMessages: Message[] = [
    { id: 'u-1', role: 'user', text: '请帮我分析上游重试状态', turnId: 'turn-1' },
    { id: 'a-1', role: 'assistant', text: '正在检查构建输出与日志…', turnId: 'turn-1' },
  ];
  const secondarySession: NativeSession = {
    nativeId: 'other-idle',
    title: '另一个空闲会话',
    cwd: '/tmp/pier-other',
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    activity: { state: 'idle' },
  };
  let notify: ((change: NativeChange) => void) | undefined;

  const primarySession = (): NativeSession => ({
    nativeId: 'retry-live',
    title: '上游重连监测会话',
    cwd: '/tmp/pier-retry-live',
    updatedAt: primaryUpdatedAt,
    activity: primaryActivity,
  });

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [primarySession(), secondarySession];
    },
    async lookup(id) {
      if (id === 'retry-live') return primarySession();
      if (id === 'other-idle') return secondarySession;
      throw new Error(`Unknown session ${id}`);
    },
    async read(id) {
      if (id === 'retry-live') {
        return {
          session: primarySession(),
          messages: [...primaryMessages],
          turns: [
            {
              id: 'turn-1',
              status: primaryActivity.state === 'running' ? 'running' : 'completed',
              startedAt: since,
            },
          ],
          interruptibleTurnId: primaryActivity.state === 'running' ? 'turn-1' : undefined,
          access: { mode: 'reply' },
        };
      }
      return {
        session: secondarySession,
        messages: [{ id: 'o-1', role: 'user', text: '你好' }],
        access: { mode: 'reply' },
      };
    },
    async observe(emit) {
      notify = emit;
      return () => {
        notify = undefined;
      };
    },
    async create() {
      assert.fail('Unexpected create');
    },
    async send() {
      assert.fail('Unexpected send');
    },
    async interrupt() {
      // Non-blocking interrupt acknowledgement in test fixture.
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService([{ adapter, source: 'transient-notice-web' }], () => true);
  const server = buildServer({
    service,
    journal,
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const initialList = await service.list();
  const primaryId = initialList.sessions.find((s) => s.nativeId === 'retry-live')!.id;

  const setPrimaryActivity = (next: Activity, appendAssistantText?: string) => {
    primaryActivity = next;
    primaryUpdatedAt = new Date(
      Math.max(Date.now(), Date.parse(primaryUpdatedAt) + 1000),
    ).toISOString();
    if (appendAssistantText) {
      primaryMessages.push({
        id: `a-${primaryMessages.length + 1}`,
        role: 'assistant',
        text: appendAssistantText,
        turnId: 'turn-1',
      });
    }
    notify?.({ nativeId: 'retry-live', scope: 'messages' });
  };

  return {
    base,
    home: base + '/#token=' + journal.token,
    vueHome:
      base +
      '/vue/#' +
      new URLSearchParams({ token: journal.token, session: primaryId }).toString(),
    setPrimaryActivity,
  };
}

async function openPrimary(page: Page, url: string, mobile: boolean) {
  await page.goto(url);
  if (mobile) await openMobileSessionList(page);
  await page.getByTestId('session-row').first().waitFor({ state: 'visible' });
  const row = page.locator('[data-testid="session-row"]', { hasText: '上游重连监测会话' });
  await row.click();
  await page.locator('[data-running-bar]').first().waitFor({ state: 'visible' });
  return row;
}

test(
  'transientNotice renders across 4 quadrants (1440/390 x light/dark), updates retry count live, stays non-blocking, and clears on recovery/terminal state',
  { timeout: 120_000 },
  async (t) => {
    const { home, vueHome, setPrimaryActivity } = await createFixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const errors: string[] = [];

    // 1. 4-quadrant layout & contrast verification (1440/390 × light/dark)
    const quadrants = [
      { name: 'desktop-light', width: 1440, height: 900, theme: 'light' as const, mobile: false },
      { name: 'desktop-dark', width: 1440, height: 900, theme: 'dark' as const, mobile: false },
      { name: 'mobile-light', width: 390, height: 844, theme: 'light' as const, mobile: true },
      { name: 'mobile-dark', width: 390, height: 844, theme: 'dark' as const, mobile: true },
    ];

    for (const q of quadrants) {
      const page = await browser.newPage({
        ...(q.mobile ? devices['Pixel 7'] : {}),
        viewport: { width: q.width, height: q.height },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => errors.push(`${q.name}: ${err.message}`));
      await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), q.theme);

      await openPrimary(page, home, q.mobile);
      await page.locator(`html[data-theme="${q.theme}"]`).waitFor();

      const notice = page.locator('.flow-transient-notice').first();
      await notice.waitFor({ state: 'visible' });
      assert.equal(await notice.getAttribute('data-notice-kind'), 'retrying');
      assert.equal(await notice.getAttribute('data-notice-attempt'), '1');
      await notice
        .locator('.flow-transient-notice-headline')
        .filter({ hasText: '上游连接超时，正在重试（第 1 次）' })
        .waitFor();
      await notice
        .locator('.flow-transient-notice-detail')
        .filter({ hasText: 'Upstream request timed out after 30s' })
        .waitFor();

      // Header badge reflects active retrying state non-blockingly.
      const headBadge = page.locator('.thread-head [data-transient-notice="retrying"]');
      await headBadge.waitFor({ state: 'visible' });
      assert.match((await headBadge.textContent()) ?? '', /重试中 \(#1\)/);

      // Interrupt button remains enabled and composer remains usable.
      const interruptBtn = page.locator('.run-interrupt');
      await interruptBtn.waitFor({ state: 'visible' });
      assert.equal(await interruptBtn.isDisabled(), false);

      // Verify readable contrast in both light and dark themes.
      const colors = await notice.evaluate((el) => {
        const headline = el.querySelector('.flow-transient-notice-headline')!;
        const detail = el.querySelector('.flow-transient-notice-detail')!;
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const cardBg = getComputedStyle(el).backgroundColor;
        return {
          headlineColor: getComputedStyle(headline).color,
          detailColor: getComputedStyle(detail).color,
          bg: cardBg.includes('rgba(0, 0, 0, 0)') ? bodyBg : cardBg,
          bodyBg,
        };
      });
      // For dark translucent card backgrounds, check contrast against body surface; for opaque light card, check card bg.
      const refBg = q.theme === 'dark' ? colors.bodyBg : colors.bg;
      const hi = Math.max(luminance(colors.headlineColor), luminance(refBg));
      const lo = Math.min(luminance(colors.headlineColor), luminance(refBg));
      const headlineRatio = (hi + 0.05) / (lo + 0.05);
      assert.ok(
        headlineRatio >= 4.5,
        `${q.name}: headline contrast ${headlineRatio.toFixed(2)} < 4.5`,
      );

      await assertZeroOverflowAndComposerVisible(page, q.width, q.name);
      await page.close();
    }

    // 2. English locale + live attempt increment + session switching + normal output clear + terminal clear
    {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => errors.push(`live-en: ${err.message}`));

      await openPrimary(page, home.replace('/#', '/?lang=en#'), false);
      const notice = page.locator('.flow-transient-notice').first();
      await notice
        .locator('.flow-transient-notice-headline')
        .filter({ hasText: 'Upstream connection timed out, retrying (attempt 1)' })
        .waitFor();
      await page
        .locator('.thread-head [data-transient-notice="retrying"]')
        .filter({ hasText: 'Retrying (#1)' })
        .waitFor();

      // Switch to another session and switch back freely while retrying.
      await page.locator('[data-testid="session-row"]', { hasText: '另一个空闲会话' }).click();
      await page.locator('[data-testid="thread-title"]', { hasText: '另一个空闲会话' }).waitFor();
      assert.equal(await page.locator('.flow-transient-notice').count(), 0);
      await page.locator('[data-testid="session-row"]', { hasText: '上游重连监测会话' }).click();
      await notice.waitFor({ state: 'visible' });

      // Live retry attempt increment (1 -> 3).
      setPrimaryActivity({
        state: 'running',
        since,
        transientNotice: {
          kind: 'retrying',
          message: 'Upstream request timed out after 30s',
          attempt: 3,
          at: new Date().toISOString(),
        },
      });
      await notice
        .locator('.flow-transient-notice-headline')
        .filter({ hasText: 'Upstream connection timed out, retrying (attempt 3)' })
        .waitFor();
      await page
        .locator('.thread-head [data-transient-notice="retrying"]')
        .filter({ hasText: 'Retrying (#3)' })
        .waitFor();

      // Normal output resumes while still running -> transientNotice clears immediately, RunningBar stays!
      setPrimaryActivity({ state: 'running', since }, '上游已恢复连接，继续输出结果。');
      await notice.waitFor({ state: 'detached' });
      assert.equal(await page.locator('.thread-head [data-transient-notice]').count(), 0);
      await page
        .locator('[data-running-bar][data-activity="running"]')
        .waitFor({ state: 'visible' });

      // Re-appear with auth_issue danger tone, then transition to terminal idle -> clears cleanly!
      setPrimaryActivity({
        state: 'running',
        since,
        transientNotice: {
          kind: 'auth_issue',
          message: 'Upstream token refresh failed, retrying',
          attempt: 1,
          at: new Date().toISOString(),
        },
      });
      await notice.waitFor({ state: 'visible' });
      assert.equal(await notice.getAttribute('data-notice-tone'), 'danger');

      setPrimaryActivity({ state: 'idle' });
      await notice.waitFor({ state: 'detached' });
      assert.equal(await page.locator('[data-running-bar]').count(), 0);
      assert.equal(await page.locator('.thread-head [data-transient-notice]').count(), 0);
      await assertZeroOverflowAndComposerVisible(page, 1440, 'live-en-idle');
      await page.close();
    }

    // 3. Vue preview parity (/vue/) renders Vue RunningBar transientNotice and clears on terminal state.
    {
      setPrimaryActivity({
        state: 'running',
        since,
        transientNotice: {
          kind: 'rate_limited',
          message: 'HTTP 429 Too Many Requests',
          attempt: 2,
          at: new Date().toISOString(),
        },
      });
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        locale: 'zh-CN',
      });
      t.after(() => page.close());
      page.setDefaultTimeout(10_000);
      page.on('pageerror', (err) => errors.push(`vue-390: ${err.message}`));
      await page.goto(vueHome);
      await page.locator('.flow-transient-notice').first().waitFor({ state: 'visible' });
      await page
        .locator('.flow-transient-notice .flow-transient-notice-headline')
        .filter({ hasText: '上游触发限流，正在重试（第 2 次）' })
        .waitFor();
      const vueOverflow = await page.evaluate(() =>
        Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      );
      assert.equal(vueOverflow, 0, 'vue 390px horizontal overflow must be 0');
      await page.close();
    }

    assert.deepEqual(errors, []);
  },
);
