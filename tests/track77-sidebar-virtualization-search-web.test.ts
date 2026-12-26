import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import type { Session } from '../packages/core/src/index.ts';

const webDir = fileURLToPath(new URL('../apps/web', import.meta.url));
const reactDir = fileURLToPath(new URL('../packages/react', import.meta.url));

function make2500GroupedSessions(): Session[] {
  const sessions: Session[] = [];
  const baseMs = Date.parse('2026-12-27T02:00:00.000Z');
  for (let g = 0; g < 25; g += 1) {
    const cwd = `/workspaces/project-group-${String(g).padStart(2, '0')}`;
    for (let i = 0; i < 100; i += 1) {
      const idx = g * 100 + i;
      sessions.push({
        id: `local.codex.g${g}-s${i}`,
        nativeId: `g${g}-s${i}`,
        agent: 'codex',
        cwd,
        title: `Group ${g} Session ${i}`,
        updatedAt: new Date(baseMs - idx * 1_000).toISOString(),
        activity: { state: 'idle' },
      });
    }
  }
  return sessions;
}

async function bundleHarness() {
  const entry = `
    import React, { useEffect, useRef, useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { PierSessionSidebar } from '${reactDir}/src/sidebar/PierSessionSidebar.tsx';
    import '${reactDir}/src/sidebar/sidebar.css';
    import { CommandPalette } from '${webDir}/src/CommandPalette.tsx';
    import { LocaleProvider } from '${webDir}/src/i18n.tsx';

    const sessions = window.__TRACK77_SESSIONS__;
    const searchDelayMs = window.__TRACK77_SEARCH_DELAY_MS__ ?? 180;

    const client = {
      list: async () => ({ sessions, devices: [], issues: [] }),
      find: async (query, opts) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, searchDelayMs);
          opts?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
        const q = String(query || '').trim().toLowerCase();
        if (q.includes('alpha')) {
          return {
            contentMatches: [
              {
                sessionId: 'session-alpha',
                messageId: 'msg-alpha-1',
                role: 'user',
                snippet: 'alpha needle content match',
                matchRanges: [{ start: 0, end: 5 }],
                sessionTitle: 'Alpha Session',
                agent: 'codex',
                cwd: '/workspaces/alpha',
              },
            ],
            contentIndex: { indexedSessions: 2, totalSessions: 2, indexing: false },
          };
        }
        if (q.includes('beta')) {
          return {
            contentMatches: [
              {
                sessionId: 'session-beta',
                messageId: 'msg-beta-1',
                role: 'assistant',
                snippet: 'beta needle content match',
                matchRanges: [{ start: 0, end: 4 }],
                sessionTitle: 'Beta Session',
                agent: 'codex',
                cwd: '/workspaces/beta',
              },
            ],
            contentIndex: { indexedSessions: 2, totalSessions: 2, indexing: false },
          };
        }
        return { contentMatches: [], contentIndex: { indexedSessions: 2, totalSessions: 2, indexing: false } };
      },
    };

    function Harness() {
      const [theme, setTheme] = useState(window.__TRACK77_THEME__ || 'light');
      const [selected, setSelected] = useState(window.__TRACK77_INITIAL_SELECTED__ || sessions[0]?.id);
      const [openedMatches, setOpenedMatches] = useState([]);
      const paletteRef = useRef(null);

      useEffect(() => {
        window.__TRACK77_SET_THEME__ = setTheme;
        window.__TRACK77_OPEN_PALETTE__ = () => paletteRef.current?.open();
        window.__TRACK77_GET_OPENED_MATCHES__ = () => openedMatches;
        window.__TRACK77_SELECT_SESSION__ = (id) => setSelected(id);
      }, [openedMatches]);

      return (
        <LocaleProvider>
          <div
            data-pier-theme={theme}
            style={{
              display: 'flex',
              height: '100vh',
              width: '100vw',
              overflow: 'hidden',
              background: theme === 'dark' ? '#0f1117' : '#ffffff',
              color: theme === 'dark' ? '#e6e8ef' : '#111827',
            }}
          >
            <div style={{ width: 'min(360px, 100vw)', height: '100vh', display: 'flex' }}>
              <PierSessionSidebar
                client={client}
                theme={theme}
                locale="zh"
                selectedSessionId={selected}
                onSelectSession={(id) => setSelected(id)}
                onSelectContentMatch={(sessionId, messageId) =>
                  setOpenedMatches((prev) => [...prev, { sessionId, messageId }])
                }
              />
            </div>
            <CommandPalette
              ref={paletteRef}
              commands={[]}
              allowEmpty
              client={client}
              onSelectContentMatch={(sessionId, messageId) =>
                setOpenedMatches((prev) => [...prev, { sessionId, messageId }])
              }
            />
          </div>
        </LocaleProvider>
      );
    }

    createRoot(document.getElementById('root')).render(<Harness />);
  `;

  const built = await build({
    stdin: {
      contents: entry,
      resolveDir: webDir,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    outfile: 'bundle.js',
    write: false,
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  const jsFile = built.outputFiles.find((f) => f.path.endsWith('.js') || !f.path.endsWith('.css'));
  const cssFile = built.outputFiles.find((f) => f.path.endsWith('.css'));
  return { js: jsFile?.text ?? '', css: cssFile?.text ?? '' };
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `[${label}] horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  );
}

test('E27 & E29 (Playwright 1440x900 & 390x844 light/dark): 25x100 grouped virtualization mounts <= 150 rows + CommandPalette stale query & IME Enter guard', async (t) => {
  const { js, css } = await bundleHarness();
  const sessions = make2500GroupedSessions();

  const server = createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(js);
      return;
    }
    if (req.url === '/bundle.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      res.end(css);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <link rel="stylesheet" href="/bundle.css" />
          <style>html, body, #root { margin: 0; padding: 0; height: 100%; width: 100%; }</style>
        </head>
        <body>
          <div id="root"></div>
          <script>window.__TRACK77_SESSIONS__ = ${JSON.stringify(sessions)};</script>
          <script type="module" src="/bundle.js"></script>
        </body>
      </html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/`;
  t.after(() => server.close());

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const viewports = [
    { name: 'desktop-light', width: 1440, height: 900, theme: 'light' as const },
    { name: 'desktop-dark', width: 1440, height: 900, theme: 'dark' as const },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light' as const },
    { name: 'mobile-dark', width: 390, height: 844, theme: 'dark' as const },
  ];

  for (const vp of viewports) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      colorScheme: vp.theme,
    });
    const page = await context.newPage();
    await page.addInitScript((theme) => {
      (window as unknown as Record<string, unknown>).__TRACK77_THEME__ = theme;
      // P2-4: Pre-select a deep session (group 15, item 50) before first mount of grouped virtual list.
      (window as unknown as Record<string, unknown>).__TRACK77_INITIAL_SELECTED__ =
        'local.codex.g15-s50';
    }, vp.theme);
    await page.goto(url, { waitUntil: 'networkidle' });

    // Switch sidebar to grouped-by-space mode (25 groups x 100 sessions = 2,500 sessions).
    await page.getByTestId('sidebar-filter-toggle').click();
    await page.getByTestId('sidebar-group-select').click();
    await page.getByRole('option', { name: /按项目|By Project/i }).click();

    const virtualList = page.getByTestId('grouped-virtual-list');
    await virtualList.waitFor({ state: 'visible', timeout: 10_000 });

    // P2-4: Deep pre-selected session must scroll into view and mount on initial grouped mount!
    const selectedItem = page
      .locator('.session-list > li')
      .filter({ hasText: 'Group 15 Session 50' });
    await selectedItem.waitFor({ state: 'visible', timeout: 5_000 });
    const initialScrollTop = await page.locator('.side-scroll').evaluate((el) => el.scrollTop);
    assert.ok(
      initialScrollTop > 1_000,
      `[${vp.name}] P2-4 initial mount must scroll deep selected session into view (scrollTop=${initialScrollTop})`,
    );

    const totalRowsAttr = Number(await virtualList.getAttribute('data-total-rows'));
    assert.equal(totalRowsAttr, 2_525, `[${vp.name}] expected 25 headers + 2500 sessions = 2525`);

    const mountedSessions = await page.locator('.session-list > li').count();
    const mountedHeaders = await page.getByTestId('session-group-head').count();
    const mountedTotal = mountedSessions + mountedHeaders;
    assert.ok(
      mountedTotal > 0 && mountedTotal <= 150,
      `[${vp.name}] mounted DOM rows (${mountedTotal}) must be > 0 and <= 150`,
    );

    // P2-6: Sidebar content search clears synchronously when query shrinks below threshold (e.g. "alpha" -> "a").
    const sidebarSearch = page.locator('.side-tools input[type="search"]').first();
    await sidebarSearch.fill('alpha');
    await page
      .getByTestId('sidebar-content-match')
      .first()
      .waitFor({ state: 'visible', timeout: 5_000 });
    await sidebarSearch.fill('a');
    assert.equal(
      await page.getByTestId('sidebar-content-match').count(),
      0,
      `[${vp.name}] P2-6 shrinking sidebar query below threshold must synchronously clear stale matches`,
    );
    await sidebarSearch.fill('');
    await virtualList.waitFor({ state: 'visible', timeout: 5_000 });

    // Scroll deep into the list and verify virtualization advances and stays bounded <= 150.
    await page.locator('.side-scroll').evaluate((el) => {
      el.scrollTop = 40_000;
      el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(80);
    const mountedAfterScroll =
      (await page.locator('.session-list > li').count()) +
      (await page.getByTestId('session-group-head').count());
    assert.ok(
      mountedAfterScroll > 0 && mountedAfterScroll <= 150,
      `[${vp.name}] mounted rows after scroll (${mountedAfterScroll}) must stay <= 150`,
    );

    // Scroll back to top and collapse first group -> total rows decreases by 100.
    await page.locator('.side-scroll').evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(80);
    await page.locator('.session-group-toggle').first().click();
    await page.waitForTimeout(50);
    const afterCollapseTotal = Number(await virtualList.getAttribute('data-total-rows'));
    assert.equal(
      afterCollapseTotal,
      2_425,
      `[${vp.name}] collapsing a 100-session group must reduce flatRows from 2525 to 2425`,
    );

    await assertNoHorizontalOverflow(page, vp.name);

    // E29: CommandPalette stale query Enter guard + IME composition Enter guard.
    await page.evaluate(() => {
      (window as unknown as { __TRACK77_OPEN_PALETTE__?: () => void }).__TRACK77_OPEN_PALETTE__?.();
    });
    const input = page.getByTestId('command-palette-search');
    await input.waitFor({ state: 'visible' });

    // Type query A ("alpha") and wait for A's content match to load.
    await input.fill('alpha');
    const alphaMatch = page.getByTestId('command-palette-content-match');
    await alphaMatch.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await alphaMatch.getAttribute('data-match-session-id'), 'session-alpha');

    // Immediately change query to B ("beta") and press Enter during debounce/loading!
    await input.fill('beta');
    await input.press('Enter');
    await page.waitForTimeout(40);
    const openedDuringStale = await page.evaluate(
      () =>
        (
          window as unknown as {
            __TRACK77_GET_OPENED_MATCHES__?: () => Array<{ sessionId: string; messageId: string }>;
          }
        ).__TRACK77_GET_OPENED_MATCHES__?.() ?? [],
    );
    assert.equal(
      openedDuringStale.length,
      0,
      `[${vp.name}] pressing Enter right after changing A -> B must NEVER open stale session-alpha`,
    );

    // Wait for B's fresh result to arrive.
    await page
      .locator(
        '[data-testid="command-palette-content-match"][data-match-session-id="session-beta"]',
      )
      .waitFor({ state: 'visible', timeout: 5_000 });

    // Simulate IME composition Enter (isComposing = true / keyCode = 229): must NOT trigger navigation.
    await input.evaluate((el) => {
      const ev = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      Object.defineProperty(ev, 'keyCode', { value: 229 });
      el.dispatchEvent(ev);
    });
    await page.waitForTimeout(40);
    const openedDuringIme = await page.evaluate(
      () =>
        (
          window as unknown as {
            __TRACK77_GET_OPENED_MATCHES__?: () => Array<{ sessionId: string; messageId: string }>;
          }
        ).__TRACK77_GET_OPENED_MATCHES__?.() ?? [],
    );
    assert.equal(
      openedDuringIme.length,
      0,
      `[${vp.name}] IME composing Enter must NEVER trigger palette item open`,
    );

    // Real Enter after B is fresh MUST open session-beta.
    await input.press('Enter');
    await page.waitForTimeout(50);
    const openedFresh = await page.evaluate(
      () =>
        (
          window as unknown as {
            __TRACK77_GET_OPENED_MATCHES__?: () => Array<{ sessionId: string; messageId: string }>;
          }
        ).__TRACK77_GET_OPENED_MATCHES__?.() ?? [],
    );
    assert.equal(openedFresh.length, 1);
    assert.equal(openedFresh[0]!.sessionId, 'session-beta');

    await context.close();
  }
});
