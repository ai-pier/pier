import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession, Receipt } from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { pickPierSelectOption } from './helpers/pier-select.ts';

const CONFIGURED_SCREENSHOT_DIR =
  process.env.SESSION_GROUP_SCREENSHOT_DIR || process.env.PIER_SCREENSHOT_DIR;
let screenshotDir = '';
let cleanupScreenshotDir = false;

const FORBIDDEN_ROLE_WORDS = ['⚡', '主力', '替补', '试跑'];

interface SessionFixtureState {
  sessions: Map<string, NativeSession & { model?: string }>;
  messages: Map<string, Message[]>;
  counter: number;
}

function createFixtureState(cwd: string): SessionFixtureState {
  const now = new Date().toISOString();
  const s1 = {
    nativeId: 'sg-primary-1',
    title: '会话组交互验收',
    cwd,
    updatedAt: now,
    activity: { state: 'idle' as const },
    model: 'gpt-6.2-astra',
  };
  return {
    sessions: new Map([[s1.nativeId, s1]]),
    messages: new Map([
      [
        s1.nativeId,
        [
          { id: 'm1', role: 'user', text: '请先初始化工程骨架' },
          { id: 'm2', role: 'assistant', text: 'Codex 已完成骨架搭建并待命。' },
        ],
      ],
    ]),
    counter: 0,
  };
}

