import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import type { Adapter, BrokerBlockingDetails, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { formatBrokerBlockingSummary } from '../apps/web/src/runtime-reload-details.ts';

const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

async function setupServer(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-perm-prompt-web-'));
  const sessions = new Map<string, NativeSession>([
    [
      'seed-1',
      {
        nativeId: 'seed-1',
        title: 'Seed Session',
        cwd: root,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
    ],
  ]);
  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput: false,
    supportsPierMcp: true,
    async createModels() {
      return { models: [] };
    },
    async replyModels() {
      return { models: [] };
    },
    async permissionModes() {
      return [
        { id: 'full-access', label: 'Full access', description: '' },
        { id: 'auto', label: 'Auto', description: '' },
        { id: 'ask', label: 'Ask', description: '' },
        { id: 'read-only', label: 'Read only', description: '' },
      ];
    },
    async create(cwd, text, _images, settings) {
      const nativeId = randomUUID();
      sessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 40) || nativeId,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, permissionMode: settings?.permissionMode };
    },
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const found = sessions.get(id);
      if (!found) throw new Error('missing');
      return found;
    },
    async read(id) {
      return {
        session: await this.lookup(id),
        access: { mode: 'reply' as const },
        messages: [{ id: 'm1', role: 'user', text: 'hello', at: new Date().toISOString() }],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({
    service: new PierService([{ adapter, source: root }], () => true),
    journal,
    webRoot: webDistDir,
    plugins: [createMattersPlugin()],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    baseUrl,
    token: journal.token,
    client: new PierClient({ baseUrl, token: journal.token }),
    browser,
  };
}

async function assertBannerFitAndContrast(page: Page, testId: string, label: string) {
  const metrics = await page.evaluate((id) => {
    const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (!el) return { found: false, docOverflow: 999, elOverflow: 999, contrast: 0, clipped: true };
    const rect = el.getBoundingClientRect();
    const buttons = [...el.querySelectorAll<HTMLElement>('button')];
    const clipped = buttons.some((b) => {
      const r = b.getBoundingClientRect();
      return r.left < -1 || r.right > window.innerWidth + 1 || r.width <= 0 || r.height < 28;
    });
    const parseRgb = (css: string) => {
      const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css);
      if (!match) return [0, 0, 0];
      return [Number(match[1]), Number(match[2]), Number(match[3])];
    };
    const lum = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const style = getComputedStyle(el);
    const fg = lum(parseRgb(style.color));
    const bg = lum(parseRgb(style.backgroundColor));
    const contrast = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    return {
      found: rect.width > 0 && rect.height > 0,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      elOverflow: el.scrollWidth - el.clientWidth,
      contrast,
      clipped,
    };
  }, testId);
  assert.equal(metrics.found, true, `${label}: ${testId} not visible`);
  assert.ok(metrics.docOverflow <= 1, `${label}: doc overflow ${metrics.docOverflow}px`);
  assert.ok(metrics.elOverflow <= 1, `${label}: element overflow ${metrics.elOverflow}px`);
  assert.equal(metrics.clipped, false, `${label}: button clipped or too small`);
  assert.ok(metrics.contrast >= 4.5, `${label}: contrast ${metrics.contrast.toFixed(2)} < 4.5`);
}

test('formatBrokerBlockingSummary calls out waiting-approval sessions explicitly in zh and en', () => {
  const details: BrokerBlockingDetails = {
    activeSessions: 1,
    activeOperations: 0,
    unsettledReceipts: 0,
    unackedDurableEvents: 0,
    pendingApprovals: 1,
    pendingQuestions: 0,
    unknownRuntimes: 0,
    blockingRuntimes: [{ agent: 'codex', reason: 'active-session', activeSessions: 1 }],
    blockingSessions: [
      {
        agent: 'codex',
        sessionId: 'codex.src.s1',
        nativeId: 's1',
        title: 'Stuck build',
        state: 'waiting-approval',
      },
    ],
  };
  const zh = formatBrokerBlockingSummary(details, false);
  const en = formatBrokerBlockingSummary(details, true);
  assert.match(zh, /待审批/);
  assert.match(zh, /完全访问/);
  assert.match(en, /waiting for approval/i);
  assert.match(en, /Full Access/);
});

test('workspace permission prompt banner renders cleanly across 4 quadrants, supports dismiss without PUT, and 1-click full-access opt-in', async (t) => {
  const fx = await setupServer(t);

  // Default remains strictly unset (no silent full-access).
  assert.equal(
    (await fx.client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
    null,
  );

  // 1. Verify 4 quadrants (1440x900 & 390x844 × light & dark) layout & WCAG contrast.
  const quadrants = [
    { width: 1440, height: 900, theme: 'light' as const },
    { width: 1440, height: 900, theme: 'dark' as const },
    { width: 390, height: 844, theme: 'light' as const },
    { width: 390, height: 844, theme: 'dark' as const },
  ];
  for (const q of quadrants) {
    const context = await fx.browser.newContext({ viewport: { width: q.width, height: q.height } });
    const page = await context.newPage();
    try {
      await page.addInitScript((theme) => {
        localStorage.setItem('ai-pier.theme', theme);
      }, q.theme);
      await page.goto(`${fx.baseUrl}/?lang=zh#token=${encodeURIComponent(fx.token)}`);
      await page.getByTestId('workspace-permission-prompt').waitFor();
      await assertBannerFitAndContrast(
        page,
        'workspace-permission-prompt',
        `${q.width}x${q.height}-${q.theme}`,
      );
    } finally {
      await context.close();
    }
  }

  // 2. Dismissing keeps original runtime default (zero PUT requests) and persists across reload.
  {
    const context = await fx.browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    let putCount = 0;
    page.on('request', (req) => {
      if (req.method() === 'PUT' && req.url().includes('/api/workspace/permission-default')) {
        putCount += 1;
      }
    });
    try {
      await page.goto(`${fx.baseUrl}/?lang=zh#token=${encodeURIComponent(fx.token)}`);
      await page.getByTestId('workspace-permission-prompt').waitFor();
      await page.getByTestId('permission-prompt-dismiss-btn').click();
      await page.getByTestId('workspace-permission-prompt').waitFor({ state: 'detached' });
      assert.equal(putCount, 0);
      assert.equal(
        (await fx.client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
        null,
      );
      await page.reload();
      await page.getByTestId('home-composer').waitFor();
      assert.equal(await page.getByTestId('workspace-permission-prompt').count(), 0);
    } finally {
      await context.close();
    }
  }

  // 3. One-click enable persists full-access, shows confirmation, and hides prompt on reload.
  {
    const context = await fx.browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(`${fx.baseUrl}/?lang=zh#token=${encodeURIComponent(fx.token)}`);
      const prompt = page.getByTestId('workspace-permission-prompt');
      await prompt.waitFor();
      await page.getByTestId('permission-prompt-enable-btn').click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="workspace-permission-prompt"]')
            ?.getAttribute('data-state') === 'enabled',
      );
      assert.equal(
        (await fx.client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
        'full-access',
      );
      await page.reload();
      await page.getByTestId('home-composer').waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.getByTestId('workspace-permission-prompt').count(), 0);
    } finally {
      await context.close();
    }
  }
});

