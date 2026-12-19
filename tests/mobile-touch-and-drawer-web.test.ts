import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';

// Self-contained consumer: real SessionRow / useRowMenu / PierSidePane /
// PierToolsMenu against a minimal in-memory runtime host. No hub or build
// output is required; the assertion surface is the same source the app ships.
const consumerSource = `
import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PierSidePane, PierToolsMenu, PierToolsMenuGrid } from '@ai-pier/react';
import '@ai-pier/react/styles.css';
import '../../apps/web/src/design-system.css';
import '../../apps/web/src/workspace/execution-panel.css';
import '../../apps/web/src/workspace/control-chips.css';
import { SessionRow } from '../react/src/sidebar/SessionRow.tsx';
import { useRowMenu } from '../react/src/sidebar/RowMenu.tsx';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') || 'light';
const bench = params.get('bench') || 'rows';
document.documentElement.setAttribute('data-theme', theme);

const sLp = { id:'lp', title:'Long Press Session', agent:'codex', agentLabel:'Codex',
  updatedAt:new Date().toISOString(), activity:{ state:'idle' }, cwd:'/tmp/demo' };
const sDrag = { id:'drag', title:'Drag Cancel Session', agent:'claude', agentLabel:'Claude',
  updatedAt:new Date().toISOString(), activity:{ state:'running' } };
const sFail = { id:'fail', title:'Failed Attention Session', agent:'codex', agentLabel:'Codex',
  updatedAt:new Date().toISOString(), activity:{ state:'failed' } };
const sQuick = { id:'quick', title:'Quick Action Session', agent:'codex', agentLabel:'Codex',
  updatedAt:new Date().toISOString(), activity:{ state:'idle' } };

window.selectedIds = [];
window.dismissed = 0;
window.drawerDone = 0;
window.openedKeys = [];
window.drawerEvents = [];

const snapshot = { activeTabId: undefined, openTabIds: [] };
const mockHost = {
  subscribe() { return function () {}; },
  getSnapshot() { return snapshot; },
  setSidePaneContext() { return function () {}; },
  watchVisibility() { return function () {}; },
  getSidePaneTab() { return undefined; },
  visibleSidePaneTabs() {
    return [
      { key:'demo:notes', pluginId:'demo', tab:{ id:'notes', title:'Notes', icon:'file' } },
      { key:'demo:board', pluginId:'demo', tab:{ id:'board', title:'Board', icon:'html' } },
    ];
  },
  openSidePaneTab(key) { window.openedKeys.push(key); },
};

function RowBench() {
  const menuApi = useRowMenu('zh');
  const props = {
    locale:'zh',
    onSelectSession(id) { window.selectedIds.push(id); },
  };
  const row = (session, options, extra) => h(SessionRow, {
    options: Object.assign({ session }, options || {}),
    context: Object.assign({
      props,
      attention: new Set(),
      attentionMode: false,
      menu: {
        openRowMenu: menuApi.openRowMenu,
        setOpenRowMenu: menuApi.setOpenRowMenu,
        openSessionMenuAt: menuApi.openSessionMenuAt,
      },
    }, extra || {}),
  });
  return h('div', { 'data-pier-sidebar':'', 'data-pier-theme':theme },
    h('ul', { style:{ listStyle:'none', margin:0, padding:'8px 8px 24px' } },
      row(sLp, {}, { onRenameSession() {} }),
      row(sDrag, {}, { onRenameSession() {} }),
      row(sFail, {}, { attentionMode:true, onDismissAttention() { window.dismissed += 1; } }),
      row(sQuick, { quickAction:{
        label:'归档', title:'归档会话', icon:'archive', testId:'quick-only-btn', onClick() {},
      } }, { attentionMode:true }),
    ),
    menuApi.menu,
  );
}

function ControlsBench() {
  return h('div', {
    'data-pier-sidebar':'', 'data-pier-theme':theme,
    style:{ padding:'16px', display:'flex', flexDirection:'column', gap:'24px' },
  },
    h('button', { type:'button', className:'sidebar-filter-btn', 'data-testid':'filter-btn',
      'aria-label':'筛选' },
      h('svg', { width:14, height:14, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor',
        strokeWidth:2 }, h('path', { d:'M3 6h18M6 12h12M10 18h4' }))),
    h('button', { type:'button', className:'exec-trigger', 'data-testid':'exec-trigger' },
      h('span', { className:'exec-seg exec-seg-runtime' }, 'Claude'),
      h('span', { className:'exec-dot-sep' }, '·'),
      h('span', { className:'exec-seg exec-seg-model' },
        h('span', { className:'exec-model-name' }, 'Opus 4.6'))),
    h('div', { className:'approval-card' },
      h('div', { className:'decision-actions' },
        h('button', { type:'button', 'data-testid':'approval-allow' }, 'Allow'),
        h('button', { type:'button', 'data-testid':'approval-deny' }, 'Deny'))),
    h('button', { type:'button', className:'question-option', 'data-testid':'question-option' },
      'Option A'),
    h('div', { className:'question-actions' },
      h('button', { type:'button', className:'btn', 'data-testid':'question-submit' }, 'Submit')),
    h('button', { type:'button', className:'question-reopen', 'data-testid':'question-reopen' },
      'Reopen'),
  );
}

function ToolsBench() {
  return h('div', { style:{ padding:'16px' }, 'data-pier-theme':theme },
    h(PierToolsMenu, { host:mockHost, presentation:'auto', theme, locale:'zh',
      session:sLp, sessionId:'lp' }));
}

function DrawerBench() {
  const [ids, setIds] = useState(['notes','plan','peer']);
  const [activeId, setActiveId] = useState('notes');
  const [closed, setClosed] = useState(false);
  if (closed) return h('div', { 'data-testid':'drawer-closed' }, 'closed');
  const defs = {
    notes: { id:'notes', title:'Live Notes', content:h('div', { 'data-testid':'notes-body' }, 'notes') },
    plan: { id:'plan', title:'design-plan.md', content:h('h2', {}, 'Architecture Plan') },
    peer: { id:'peer', title:'Peer Session', content:h('div', {}, 'peer'),
      actionButtons:[{ id:'done', label:'Done', onClick() { window.drawerDone += 1; } }] },
  };
  return h(PierSidePane, {
    open:true, storageKey:false, theme, locale:'zh',
    tabs:ids.map((id) => defs[id]),
    activeTabId:activeId,
    onSelectTab:setActiveId,
    onClose() { setClosed(true); },
    onCloseTab(id) {
      setIds((prev) => prev.filter((item) => item !== id));
      setActiveId((current) => (current === id ? '' : current));
    },
    drawerLauncher:h(PierToolsMenuGrid, { host:mockHost, theme, locale:'zh', sessionId:'lp' }),
    onDrawerOpenChange(open) { window.drawerEvents.push(open); },
  });
}

function App() {
  if (bench === 'rows') return h(RowBench);
  if (bench === 'controls') return h(ControlsBench);
  if (bench === 'tools') return h(ToolsBench);
  return h(DrawerBench);
}

createRoot(document.querySelector('#app')).render(h(App));
`;

