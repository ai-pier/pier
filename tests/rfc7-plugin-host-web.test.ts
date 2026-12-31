import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import {
  checkWidth,
  checkHeaderActions,
  checkStandalone,
  checkTabOverflow,
  webHeaderContext,
} from './cockpit-ux.ts';
import { waitForOverlayHistorySettled } from './helpers/mobile-nav.ts';
import type { NativeSession } from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { createFilesPlugin } from '../plugins/files/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createUsagePlugin } from '../plugins/usage/src/index.ts';

const extension = `
export function register(host) {
  let visible = false;
  host.registerWorkspaceView({
    id:'board', title:'Board',
    mount(node, ctx) {node.textContent = 'Board ' + ctx.theme},
  });
  host.registerSlot('session.header.actions', node => {
    const button = document.createElement('button');
    button.className = 'icon-button';
    button.dataset.testid = 'header-action';
    button.textContent = '+';
    node.append(button);
    return () => button.remove();
  });
  host.registerSlot('settings.plugin', (node, ctx) => {
    const input = document.createElement('input');
    input.dataset.testid = 'settings';
    node.append(input);
    return {
      update(next) {input.placeholder = next.isEn ? 'English' : '中文'},
      dispose() {input.remove(); window.disposed = (window.disposed || 0) + 1},
    };
  });
  host.registerSlot('workbench.sidePane', (node, ctx) => {
    node.textContent = 'Companion ' + ctx.sessionId;
  });
  for (const [id, title] of [['logs', 'Build log'], ['output', 'Test output']]) {
    host.registerSidePaneTab({
      id, title, isVisible: () => false,
      mount(node) {node.textContent = title},
    });
  }
  host.registerSidePaneTab({
    id:'notes', title:'Notes', order:1,
    isVisible(ctx){ return visible && ctx.cwd !== 'hide' },
    watchVisibility(ctx, notify) {
      const timer = setTimeout(() => {visible = true; notify()}, 35);
      return () => clearTimeout(timer);
    },
    mount(node, ctx) {
      node.textContent = 'Notes ' + ctx.theme;
      ctx.registerCommand({id:'note', title:'Note', run(){}});
    },
  });
}
`;