test('MatterCreateForm contextual callout supports matter-level full-access and workspace-default live sync', async (t) => {
  const fx = await setupServer(t);
  const context = await fx.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(`${fx.baseUrl}/?lang=zh#token=${encodeURIComponent(fx.token)}`);
    await page.getByTestId('workspace-permission-prompt').waitFor();

    // Open New Matter drawer.
    await page.getByRole('button', { name: '新建事项' }).first().click();
    const callout = page.getByTestId('matter-create-permission-callout');
    await callout.waitFor();
    assert.equal(await callout.getAttribute('data-state'), 'prompt');

    // Click "本事项开启完全访问" -> switches callout to matter-enabled without changing workspace default.
    await page.getByTestId('matter-create-enable-full-access').click();
    assert.equal(await callout.getAttribute('data-state'), 'matter-enabled');
    assert.equal(
      (await fx.client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
      null,
    );

    // Reset back to default -> returns to prompt, then click "设为工作区默认".
    await page.getByTestId('matter-create-reset-permission').click();
    assert.equal(await callout.getAttribute('data-state'), 'prompt');
    await page.getByTestId('matter-create-enable-workspace-full-access').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="matter-create-permission-callout"]')
          ?.getAttribute('data-state') === 'workspace-enabled',
    );
    assert.equal(
      (await fx.client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
      'full-access',
    );
    // Live cross-plugin window event hides the console banner immediately without reload!
    await page.getByTestId('workspace-permission-prompt').waitFor({ state: 'detached' });
  } finally {
    await context.close();
  }
});

test('password share guest never sees workspace permission prompt banner', async (t) => {
  const fx = await setupServer(t);
  const sessions = await fx.client.list();
  const seedId = sessions.sessions[0]!.id;
  const share = await fx.client.createSessionShare(seedId, {
    mode: 'read-only',
    password: 'share-password-123',
  });

  const context = await fx.browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  try {
    await page.goto(`${fx.baseUrl}/share/${encodeURIComponent(share.id)}`);
    await page.locator('input[type="password"]').fill('share-password-123');
    await page.locator('button[type="submit"]').click();
    await page.waitForSelector('.share-page, .message, .thread');
    assert.equal(await page.getByTestId('workspace-permission-prompt').count(), 0);
  } finally {
    await context.close();
  }
});