const HIT_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0, -18],
  [0, 18],
  [-18, 0],
  [18, 0],
  [-18, -18],
  [18, 18],
];

async function buildConsumer() {
  const result = await build({
    stdin: {
      resolveDir: resolve('packages/vue'),
      contents: consumerSource,
    },
    write: false,
    outfile: 'entry.js',
    bundle: true,
    format: 'esm',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
  });
  return new Map(result.outputFiles.map((file) => [file.path.split('/').at(-1), file.contents]));
}

async function probeHits(page: Page, selector: string) {
  return page.evaluate(
    ({ selector, points }) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error('missing target ' + selector);
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      return points.map(([dx, dy]) => {
        const hit = document.elementFromPoint(cx + dx, cy + dy);
        return Boolean(hit && (hit === el || el.contains(hit)));
      });
    },
    { selector, points: HIT_POINTS.map(([x, y]) => [x, y]) },
  );
}

async function pseudoSize(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error('missing target ' + sel);
    const cs = getComputedStyle(el, '::before');
    return { width: cs.width, height: cs.height, content: cs.content };
  }, selector);
}

test(
  'mobile WP4/WP5: coarse 44px hit zones, row long-press, tools sheet and drawer chrome',
  { timeout: 180_000 },
  async (t) => {
    const files = await buildConsumer();
    const server = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/?') || url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<!doctype html><html lang="zh"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1">' +
            '<link rel="stylesheet" href="/entry.css"></head>' +
            '<body><div id="app"></div><script type="module" src="/entry.js"></script></body></html>',
        );
      } else if (files.has(url.slice(1))) {
        res.setHeader(
          'Content-Type',
          url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        );
        res.end(files.get(url.slice(1)));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    async function openMobilePage(bench: string, theme: 'light' | 'dark') {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 2,
      });
      page.setDefaultTimeout(8000);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'pointer', value: 'coarse' },
          { name: 'hover', value: 'none' },
        ],
      });
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.goto(`${origin}/?bench=${bench}&theme=${theme}`);
      return { page, errors };
    }

    async function assertNoOverflow(page: Page, label: string) {
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(overflow <= 1, `${label} has no horizontal overflow (${overflow}px)`);
    }

    for (const theme of ['light', 'dark'] as const) {
      // ---- Rows: long-press, drag cancel, 44px pseudo hit zones ----
      {
        const { page, errors } = await openMobilePage('rows', theme);
        const menuBtn = '.session-item:has([data-session-id="lp"]) .session-menu-btn';
        const dismissBtn = '.session-item:has([data-session-id="fail"]) .session-dismiss-btn';
        const quickBtn = '.session-item:has([data-session-id="quick"]) .session-quick-action-btn';
        await page.locator(menuBtn).waitFor();
        await page.locator(dismissBtn).waitFor();
        await page.locator(quickBtn).waitFor();

        const rowMinHeight = await page
          .locator('[data-session-id="lp"]')
          .evaluate((el) => getComputedStyle(el).minHeight);
        assert.equal(rowMinHeight, '56px', `${theme} row min-height 56px`);
        for (const selector of [menuBtn, dismissBtn, quickBtn]) {
          const pseudo = await pseudoSize(page, selector);
          assert.equal(pseudo.width, '44px', `${theme} ${selector} ::before width`);
          assert.equal(pseudo.height, '44px', `${theme} ${selector} ::before height`);
          const hits = await probeHits(page, selector);
          assert.ok(
            hits.every(Boolean),
            `${theme} ${selector} 44px zone all points hit the control: ${hits.join(',')}`,
          );
        }
        await assertNoOverflow(page, `${theme} rows`);

        const rowBox = await page.locator('[data-session-id="lp"]').boundingBox();
        assert.ok(rowBox);
        await page.mouse.move(rowBox.x + 70, rowBox.y + rowBox.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(600);
        const contextMenu = page.getByTestId('session-context-menu');
        await contextMenu.waitFor({ state: 'visible' });
        assert.ok(
          await contextMenu.getByTestId('session-menu-item-rename').isVisible(),
          `${theme} long-press opens the row menu`,
        );
        await page.mouse.up();
        await page.waitForTimeout(60);
        const selectedAfterLongPress = await page.evaluate(
          () => (window as unknown as { selectedIds: string[] }).selectedIds,
        );
        assert.deepEqual(selectedAfterLongPress, [], `${theme} long-press suppresses select`);
        await page.keyboard.press('Escape');
        await contextMenu.waitFor({ state: 'hidden' });

        const dragBox = await page.locator('[data-session-id="drag"]').boundingBox();
        assert.ok(dragBox);
        const startX = dragBox.x + 80;
        const startY = dragBox.y + dragBox.height / 2;
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        for (let i = 1; i <= 5; i += 1) {
          await page.mouse.move(startX + i * 10, startY + (i % 2 === 0 ? 3 : -3));
        }
        await page.waitForTimeout(600);
        assert.equal(
          await page.getByTestId('session-context-menu').count(),
          0,
          `${theme} drag past slop cancels long-press`,
        );
        await page.mouse.up();

        await page.locator('[data-session-id="quick"]').click();
        await page.waitForFunction(() =>
          (window as unknown as { selectedIds: string[] }).selectedIds.includes('quick'),
        );
        assert.deepEqual(errors, [], `${theme} rows errors: ${errors.join(',')}`);
        await page.close();
        t.diagnostic(`rows long-press/hit-zones ${theme} passed`);
      }

      // ---- Static controls: real 44px boxes under coarse pointer ----
      {
        const { page, errors } = await openMobilePage('controls', theme);
        const targets = [
          '[data-testid="filter-btn"]',
          '[data-testid="exec-trigger"]',
          '[data-testid="approval-allow"]',
          '[data-testid="approval-deny"]',
          '[data-testid="question-option"]',
          '[data-testid="question-submit"]',
          '[data-testid="question-reopen"]',
        ];
        for (const selector of targets) {
          await page.locator(selector).waitFor();
        }
        const filterBox = await page.locator('[data-testid="filter-btn"]').boundingBox();
        assert.ok(filterBox && filterBox.width >= 44 && filterBox.height >= 44);
        for (const selector of [
          '[data-testid="exec-trigger"]',
          '[data-testid="approval-allow"]',
          '[data-testid="question-option"]',
          '[data-testid="question-submit"]',
          '[data-testid="question-reopen"]',
        ]) {
          const box = await page.locator(selector).boundingBox();
          assert.ok(box && box.height >= 44, `${theme} ${selector} height >= 44 (${box?.height})`);
        }
        for (const selector of targets) {
          const hits = await probeHits(page, selector);
          assert.ok(
            hits.every(Boolean),
            `${theme} ${selector} touch zone samples all hit: ${hits.join(',')}`,
          );
        }
        await assertNoOverflow(page, `${theme} controls`);
        assert.deepEqual(errors, [], `${theme} controls errors: ${errors.join(',')}`);
        await page.close();
        t.diagnostic(`controls 44px targets ${theme} passed`);
      }

      // ---- Tools auto sheet: 3-column grid + contrast + viewport fit ----
      {
        const { page, errors } = await openMobilePage('tools', theme);
        const trigger = page.getByTestId('plugin-sidepane-tools-trigger');
        await trigger.waitFor();
        await trigger.click();
        const dialog = page.getByTestId('plugin-sidepane-tools-menu');
        await dialog.waitFor({ state: 'visible' });
        const grid = dialog.getByTestId('plugin-sidepane-tools-grid');
        await grid.waitFor({ state: 'visible' });
        const columns = await grid.evaluate(
          (el) => getComputedStyle(el).gridTemplateColumns.split(' ').length,
        );
        assert.equal(columns, 3, `${theme} tools sheet is a 3-column grid`);
        const cells = grid.getByTestId('plugin-sidepane-trigger');
        assert.ok((await cells.count()) >= 2, `${theme} grid lists mock tools`);
        const cellBox = await cells.first().boundingBox();
        assert.ok(cellBox && cellBox.height >= 72, `${theme} grid cells are >=72px tall`);

        const contrast = await page.evaluate(() => {
          function parse(color: string): [number, number, number, number] {
            const match = /rgba?\(([^)]+)\)/.exec(color);
            if (!match) throw new Error('bad color ' + color);
            const parts = match[1]!.split(',').map((part) => Number.parseFloat(part.trim()));
            return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
          }
          function linear(value: number) {
            const channel = value / 255;
            return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          }
          function luminance(rgba: [number, number, number, number]) {
            return 0.2126 * linear(rgba[0]) + 0.7152 * linear(rgba[1]) + 0.0722 * linear(rgba[2]);
          }
          function ratio(a: [number, number, number, number], b: [number, number, number, number]) {
            const la = luminance(a);
            const lb = luminance(b);
            const high = Math.max(la, lb);
            const low = Math.min(la, lb);
            return (high + 0.05) / (low + 0.05);
          }
          const titles = Array.from(
            document.querySelectorAll(
              '[data-testid="plugin-sidepane-tools-grid"] .pier-sp-tools-grid-title',
            ),
          );
          return titles.map((title) => {
            const element = title as HTMLElement;
            const textColor = parse(getComputedStyle(element).color);
            let background: [number, number, number, number] = [0, 0, 0, 0];
            let node: Element | null = element;
            while (node) {
              const candidate = parse(getComputedStyle(node).backgroundColor);
              if (candidate[3] > 0) {
                background = candidate;
                break;
              }
              node = node.parentElement;
            }
            return { label: element.textContent, ratio: ratio(textColor, background) };
          });
        });
        assert.ok(contrast.length >= 2);
        for (const entry of contrast) {
          assert.ok(
            entry.ratio >= 4.5,
            `${theme} grid label "${entry.label}" contrast ${entry.ratio.toFixed(2)} < 4.5`,
          );
        }
        const dialogBox = await dialog.boundingBox();
        assert.ok(dialogBox);
        assert.ok(dialogBox.x >= -1 && dialogBox.x + dialogBox.width <= 391);
        await assertNoOverflow(page, `${theme} tools`);
        assert.deepEqual(errors, [], `${theme} tools errors: ${errors.join(',')}`);
        await page.close();
        t.diagnostic(`tools sheet grid/contrast ${theme} passed`);
      }

      // ---- Drawer chrome: switcher, actions sheet, launcher, back ----
      {
        const { page, errors } = await openMobilePage('drawer', theme);
        const chrome = page.getByTestId('side-pane-drawer-chrome');
        await chrome.waitFor();
        const back = page.getByTestId('side-pane-back');
        await back.waitFor({ state: 'visible' });
        const tabsTrigger = page.getByTestId('side-pane-tabs-trigger');
        const triggerBox = await tabsTrigger.boundingBox();
        assert.ok(triggerBox && triggerBox.height >= 44, `${theme} tab trigger >=44px`);
        await page.waitForFunction(() =>
          (window as unknown as { drawerEvents: boolean[] }).drawerEvents.includes(true),
        );

        await tabsTrigger.click();
        const tabsSheet = page.getByTestId('side-pane-tabs-sheet');
        await tabsSheet.waitFor({ state: 'visible' });
        assert.ok(
          (await tabsSheet.getByTestId('side-pane-tab-option').count()) >= 3,
          `${theme} switcher lists every tab`,
        );
        await tabsSheet
          .getByTestId('side-pane-tab-option')
          .filter({ hasText: 'design-plan.md' })
          .click();
        await tabsSheet.waitFor({ state: 'hidden' });
        await page.getByRole('heading', { name: 'Architecture Plan' }).waitFor();
        assert.ok(
          (await tabsTrigger.locator('.pier-sp-drawer-tab-name').textContent())?.includes(
            'design-plan.md',
          ),
        );

        await tabsTrigger.click();
        await tabsSheet.waitFor({ state: 'visible' });
        await tabsSheet
          .getByTestId('side-pane-tab-option')
          .filter({ hasText: 'Peer Session' })
          .click();
        await tabsSheet.waitFor({ state: 'hidden' });
        const actionsTrigger = page.getByTestId('side-pane-actions-trigger');
        await actionsTrigger.waitFor();
        const actionsBox = await actionsTrigger.boundingBox();
        assert.ok(actionsBox && actionsBox.width >= 44, `${theme} actions trigger >=44px`);
        await actionsTrigger.click();
        const actionsSheet = page.getByTestId('side-pane-actions-sheet');
        await actionsSheet.waitFor({ state: 'visible' });
        await actionsSheet
          .getByTestId('side-pane-drawer-action')
          .filter({ hasText: 'Done' })
          .click();
        await actionsSheet.waitFor({ state: 'hidden' });
        await page.waitForFunction(
          () => (window as unknown as { drawerDone: number }).drawerDone === 1,
        );

        await tabsTrigger.click();
        await tabsSheet.waitFor({ state: 'visible' });
        await tabsSheet
          .locator('[data-testid="side-pane-tab-option-close"][data-tab-id="notes"]')
          .click();
        const launcherGrid = tabsSheet.getByTestId('plugin-sidepane-tools-grid');
        await launcherGrid.waitFor({ state: 'visible' });
        await launcherGrid
          .getByTestId('plugin-sidepane-trigger')
          .filter({ hasText: 'Notes' })
          .click();
        await tabsSheet.waitFor({ state: 'hidden' });
        await page.waitForFunction(() =>
          (window as unknown as { openedKeys: string[] }).openedKeys.includes('demo:notes'),
        );

        await back.click();
        await page.getByTestId('drawer-closed').waitFor();
        await page.waitForFunction(() =>
          (window as unknown as { drawerEvents: boolean[] }).drawerEvents.includes(false),
        );
        await assertNoOverflow(page, `${theme} drawer`);
        assert.deepEqual(errors, [], `${theme} drawer errors: ${errors.join(',')}`);
        await page.close();
        t.diagnostic(`drawer chrome flows ${theme} passed`);
      }
    }
  },
);
