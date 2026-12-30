import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import {
  formatMentionEnvelope,
  type Adapter,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';

test(
  'Mobile 390px flat side-pane drawer E2E: horizontal tab strip, sheet-first Back, visit-order Back D->C->B->A->list, draft preservation, viewport resize (Light & Dark)',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-mobile-sidepane-e2e-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const now = Date.now();
    const sessions = new Map<string, NativeSession>([
      [
        'mob-a',
        {
          nativeId: 'mob-a',
          cwd: workDir,
          title: 'Mobile Main A',
          updatedAt: new Date(now).toISOString(),
          activity: { state: 'idle' },
        },
      ],
      [
        'mob-b',
        {
          nativeId: 'mob-b',
          cwd: workDir,
          title: 'Mobile Tab B',
          updatedAt: new Date(now - 10_000).toISOString(),
          activity: { state: 'idle' },
        },
      ],
      [
        'mob-c',
        {
          nativeId: 'mob-c',
          cwd: workDir,
          title: 'Mobile Tab C',
          updatedAt: new Date(now - 20_000).toISOString(),
          activity: { state: 'idle' },
        },
      ],
      [
        'mob-d',
        {
          nativeId: 'mob-d',
          cwd: workDir,
          title: 'Mobile Tab D',
          updatedAt: new Date(now - 30_000).toISOString(),
          activity: { state: 'idle' },
        },
      ],
    ]);

    let ids = { a: '', b: '', c: '', d: '' };
    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [...sessions.values()];
      },
      async lookup(nativeId) {
        const s = sessions.get(nativeId);
        if (!s) throw new Error(`missing ${nativeId}`);
        return s;
      },
      async read(nativeId) {
        const session = sessions.get(nativeId)!;
        if (nativeId === 'mob-a') {
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'ma-1',
                turnId: 'tma-1',
                role: 'assistant',
                text: `Open [Tab B](#session=${encodeURIComponent(ids.b)})`,
              },
            ],
          };
        }
        if (nativeId === 'mob-b') {
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'mb-1',
                turnId: 'tmb-1',
                role: 'assistant',
                text: `Open [Tab C](#session=${encodeURIComponent(ids.c)})`,
              },
            ],
          };
        }
        if (nativeId === 'mob-c') {
          const text = formatMentionEnvelope('Check @Mobile Tab D next.', [
            { sessionId: ids.d, title: 'Mobile Tab D', agent: 'codex', hasSummary: false },
          ]);
          return {
            session,
            access: { mode: 'reply' },
            messages: [{ id: 'mc-1', turnId: 'tmc-1', role: 'user', text }],
          };
        }
        return {
          session,
          access: { mode: 'reply' },
          messages: [{ id: 'md-1', turnId: 'tmd-1', role: 'assistant', text: 'Leaf D content.' }],
        };
      },
      async send(nativeId) {
        return { nativeId };
      },
    };

    const hub = await createPierHub({
      stateDir: join(workDir, 'state'),
      plugins: [],
      bindings: [{ source: 'fixture', adapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());

    const listed = await hub.service.list();
    const byNative = new Map(listed.sessions.map((s) => [s.nativeId, s.id]));
    ids = {
      a: byNative.get('mob-a')!,
      b: byNative.get('mob-b')!,
      c: byNative.get('mob-c')!,
      d: byNative.get('mob-d')!,
    };

    const baseUrl = await hub.listen();
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      await context.addInitScript((mode: string) => {
        localStorage.setItem('ai-pier.theme', mode);
        localStorage.setItem('ai-pier.editor-markdown', '0');
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      // Start from list root so Back from A returns to list (A12).
      await page.goto(`${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}`);
      await page.getByTestId('session-row').filter({ hasText: 'Mobile Main A' }).click();
      await page.getByTestId('thread-title').getByText('Mobile Main A').waitFor();

      const mainComposer = page.getByTestId('reply-input').first();
      await mainComposer.fill(`Mobile draft A (${theme})`);

      // Open A -> B -> C -> @D on 390px drawer.
      await page.getByTestId('session-markdown-link').filter({ hasText: 'Tab B' }).click();
      await page.getByTestId('pier-side-pane').waitFor();
      await page.getByTestId('side-pane-tabs-trigger').getByText('Mobile Tab B').waitFor();
      assert.equal(await page.getByTestId('side-pane-drawer-tabs').count(), 0);

      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Tab C' })
        .click();
      await page.getByTestId('side-pane-drawer-tabs').waitFor();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.c}"][data-active="true"]`,
        )
        .waitFor();

      await page
        .locator('.pier-side-pane [data-testid="message-mention"]')
        .filter({ hasText: '@Mobile Tab D' })
        .click();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.d}"][data-active="true"]`,
        )
        .waitFor();

      assert.equal(await page.locator('.pier-side-pane').count(), 1);
      assert.equal(await page.locator('.pier-side-pane .pier-side-pane').count(), 0);
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 3);
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.a)}`));

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `mobile-${theme}: unexpected horizontal overflow (${overflow}px)`);

      // A13: Open overflow tabs sheet -> first system Back closes ONLY sheet, D stays active.
      await page.getByTestId('side-pane-tabs-trigger').click();
      await page.getByTestId('side-pane-tabs-sheet').waitFor({ state: 'visible' });
      await page.goBack();
      await page.getByTestId('side-pane-tabs-sheet').waitFor({ state: 'hidden' });
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.d}"][data-active="true"]`,
        )
        .waitFor();

      // A12: System Back walks D -> C -> B -> closes drawer to A (draft intact) -> list.
      await page.goBack();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.c}"][data-active="true"]`,
        )
        .waitFor();

      await page.goBack();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.b}"][data-active="true"]`,
        )
        .waitFor();

      await page.goBack();
      await page.locator('.pier-side-pane').waitFor({ state: 'detached' });
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.a)}`));
      assert.equal(await mainComposer.inputValue(), `Mobile draft A (${theme})`);

      await page.goBack();
      await page.waitForFunction(() => !location.hash.includes('session='));

      // A14: Re-open A -> B -> C, rotate 390px -> 1440px -> 390px without duplicate drawers or blank screen.
      await page.getByTestId('session-row').filter({ hasText: 'Mobile Main A' }).click();
      await page.getByTestId('thread-title').getByText('Mobile Main A').waitFor();
      await page.getByTestId('session-markdown-link').filter({ hasText: 'Tab B' }).click();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Tab C' })
        .click();
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.locator('.pier-side-pane[data-mode="docked"]').waitFor();
      assert.equal(await page.locator('.pier-side-pane').count(), 1);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('.pier-side-pane[data-mode="drawer"]').waitFor();
      assert.equal(await page.locator('.pier-side-pane').count(), 1);
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 2);

      // Close All button closes entire drawer cleanly; reload + single Back returns straight to list.
      await page.getByTestId('side-pane-close').click();
      await page.locator('.pier-side-pane').waitFor({ state: 'detached' });
      await page.reload();
      await page.getByTestId('thread-title').getByText('Mobile Main A').waitFor();
      await page.goBack();
      await page.waitForFunction(() => !location.hash.includes('session='));

      // P1-2: Open A -> B -> C -> D (3 overlay layers), reload mid-drawer -> single Back reaches list (0 orphan entries).
      await page.getByTestId('session-row').filter({ hasText: 'Mobile Main A' }).click();
      await page.getByTestId('thread-title').getByText('Mobile Main A').waitFor();
      await page.getByTestId('session-markdown-link').filter({ hasText: 'Tab B' }).click();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Tab C' })
        .click();
      await page
        .locator('.pier-side-pane [data-testid="message-mention"]')
        .filter({ hasText: '@Mobile Tab D' })
        .click();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.d}"][data-active="true"]`,
        )
        .waitFor();
      await page.reload();
      await page.getByTestId('thread-title').getByText('Mobile Main A').waitFor();
      await page.waitForFunction(
        () => !(history.state && (history.state as Record<string, unknown>).pierOverlayKey),
      );
      await page.goBack();
      await page.waitForFunction(() => !location.hash.includes('session='));

      assert.deepEqual(pageErrors, []);
      await context.close();
    }
  },
);