async function consumer(framework: 'react' | 'vue') {
  const react = framework === 'react';
  const result = await build({
    stdin: {
      resolveDir: resolve('packages/vue'),
      contents: `
        import {PierClient, createPierWebPluginHost} from '@ai-pier/sdk';
        import {PierPluginHost, PierPluginSlot, PierToolsMenu, PierSidePane, PierPluginWorkspaceView, usePierPluginHost} from '@ai-pier/${framework}';
        import '@ai-pier/${framework}/styles.css';
        import {PierUsageBadge} from '../../plugins/usage/src/${react ? 'ui' : 'vue'}/index.ts';
        ${
          react
            ? "import {createElement as h, useState, StrictMode} from 'react';import {createRoot} from 'react-dom/client';"
            : "import {createApp, h, ref} from 'vue';"
        }
        const client = new PierClient({baseUrl:'/pier-hub', token:location.hash.slice(1)});
        const session = window.session;
        const actions = {
          appendComposerContext(payload) {window.drafts.push(payload)},
        };
        window.drafts = [];
        const options = {actions, allowPlugins:['files','usage','matters','probe']};
        const params = new URLSearchParams(location.search);
        const theme = params.get('theme');
        const toolsPresentation = params.get('presentation') || undefined;
        const standalone = params.has('slot');
        const controlled = params.has('active') ? {
          activeTabId:'usage:usage',
          openTabIds:params.has('tabs') ? ['files:files','usage:usage','usage:usage','other:unknown'] : undefined,
        } : {};
        const external = theme === 'dark' ? createPierWebPluginHost(client,options) : undefined;
        const provider = external ? {host:external} : {client,...options};
        if (standalone) provider['data-pier-theme'] = theme;
        const pane = (en, onClose) => {
          if (standalone) return h('div',{id:'direct-badge'},[h(PierUsageBadge,{client,theme,sessionId:session.id})]);
          if (en) return h(PierSidePane, {
            onClose, theme, locale:'en',
            tabs:[{id:'custom', title:'Review', subtitle:'Review',
              actionButtons:[{id:'done', label:'Done', onClick:onClose}]}],
          });
          return h(PierSidePane, {...controlled, defaultWidth:380, pluginTabs:external?.sidePaneTabs});
        };
        const settings = (en) => h(PierPluginSlot, {
          name:'settings.plugin', pluginId:'probe', context:{isEn:en},
        });
        const tools = (en) => standalone
          ? h(PierPluginSlot, {name:'session.header.actions', context:{session,isEn:en}})
          : h(PierToolsMenu, {
          ...controlled, session, sessionId:session.id, cwd:en ? 'hide' : session.cwd,
          showHeaderActions:true, theme, locale:en ? 'en' : 'zh',
          ...(toolsPresentation ? { presentation: toolsPresentation } : {}),
        });
        const board = en => {
          if (!en) return null;
          const host = window.pluginHost;
          return h(PierPluginWorkspaceView, {
            entry:host.getWorkspaceView('probe:board'),
            context:{
              client:host.getSidePaneClient(), theme, locale:'en', isEn:true, isActive:true,
              selectSession(){}, openSidePaneTab:host.openSidePaneTab, navigateView(){},
            },
          });
        };
        const mount = document.querySelector('#app');
        ${
          react
            ? `
          function Body(){
            const [en,setEn] = useState(false);
            window.pluginHost = usePierPluginHost();
            return h('div',{className:'layout'},h('header',null,
              h('button',{className:'icon-button',onClick:()=>setEn(!en)},'Switch'),settings(en),tools(en)),
              board(en), pane(en,()=>setEn(false)));
          }
          const root = createRoot(mount);
          root.render(h(StrictMode,null,h(PierPluginHost,provider,h(Body))));
          window.unmount = () => root.unmount();
        `
            : `
          const Body = {setup(){
            const en = ref(false);
            const host = usePierPluginHost();
            return () => {
              window.pluginHost = host.value;
              return h('div',{class:'layout'},[
                h('header',[h('button',{class:'icon-button',onClick:()=>en.value=!en.value},'Switch'),settings(en.value),tools(en.value)]),
                board(en.value), pane(en.value,()=>en.value=false),
              ]);
            };
          }};
          const app = createApp({render:()=>h(PierPluginHost,provider,{default:()=>h(Body)})});
          app.mount(mount);
          window.unmount = () => app.unmount();
        `
        }
      `,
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

async function clickWebUsage(page: Page, density: 'full' | 'compact' | 'stacked') {
  const context = await webHeaderContext(page, density);
  await context.getByTestId('pier-usage-badge').click();
  await page.getByTestId('session-menu').waitFor({ state: 'hidden' });
}

async function checkFilesAndUsage(page: Page, clickUsage: () => Promise<void>) {
  const count = page.getByTestId('plugin-sidepane-tools-count');
  const pane = page.getByTestId('pier-side-pane');
  assert.equal(await count.textContent(), '1');
  await clickUsage();
  await pane.getByTestId('pier-usage-sidepane').waitFor();
  assert.deepEqual(await pane.getByRole('tab').allTextContents(), ['文件', '用量']);
  assert.equal(await count.textContent(), '2');
  await clickUsage();
  await pane.getByRole('tab', { name: '用量', selected: true }).waitFor();
  assert.deepEqual(await pane.getByRole('tab').allTextContents(), ['文件', '用量']);
  assert.equal(await count.textContent(), '2');
  await pane.locator('.pier-sp-tab.is-active [data-testid="side-pane-tab-close"]').click();
  await pane.getByTestId('pier-usage-sidepane').waitFor({ state: 'detached' });
  assert.equal(await count.textContent(), '1');
}

async function checkUsageTab(page: Page, width: number) {
  const pane = page.getByTestId('pier-side-pane');
  await pane.getByTestId('pier-usage-sidepane').waitFor();
  if (width === 390) {
    // Drawer chrome replaces the tab strip with a switcher trigger; the closed
    // switcher sheet still keeps its option in the DOM, so assert on the trigger.
    const tabTrigger = page.getByTestId('side-pane-tabs-trigger');
    await tabTrigger.waitFor({ state: 'visible' });
    assert.ok((await tabTrigger.textContent())?.includes('用量'));
  } else {
    assert.ok(await pane.getByRole('tab', { name: '用量', exact: true }).isVisible());
  }
  // Closed sheet options retain layout-free boxes; count only rendered titles.
  const visibleTitleCount = await pane
    .getByText('用量', { exact: true })
    .evaluateAll((nodes) => nodes.filter((node) => node.getClientRects().length > 0).length);
  assert.equal(visibleTitleCount, 1);
  assert.equal(await pane.getByTestId('side-pane-action-bar').count(), 0);
  assert.equal(await pane.locator('.pier-usage-sp-title').count(), 0);
  assert.ok(await pane.getByTestId('usage-open-dashboard-btn').isVisible());
  await pane.getByRole('button', { name: '刷新', exact: true }).click();
  await checkWidth(page);
  if (width === 390) {
    // Drawer chrome: tabs live in the switcher sheet; close via its row action.
    await page.getByTestId('side-pane-tabs-trigger').click();
    const tabsSheet = page.getByTestId('side-pane-tabs-sheet');
    await tabsSheet.waitFor({ state: 'visible' });
    await tabsSheet.getByTestId('side-pane-tab-option-close').click();
  } else {
    await pane.getByTestId('side-pane-tab-close').click();
  }
  await pane.waitFor({ state: 'detached' });
}

test(
  'React 19 and Vue 3 use authenticated subpath plugins, responsive tools, real usage and file draft actions',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'rfc7-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cwd = join(dir, 'project');
    await mkdir(cwd);
    await writeFile(join(cwd, 'quote.txt'), 'draft payload');
    const entryFile = join(dir, 'probe.js');
    await writeFile(entryFile, extension);
    const native: NativeSession = {
      nativeId: 'local',
      cwd,
      title: 'Test',
      updatedAt: new Date().toISOString(),
      activity: { state: 'waiting-input' },
    };
    let sent = 0;
    const createHub = (mode: 'web' | 'embed') =>
      createPierHub({
        ...(mode === 'web'
          ? { webRoot: resolve('apps/web/dist') }
          : { publicBasePath: '/pier-hub' }),
        stateDir: join(dir, mode),
        env: {},
        plugins: [
          createFilesPlugin(),
          createMattersPlugin(),
          createUsagePlugin({
            disableAutoDiscovery: true,
            disableStartupScan: true,
            runtimeRoots: [],
          }),
          { id: 'probe', protocolVersion: 1, name: 'Probe', web: { entryFile } },
        ],
        bindings: [
          {
            source: 'fixture',
            adapter: {
              agent: 'codex',
              async list() {
                return [native];
              },
              async lookup() {
                return native;
              },
              async read() {
                return { session: native, access: { mode: 'reply' }, messages: [] };
              },
              async send() {
                sent++;
                return { nativeId: native.nativeId };
              },
            },
          },
        ],
      });
    const hub = await createHub('embed');
    t.after(() => hub.close());
    const session = (await hub.service.list()).sessions[0];
    const upstream = await hub.listen();
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    for (const framework of ['react', 'vue'] as const) {
      const files = await consumer(framework);
      const server = createServer((req, res) => {
        const url = req.url!;
        if (url.startsWith('/pier-hub/api/')) {
          const proxy = request(
            upstream + url.slice('/pier-hub'.length),
            {
              method: req.method,
              headers: req.headers,
            },
            (response) => {
              res.writeHead(response.statusCode!, response.headers);
              response.pipe(res);
            },
          );
          proxy.on('error', (err) => res.destroy(err));
          req.pipe(proxy);
        } else if (url === '/favicon.ico') {
          res.writeHead(204).end();
        } else if (url.startsWith('/?')) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width">
          <link rel="icon" href="data:,">
          <link rel="stylesheet" href="/entry.css">
          <style>*{box-sizing:border-box}body{margin:0}.layout{display:flex;height:100vh}
          .layout > header{display:flex;align-items:center;align-self:flex-start;gap:6px;flex:1;min-width:0;padding:8px}
          header input{width:60px} .layout > header > button:first-child{border:3px solid purple}</style>
          <main id="app"></main><script>window.session=${JSON.stringify(session)}</script>
          <script type="module" src="/entry.js"></script>`);
        } else if (files.has(url.slice(1))) {
          res.setHeader('Content-Type', url.endsWith('.css') ? 'text/css' : 'text/javascript');
          res.end(files.get(url.slice(1)));
        } else res.writeHead(404).end();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => server.close());
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const controlled = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      controlled.setDefaultTimeout(6500);
      for (const [query, expected] of [
        ['active', ['用量']],
        ['active&tabs', ['文件', '用量']],
      ] as const) {
        await controlled.goto(
          `http://127.0.0.1:${address.port}/?theme=light&${query}#${hub.masterToken}`,
        );
        await controlled.getByTestId('pier-usage-sidepane').waitFor();
        const count = controlled.getByTestId('plugin-sidepane-tools-count');
        assert.equal(await count.textContent(), String(expected.length));
        assert.deepEqual(await controlled.getByRole('tab').allTextContents(), expected);
      }
      await controlled.close();
      for (const theme of ['light', 'dark']) {
        const standalone = await browser.newPage({ viewport: { width: 380, height: 844 } });
        standalone.setDefaultTimeout(6500);
        await standalone.goto(
          `http://127.0.0.1:${address.port}/?theme=${theme}&slot#${hub.masterToken}`,
        );
        await checkStandalone(standalone, theme);
        await standalone.close();
        t.diagnostic(`${framework} standalone slot ${theme} 380px passed`);
        for (const width of [1440, 390]) {
          const page = await browser.newPage({
            viewport: { width, height: width === 390 ? 844 : 900 },
          });
          page.setDefaultTimeout(6500);
          const errors: string[] = [];
          page.on('pageerror', (err) => errors.push(err.message));
          page.on('response', (res) => {
            if (res.status() >= 400) errors.push(new URL(res.url()).pathname + ' ' + res.status());
          });
          await page.goto(`http://127.0.0.1:${address.port}/?theme=${theme}#${hub.masterToken}`);
          const tools = page.getByTestId('plugin-sidepane-tools-trigger');
          await tools.waitFor();
          const badge = page.getByTestId('pier-usage-badge');
          await badge.waitFor();
          await checkHeaderActions(page, theme, 'embed');
          const custom = page.getByTestId('header-action');
          assert.equal(await custom.evaluate((el) => getComputedStyle(el).paddingLeft), '4px');
          assert.equal(await badge.evaluate((el) => getComputedStyle(el).borderRadius), '999px');
          assert.equal(
            await page
              .getByText('Switch', { exact: true })
              .evaluate((el) => getComputedStyle(el).borderLeftWidth),
            '3px',
          );
          const cookie = (await page.context().cookies()).find(
            (item) => item.name === 'pier_assets',
          );
          assert.ok(cookie?.httpOnly && cookie.path === '/pier-hub/api/plugins/');
          assert.match((await tools.textContent()) ?? '', /工具/);
          const color = await tools.evaluate((el) =>
            getComputedStyle(el).getPropertyValue('--pier-surface').trim(),
          );
          assert.equal(color, theme === 'dark' ? '#14171e' : '#ffffff');
          const input = page.getByTestId('settings');
          await input.fill('retained');
          const toggle = page.getByText('Switch', { exact: true });
          await toggle.click();
          await page.getByPlaceholder('English').waitFor();
          await page.getByText('Board ' + theme).waitFor();
          assert.equal(await input.inputValue(), 'retained');
          await page.getByTestId('plugin-sidepane-trigger').waitFor();
          assert.equal(await tools.count(), 0);
          if (width === 390) {
            // Drawer chrome folds tab action buttons into the actions sheet.
            await page.getByTestId('side-pane-actions-trigger').click();
            const actionsSheet = page.getByTestId('side-pane-actions-sheet');
            await actionsSheet.waitFor({ state: 'visible' });
            await actionsSheet.getByRole('button', { name: 'Done' }).click();
          } else {
            const customBar = page.getByTestId('side-pane-action-bar');
            await customBar.waitFor();
            assert.equal(await customBar.getByTestId('side-pane-subtitle').count(), 0);
            await customBar.getByRole('button', { name: 'Done' }).click();
          }
          await tools.click();
          await checkWidth(page);
          const items = page.getByRole('menuitem');
          assert.equal(await items.count(), 2);
          await items.filter({ hasText: 'Notes' }).click();
          const pane = page.getByTestId('pier-side-pane');
          await pane.getByText('Notes ' + theme).waitFor();
          assert.equal(await pane.getByTestId('side-pane-action-bar').count(), 0);
          await pane.getByText('Companion ' + session.id).waitFor();
          assert.equal(await pane.getAttribute('data-mode'), width === 390 ? 'drawer' : 'docked');
          assert.equal(await page.getByTestId('plugin-sidepane-tools-count').textContent(), '1');
          const close =
            width === 390
              ? page.getByTestId('side-pane-back')
              : page.getByTestId('side-pane-close');
          if (width === 390) await close.click();
          await tools.click();
          await items.filter({ hasText: '文件' }).click();
          await page.getByTestId('files-tree-file-quote.txt').click();
          assert.equal(await pane.getByTestId('side-pane-action-bar').count(), 0);
          await page.getByTestId('files-quote-btn').click();
          const drafts = await page.evaluate(
            () =>
              (
                window as unknown as {
                  drafts: { sessionId: string; markdown: string; focus: boolean }[];
                }
              ).drafts,
          );
          assert.equal(drafts.length, 1);
          assert.equal(drafts[0].sessionId, session.id);
          assert.equal(drafts[0].focus, true);
          assert.equal(
            drafts[0].markdown,
            '[quote.txt](' + pathToFileURL(join(cwd, 'quote.txt')).href + ')',
          );
          await checkWidth(page);
          if (width === 1440) {
            assert.equal(await page.getByTestId('plugin-sidepane-tools-count').textContent(), '2');
            await page.getByTestId('side-pane-tab').filter({ hasText: 'Notes' }).click();
            await pane.getByText('Notes ' + theme).waitFor();
            await pane
              .locator('[data-tab-id="probe:notes"] [data-testid="side-pane-tab-close"]')
              .click();
            await checkFilesAndUsage(page, () => page.locator('.pier-usage-badge').click());
            await badge.click();
            await checkTabOverflow(page);
          }
          await close.click();
          await badge.click();
          await checkUsageTab(page, width);
          await checkWidth(page);
          await page.evaluate(() => (window as unknown as { unmount(): void }).unmount());
          await page.waitForFunction(
            () => (window as unknown as { disposed: number }).disposed === 1,
          );
          if (theme === 'dark') {
            assert.equal(await page.locator('link[data-pier-plugin]').count(), 3);
            await page.evaluate(() =>
              (window as unknown as { pluginHost: { dispose(): void } }).pluginHost.dispose(),
            );
          }
          await page.locator('link[data-pier-plugin]').waitFor({ state: 'detached' });
          const final = await page.evaluate(() => {
            const w = window as unknown as {
              disposed: number;
              pluginHost: {
                getSnapshot(): { pluginIds: string[]; commands: unknown[]; failures: unknown[] };
              };
            };
            const { pluginIds, commands, failures } = w.pluginHost.getSnapshot();
            return { pluginIds, commands, failures, disposed: w.disposed };
          });
          assert.deepEqual(final, { pluginIds: [], commands: [], failures: [], disposed: 1 });
          assert.deepEqual(
            errors,
            [],
            framework + ' ' + theme + ' ' + width + ' ' + errors.join(','),
          );
          await page.close();
          t.diagnostic(`${framework} ${theme} ${width}px passed`);
        }
      }
      // Explicit presentation="sheet": 3-column grid inside the PierSheet dialog.
      const sheetPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
      sheetPage.setDefaultTimeout(6500);
      const sheetErrors: string[] = [];
      sheetPage.on('pageerror', (err) => sheetErrors.push(err.message));
      await sheetPage.goto(
        `http://127.0.0.1:${address.port}/?theme=light&presentation=sheet#${hub.masterToken}`,
      );
      const sheetTrigger = sheetPage.getByTestId('plugin-sidepane-tools-trigger');
      await sheetTrigger.waitFor();
      await sheetTrigger.click();
      const toolsDialog = sheetPage.getByTestId('plugin-sidepane-tools-menu');
      await toolsDialog.waitFor({ state: 'visible' });
      const grid = toolsDialog.getByTestId('plugin-sidepane-tools-grid');
      await grid.waitFor({ state: 'visible' });
      const gridCells = grid.getByTestId('plugin-sidepane-trigger');
      // Plugin tabs register asynchronously; the probe Notes tab also flips
      // visible through its watchVisibility timer, so wait for both anchors.
      await gridCells.filter({ hasText: '文件' }).first().waitFor({ state: 'visible' });
      await gridCells.filter({ hasText: 'Notes' }).first().waitFor({ state: 'visible' });
      assert.ok((await gridCells.count()) >= 2, 'sheet grid lists the visible tools');
      const columnCount = await grid.evaluate(
        (el) => getComputedStyle(el).gridTemplateColumns.split(' ').length,
      );
      assert.equal(columnCount, 3, 'tools sheet uses a 3-column grid');
      await gridCells.filter({ hasText: '文件' }).first().click();
      const sheetPane = sheetPage.getByTestId('pier-side-pane');
      await sheetPane.waitFor();
      assert.equal(await sheetPane.getAttribute('data-mode'), 'drawer');
      await sheetPage.getByTestId('files-tree-file-quote.txt').waitFor();
      assert.deepEqual(sheetErrors, [], framework + ' sheet errors: ' + sheetErrors.join(','));
      await sheetPage.close();
      t.diagnostic(`${framework} presentation=sheet 390px passed`);
    }
    const web = await createHub('web');
    t.after(() => web.close());
    const origin = await web.listen();
    const current = (await web.service.list()).sessions[0];
    for (const theme of ['light', 'dark']) {
      for (const width of [1440, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 844 } });
        page.setDefaultTimeout(8000);
        await page.addInitScript((value) => localStorage.setItem('ai-pier.theme', value), theme);
        await page.goto(
          origin + '/#token=' + web.masterToken + '&session=' + encodeURIComponent(current.id),
        );
        const density = width === 1440 ? 'full' : 'stacked';
        const context = await webHeaderContext(page, density);
        await context.getByTestId('header-action').waitFor();
        await checkHeaderActions(page, theme, width === 1440 ? 'inline' : 'sheet');
        if (width === 1440) {
          await page.getByTestId('plugin-sidepane-tools-trigger').click();
          await page.getByRole('menuitem').filter({ hasText: '文件' }).click();
          await page.getByTestId('files-tree-file-quote.txt').waitFor();
          await checkFilesAndUsage(page, () => clickWebUsage(page, 'compact'));
          await page.getByTestId('side-pane-close').click();
        } else {
          await page.keyboard.press('Escape');
          await page.getByTestId('session-menu').waitFor({ state: 'hidden' });
          await waitForOverlayHistorySettled(page);
        }
        await clickWebUsage(page, density);
        await checkUsageTab(page, width);
        await clickWebUsage(page, density);
        await page.getByTestId('usage-open-dashboard-btn').click();
        await page.getByRole('heading', { name: '多通道 Token 用量看板' }).waitFor();
        await page.close();
        t.diagnostic(`web ${theme} ${width}px passed`);
      }
    }
    assert.equal(sent, 0);
  },
);
