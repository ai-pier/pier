import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { openMobileSessionList } from './helpers/mobile-nav.ts';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import {
  STANDALONE_HINT_DISMISSED_KEY,
  STANDALONE_HINT_MIN_SESSIONS,
  countActiveStandaloneSessions,
  formatStandaloneHintText,
  shouldShowStandaloneMatterHint,
} from '../plugins/matters/src/web/standalone-hint.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

function createAdapter(cwd: string) {
  const sessions = new Map<string, NativeSession>();
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        messages: [{ id: 'm1', turnId: 't1', role: 'user', text: s.title, at: s.updatedAt }],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
  };
  return {
    adapter,
    addSession(nativeId: string, title: string) {
      sessions.set(nativeId, {
        nativeId,
        title,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
    },
  };
}

test('standalone matter hint pure logic enforces threshold, archive exclusion, active matters gate, and i18n copy', () => {
  assert.equal(STANDALONE_HINT_MIN_SESSIONS, 5);
  assert.equal(STANDALONE_HINT_DISMISSED_KEY, 'ai-pier.matters.standalone-hint-dismissed');

  const sampleSessions = [
    { id: 's1', activity: { state: 'idle' as const }, archived: false },
    { id: 's2', activity: { state: 'idle' as const } },
    { id: 's3', activity: { state: 'running' as const }, archived: false },
    { id: 's4', activity: { state: 'idle' as const }, archived: false },
    { id: 's5', activity: { state: 'idle' as const }, archived: true },
    { id: 's6', activity: { state: 'running' as const }, archived: true },
  ];

  // s5 is archived & idle (excluded), s6 is archived & running (effectively active).
  assert.equal(countActiveStandaloneSessions(sampleSessions), 5);
  assert.equal(countActiveStandaloneSessions(sampleSessions.slice(0, 5)), 4);
  assert.equal(countActiveStandaloneSessions(sampleSessions, new Set(['s1'])), 4);

  assert.equal(
    shouldShowStandaloneMatterHint({
      activeMattersCount: 0,
      activeStandaloneCount: 4,
      dismissed: false,
    }),
    false,
  );
  assert.equal(
    shouldShowStandaloneMatterHint({
      activeMattersCount: 0,
      activeStandaloneCount: 5,
      dismissed: false,
    }),
    true,
  );
  assert.equal(
    shouldShowStandaloneMatterHint({
      activeMattersCount: 1,
      activeStandaloneCount: 6,
      dismissed: false,
    }),
    false,
  );
  assert.equal(
    shouldShowStandaloneMatterHint({
      activeMattersCount: 0,
      activeStandaloneCount: 6,
      dismissed: true,
    }),
    false,
  );
  assert.equal(
    shouldShowStandaloneMatterHint({
      activeMattersCount: 0,
      activeStandaloneCount: 6,
      dismissed: false,
      hasActiveFilter: true,
    }),
    false,
  );

  assert.equal(
    formatStandaloneHintText(5, false),
    '并发会话较多（5 个独立会话），可用事项 + 主控归拢管理',
  );
  assert.equal(
    formatStandaloneHintText(5, true),
    '5 active standalone chats — group them into a Matter with a coordinator',
  );
});

async function assertHintGeometryAndNoOverflow(page: Page, label: string, isMobile: boolean) {
  const hint = page.getByTestId('matter-standalone-hint');
  await hint.waitFor({ state: 'visible' });

  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const hintEl = document.querySelector<HTMLElement>('[data-testid="matter-standalone-hint"]')!;
    const ctaEl = document.querySelector<HTMLElement>(
      '[data-testid="matter-standalone-hint-create"]',
    )!;
    const dismissEl = document.querySelector<HTMLElement>(
      '[data-testid="matter-standalone-hint-dismiss"]',
    )!;
    const hintRect = hintEl.getBoundingClientRect();
    const ctaRect = ctaEl.getBoundingClientRect();
    const dismissRect = dismissEl.getBoundingClientRect();
    const sidebar = hintEl.closest<HTMLElement>('.pier-session-sidebar');
    const sideScroll = hintEl.closest<HTMLElement>('.side-scroll');
    const sidebarRect = sidebar?.getBoundingClientRect();
    return {
      docOverflow: Math.max(0, doc.scrollWidth - doc.clientWidth),
      sideScrollOverflow: sideScroll
        ? Math.max(0, sideScroll.scrollWidth - sideScroll.clientWidth)
        : 0,
      hintOverflow: Math.max(0, hintEl.scrollWidth - hintEl.clientWidth),
      hintRight: hintRect.right,
      hintLeft: hintRect.left,
      sidebarRight: sidebarRect?.right ?? window.innerWidth,
      ctaHeight: ctaRect.height,
      dismissHeight: dismissRect.height,
      ctaRight: ctaRect.right,
      dismissRight: dismissRect.right,
      innerWidth: window.innerWidth,
    };
  });

  assert.equal(metrics.docOverflow, 0, `${label}: document horizontal overflow`);
  assert.equal(metrics.sideScrollOverflow, 0, `${label}: sidebar scroll horizontal overflow`);
  assert.equal(metrics.hintOverflow, 0, `${label}: hint card horizontal overflow`);
  assert.ok(metrics.hintLeft >= 0, `${label}: hint clipped on left`);
  assert.ok(
    metrics.hintRight <= Math.min(metrics.innerWidth, metrics.sidebarRight) + 1,
    `${label}: hint overflows sidebar/viewport (${metrics.hintRight} > ${Math.min(metrics.innerWidth, metrics.sidebarRight)})`,
  );
  assert.ok(metrics.ctaRight <= metrics.hintRight + 1, `${label}: CTA overflows hint`);
  assert.ok(metrics.dismissRight <= metrics.hintRight + 1, `${label}: dismiss overflows hint`);
  if (isMobile) {
    assert.ok(metrics.ctaHeight >= 34, `${label}: mobile CTA touch height ${metrics.ctaHeight}`);
    assert.ok(
      metrics.dismissHeight >= 34,
      `${label}: mobile dismiss touch height ${metrics.dismissHeight}`,
    );
  }
}