function makeAdapter(agent: string, ownedIds: string[], state: SessionFixtureState): Adapter {
  const owned = new Set(ownedIds);
  const lookup = async (nativeId: string) => {
    const found = state.sessions.get(nativeId);
    if (!found) throw new Error(`Missing session ${nativeId}`);
    return found;
  };
  return {
    agent,
    supportsPierMcp: true,
    async list() {
      return [...state.sessions.values()].filter((s) => owned.has(s.nativeId));
    },
    async createModels() {
      return {
        models:
          agent === 'claude'
            ? [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', efforts: [], isDefault: true }]
            : [{ id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: [], isDefault: true }],
      };
    },
    async replyModels(nativeId) {
      const session = await lookup(nativeId);
      return {
        current: session.model ? { model: session.model } : undefined,
        models:
          agent === 'claude'
            ? [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', efforts: [], isDefault: true }]
            : [{ id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', efforts: [], isDefault: true }],
      };
    },
    lookup,
    async read(nativeId) {
      const session = await lookup(nativeId);
      return {
        session,
        messages: state.messages.get(nativeId) ?? [],
        access: { mode: 'reply' },
        replySelection: session.model ? { model: session.model } : undefined,
        lastReplyModel: session.model,
      };
    },
    async create(cwd, text, _images, settings): Promise<Receipt> {
      const id = `sg-spawned-${agent}-${++state.counter}`;
      owned.add(id);
      const now = new Date().toISOString();
      const model = settings?.model || (agent === 'claude' ? 'claude-sonnet-4-5' : 'gpt-6.2-astra');
      state.sessions.set(id, {
        nativeId: id,
        title: `会话组交互验收`,
        cwd,
        updatedAt: now,
        activity: { state: 'idle' },
        model,
      });
      state.messages.set(id, [
        { id: `u-${id}`, role: 'user', text },
        { id: `a-${id}`, role: 'assistant', text: `${agent} (${model}) 已承接上下文。` },
      ]);
      return { nativeId: id, turnId: `turn-${id}` };
    },
    async send(nativeId, text): Promise<Receipt> {
      const list = state.messages.get(nativeId) ?? [];
      list.push({ id: `u-${Date.now()}`, role: 'user', text });
      list.push({ id: `a-${Date.now() + 1}`, role: 'assistant', text: `已收到：${text}` });
      state.messages.set(nativeId, list);
      return { nativeId, turnId: `turn-${Date.now()}` };
    },
  };
}

let browser: Browser;

before(async () => {
  if (CONFIGURED_SCREENSHOT_DIR) {
    screenshotDir = CONFIGURED_SCREENSHOT_DIR;
    await mkdir(screenshotDir, { recursive: true });
  } else {
    screenshotDir = await mkdtemp(join(tmpdir(), 'pier-sg-screenshots-'));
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
    hasTouch: mobile,
  });
  await context.addInitScript((mode: string) => {
    localStorage.setItem('ai-pier.theme', mode);
  }, theme);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  return page;
}

async function overflowPx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
}

test('Session Group Web E2E: single-member hidden pill, add via ..., consolidated sidebar, desktop/mobile light & dark dropdown/sheet, read-only guard, lossless handoff, and detach', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-sg-web-e2e-'));
  const state = createFixtureState(dir);
  const pluginDir = join(dir, 'badge-plugin');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(
    join(pluginDir, 'entry.js'),
    `export function register(host) {
      host.registerSessionGroupMemberBadgeProvider?.((ctx) =>
        ctx.isActive ? undefined : { label: ctx.isEn ? 'Recovered' : '已恢复', tone: 'active' }
      );
    }\n`,
  );

  const badgePlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'mock-sg-badge',
    name: 'Mock Group Badge',
    web: {
      entryFile: join(pluginDir, 'entry.js'),
    },
  };

  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const service = new PierService(
      [
        {
          adapter: makeAdapter('codex', ['sg-primary-1'], state),
          label: 'Codex',
          source: 'sg-codex',
        },
        {
          adapter: makeAdapter('claude', [], state),
          label: 'Claude Code',
          source: 'sg-claude',
        },
      ],
      () => true,
    );
    const journal = new SendJournal(dir);
    server = buildServer({
      service,
      journal,
      webRoot: resolve('apps/web/dist'),
      plugins: [badgePlugin],
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const appUrl = `${baseUrl}/#token=${encodeURIComponent(journal.token)}`;

    // 1. Desktop Dark: verify single-member hides pill, then add 2nd member via `...` menu
    const desktopDark = await newPage({ width: 1280, height: 800 }, 'dark', false);
    await desktopDark.goto(appUrl);

    const firstRow = desktopDark.locator('[data-session-id]').first();
    await firstRow.waitFor({ state: 'visible' });
    const primarySessionId = await firstRow.getAttribute('data-session-id');
    assert.ok(primarySessionId);
    await firstRow.click();

    await desktopDark.locator('[data-testid="thread-title"]').waitFor({ state: 'visible' });

    // Single-member invariant: topbar switcher pill MUST NOT be rendered (count === 0)
    assert.equal(
      await desktopDark.locator('[data-testid="session-group-switcher"]').count(),
      0,
      'single-member session must hide topbar switcher pill',
    );

    // Open `...` overflow menu and add 2nd Harness/model member
    desktopDark.on('pageerror', (err) => console.error('[pageerror]', err));
    desktopDark.on('response', async (res) => {
      if (res.url().includes('/api/session-groups') && res.status() >= 400) {
        console.error('[sg-http-error]', res.status(), res.url(), await res.text());
      }
    });
    await desktopDark.locator('[data-testid="session-more-menu"]').click();
    await desktopDark.locator('[data-testid="session-menu-add-group-member"]').click();
    await desktopDark
      .locator('[data-testid="session-group-add-dialog"]')
      .waitFor({ state: 'visible' });
    await pickPierSelectOption(
      desktopDark,
      desktopDark.locator('[data-testid="sg-add-agent-select"]'),
      'claude',
    );
    await desktopDark.locator('[data-testid="sg-add-model-input"]').fill('claude-sonnet-4-5');
    await desktopDark.locator('[data-testid="sg-add-submit"]').click();

    // Switcher pill now appears in topbar!
    const switcher = desktopDark.locator('[data-testid="session-group-switcher"]');
    await switcher.waitFor({ state: 'visible' });
    const pillText = (await switcher.innerText()).trim();
    assert.match(pillText, /\(\d+\/2\)/, `expected member ratio in pill, got: ${pillText}`);
    for (const forbidden of FORBIDDEN_ROLE_WORDS) {
      assert.ok(!pillText.includes(forbidden), `pill must not contain "${forbidden}": ${pillText}`);
    }

    // Sidebar MUST stay consolidated to 1 representative entry with count badge "2 个会话"
    await desktopDark
      .locator('[data-testid="session-group-sidebar-count"]')
      .waitFor({ state: 'visible' });
    const sidebarRowsCount = await desktopDark.locator('.sidebar [data-session-id]').count();
    assert.equal(sidebarRowsCount, 1, 'sidebar must consolidate grouped members into 1 row');
    assert.equal(
      (await desktopDark.locator('[data-testid="session-group-sidebar-count"]').innerText()).trim(),
      '2 个会话',
    );

    // Open desktop dropdown popover and verify zero forbidden words & plugin badge present
    await switcher.click();
    const menu = desktopDark.locator('[data-testid="session-group-menu"]');
    await menu.waitFor({ state: 'visible' });
    const menuText = await menu.innerText();
    for (const forbidden of FORBIDDEN_ROLE_WORDS) {
      assert.ok(!menuText.includes(forbidden), `menu must not contain "${forbidden}": ${menuText}`);
    }
    assert.ok(menuText.includes('已恢复'), 'plugin member badge should render inside dropdown');

    // Screenshot 1: Desktop Dark (with dropdown open)
    await desktopDark.screenshot({
      path: join(screenshotDir, 'v5-session-group-desktop-dark.png'),
    });

    // Click "只读查看" on inactive member (primarySessionId) -> composer locks read-only with 2 buttons
    await desktopDark.locator(`[data-testid="session-group-view-${primarySessionId}"]`).click();
    const roBar = desktopDark.locator('[data-testid="session-group-readonly-bar"]');
    await roBar.waitFor({ state: 'visible' });
    assert.equal(
      await desktopDark.locator('[data-testid="session-group-handoff-here"]').isVisible(),
      true,
    );
    assert.equal(
      await desktopDark.locator('[data-testid="session-group-back-to-active"]').isVisible(),
      true,
    );
    assert.equal(
      await desktopDark.locator('textarea[data-testid="composer-input"]').count(),
      0,
      'composer input must be locked when viewing inactive member',
    );

    // Click "无损交接并切换至此会话" -> switches active back to primarySessionId & unlocks composer!
    await desktopDark.locator('[data-testid="session-group-handoff-here"]').click();
    await roBar.waitFor({ state: 'hidden' });
    assert.equal(await switcher.getAttribute('data-active'), 'true');
    await desktopDark
      .locator('[data-testid="session-group-handoff-divider"]')
      .waitFor({ state: 'visible' });
    await desktopDark.close();

    // 2. Desktop Light: open dropdown & capture screenshot
    const desktopLight = await newPage({ width: 1280, height: 800 }, 'light', false);
    await desktopLight.goto(appUrl);
    await desktopLight.locator('.sidebar [data-session-id]').first().click();
    await desktopLight
      .locator('[data-testid="session-group-switcher"]')
      .waitFor({ state: 'visible' });
    await desktopLight.locator('[data-testid="session-group-switcher"]').click();
    await desktopLight.locator('[data-testid="session-group-menu"]').waitFor({ state: 'visible' });
    assert.equal(
      await overflowPx(desktopLight),
      0,
      'desktop light must have 0 horizontal overflow',
    );
    await desktopLight.screenshot({
      path: join(screenshotDir, 'v5-session-group-desktop-light.png'),
    });
    await desktopLight.close();

    // 3. Mobile Dark (390×844): open bottom sheet & verify 0 overflow
    const mobileDark = await newPage({ width: 390, height: 844 }, 'dark', true);
    await mobileDark.goto(appUrl);
    await mobileDark.locator('[data-session-id]').first().click();
    const mobileSwitcher = mobileDark.locator('[data-testid="session-group-switcher"]');
    await mobileSwitcher.waitFor({ state: 'visible' });
    assert.equal(await overflowPx(mobileDark), 0, 'mobile dark must have 0 horizontal overflow');
    await mobileSwitcher.click();
    await mobileDark.locator('[data-testid="session-group-menu"]').waitFor({ state: 'visible' });
    await mobileDark.waitForTimeout(300);
    await mobileDark.screenshot({
      path: join(screenshotDir, 'v5-session-group-mobile-dark.png'),
    });
    await mobileDark.close();

    // 4. Mobile Light (390×844): open bottom sheet, screenshot, then detach member & verify restoration!
    const mobileLight = await newPage({ width: 390, height: 844 }, 'light', true);
    await mobileLight.goto(appUrl);
    await mobileLight.locator('[data-session-id]').first().click();
    const mobileLightSwitcher = mobileLight.locator('[data-testid="session-group-switcher"]');
    await mobileLightSwitcher.waitFor({ state: 'visible' });
    assert.equal(await overflowPx(mobileLight), 0, 'mobile light must have 0 horizontal overflow');
    await mobileLightSwitcher.click();
    await mobileLight.locator('[data-testid="session-group-menu"]').waitFor({ state: 'visible' });
    await mobileLight.waitForTimeout(300);
    await mobileLight.screenshot({
      path: join(screenshotDir, 'v5-session-group-mobile-light.png'),
    });

    // Detach one member -> group auto-dissolves -> topbar pill hides & sidebar restores to 2 rows!
    await mobileLight.locator('[data-testid^="session-group-detach-"]').first().click();
    await mobileLightSwitcher.waitFor({ state: 'hidden' });
    assert.equal(await mobileLight.locator('[data-testid="session-group-switcher"]').count(), 0);

    // Go back to session list on mobile and verify 2 standalone rows exist
    await mobileLight.locator('.thread-head .back').click();
    await mobileLight.waitForFunction(
      () => document.querySelectorAll('.sidebar [data-session-id]').length === 2,
    );
    await mobileLight.close();
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