test('standalone matter hint web E2E: threshold (<5 vs >=5), active matters hide, create modal, persistent dismiss, bilingual copy, light/dark & 390px/1440px zero overflow', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-standalone-hint-web-'));
  const mock = createAdapter(stateDir);
  for (let i = 1; i <= 5; i += 1) {
    mock.addSession(`chat-${i}`, `独立会话 ${i}`);
  }

  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [createMattersPlugin({ coalesceMs: 30 })],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const nativeDialogs: string[] = [];

  async function openWorkspacePage(options: {
    label: string;
    viewport: { width: number; height: number };
    theme: 'light' | 'dark';
    lang?: 'zh' | 'en';
  }) {
    const isMobile = options.viewport.width <= 768;
    const context = await browser.newContext({
      viewport: options.viewport,
      colorScheme: options.theme,
      hasTouch: isMobile,
      locale: options.lang === 'en' ? 'en-US' : 'zh-CN',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${options.label}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${options.label}] ${err.message}`));
    page.on('dialog', (dialog) => {
      nativeDialogs.push(`[${options.label}] ${dialog.type()}: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await page.addInitScript(
      ({ mode, lang }) => {
        localStorage.setItem('ai-pier.theme', mode);
        if (lang) localStorage.setItem('ai-pier.showcase-lang', lang);
      },
      { mode: options.theme, lang: options.lang ?? 'zh' },
    );
    const query = options.lang ? `?lang=${options.lang}` : '';
    await page.goto(`${baseUrl}/${query}#token=${encodeURIComponent(journal.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    if (isMobile) {
      await openMobileSessionList(page);
    }
    return { context, page };
  }

  // 1. Archive 1 of the 5 sessions => 4 active standalone sessions (< 5): hint must NOT appear.
  const initialSessions = (await api.list()).sessions;
  const archivedId = initialSessions.find((s) => s.nativeId === 'chat-5')!.id;
  await api.setSessionArchived(archivedId, true);

  {
    const { context, page } = await openWorkspacePage({
      label: 'desktop-4-active',
      viewport: { width: 1440, height: 900 },
      theme: 'light',
    });
    try {
      await page.getByTestId('matter-empty-onboarding').waitFor({ state: 'visible' });
      await page.getByTestId('create-matter-btn').waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('matter-standalone-hint').count(), 0);
    } finally {
      await context.close();
    }
  }

  // 2. Restore chat-5 => 5 active standalone sessions & 0 active matters: hint MUST appear.
  await api.setSessionArchived(archivedId, false);

  // Verify 4 quadrants (1440px / 390px x light / dark) + English copy + Create Matter modal.
  const quadrants: Array<{
    label: string;
    viewport: { width: number; height: number };
    theme: 'light' | 'dark';
    lang: 'zh' | 'en';
  }> = [
    {
      label: 'desktop-1440-light-zh',
      viewport: { width: 1440, height: 900 },
      theme: 'light',
      lang: 'zh',
    },
    {
      label: 'desktop-1440-dark-en',
      viewport: { width: 1440, height: 900 },
      theme: 'dark',
      lang: 'en',
    },
    {
      label: 'mobile-390-light-zh',
      viewport: { width: 390, height: 844 },
      theme: 'light',
      lang: 'zh',
    },
    {
      label: 'mobile-390-dark-en',
      viewport: { width: 390, height: 844 },
      theme: 'dark',
      lang: 'en',
    },
  ];

  for (const q of quadrants) {
    const { context, page } = await openWorkspacePage(q);
    try {
      const hintText = await page.getByTestId('matter-standalone-hint-text').textContent();
      assert.equal(hintText?.trim(), formatStandaloneHintText(5, q.lang === 'en'), q.label);
      await assertHintGeometryAndNoOverflow(page, q.label, q.viewport.width <= 768);

      // Verify "Create Matter" action opens the existing create-matter modal cleanly.
      if (q.label === 'desktop-1440-light-zh' || q.label === 'mobile-390-dark-en') {
        await page.getByTestId('matter-standalone-hint-create').click();
        await page.getByTestId('matter-drawer').waitFor({ state: 'visible' });
        await page.getByTestId('matter-create-title').waitFor({ state: 'visible' });
      }
    } finally {
      await context.close();
    }
  }

  // 3. Dismiss persists to localStorage and remains hidden after page reload.
  {
    const { context, page } = await openWorkspacePage({
      label: 'desktop-dismiss-persist',
      viewport: { width: 1440, height: 900 },
      theme: 'light',
    });
    try {
      await page.getByTestId('matter-standalone-hint').waitFor({ state: 'visible' });
      await page.getByTestId('matter-standalone-hint-dismiss').click();
      await page.getByTestId('matter-standalone-hint').waitFor({ state: 'hidden' });
      const stored = await page.evaluate(
        (key) => localStorage.getItem(key),
        STANDALONE_HINT_DISMISSED_KEY,
      );
      assert.equal(stored, '1');

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByTestId('matter-empty-onboarding').waitFor({ state: 'visible' });
      await page.getByTestId('create-matter-btn').waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('matter-standalone-hint').count(), 0);
    } finally {
      await context.close();
    }
  }

  // 4. Having >= 1 active matter hides the hint even when >= 5 standalone sessions exist.
  const created = await matters.createMatter({ title: 'Active Matter Gate' });
  {
    const { context, page } = await openWorkspacePage({
      label: 'desktop-active-matter-hides',
      viewport: { width: 1440, height: 900 },
      theme: 'light',
    });
    try {
      await page.getByTestId('matter-tree').waitFor({ state: 'visible' });
      assert.equal(await page.getByTestId('matter-standalone-hint').count(), 0);
    } finally {
      await context.close();
    }
  }

  // Archiving the only matter drops activeMattersCount back to 0 => hint surfaces again.
  await matters.updateMatter(created.id, { status: 'archived' });
  {
    const { context, page } = await openWorkspacePage({
      label: 'desktop-archived-matter-shows-again',
      viewport: { width: 1440, height: 900 },
      theme: 'dark',
    });
    try {
      await page.getByTestId('matter-standalone-hint').waitFor({ state: 'visible' });
      assert.equal(
        (await page.getByTestId('matter-standalone-hint-text').textContent())?.trim(),
        formatStandaloneHintText(5, false),
      );
    } finally {
      await context.close();
    }
  }

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(nativeDialogs, []);
});
