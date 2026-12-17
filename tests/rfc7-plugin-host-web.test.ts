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
        const theme = new URLSearchParams(location.search).get('theme');
        const external = theme === 'dark' ? createPierWebPluginHost(client,options) : undefined;
        const provider = external ? {host:external} : {client,...options};
        const pane = (en, onClose) => {
          if (en) return h(PierSidePane, {
            onClose, theme, locale:'en',
            tabs:[{id:'custom', title:'Review', subtitle:'Review',
              actionButtons:[{id:'done', label:'Done', onClick:onClose}]}],
          });
          return h(PierSidePane, external ? {pluginTabs:external.sidePaneTabs} : {});
        };
        const settings = (en) => h(PierPluginSlot, {
          name:'settings.plugin', pluginId:'probe', context:{isEn:en},
        });
        const tools = (en) => h(PierToolsMenu, {
          session, sessionId:session.id, cwd:en ? 'hide' : session.cwd,
          showHeaderActions:true, theme, locale:en ? 'en' : 'zh',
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

async function checkWidth(page: Page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
}

async function checkHeaderActions(page: Page, theme: string) {
  const tools = page.getByTestId('plugin-sidepane-tools-trigger');
  await tools.waitFor();
  assert.equal(
    await tools.evaluate((el) => el.closest('[data-pier-theme]')?.getAttribute('data-pier-theme')),
    theme,
  );
  const trigger = page.getByTestId('thread-matter-menu');
  const initial = await trigger.evaluate((el) => {
    const css = getComputedStyle(el);
    return {
      border: css.borderTopWidth,
      style: css.borderTopStyle,
      radius: parseFloat(css.borderRadius),
      padding: [css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft],
      alignment: [css.alignItems, css.justifyContent],
      background: css.backgroundColor,
      color: css.borderTopColor,
    };
  });
  assert.equal(initial.border, '1px');
  assert.equal(initial.style, 'solid');
  assert.ok(initial.radius > 0);
  assert.deepEqual(initial.padding, Array(4).fill('4px'));
  assert.deepEqual(initial.alignment, ['center', 'center']);
  assert.equal(
    initial.background,
    await tools.evaluate((el) => getComputedStyle(el).backgroundColor),
  );
  await trigger.hover();
  const hover = await trigger.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
    const css = getComputedStyle(el);
    return { background: css.backgroundColor, color: css.borderTopColor };
  });
  assert.notEqual(initial.background, hover.background);
  await tools.hover();
  assert.equal(
    hover.background,
    await tools.evaluate(async (el) => {
      await Promise.all(el.getAnimations().map((animation) => animation.finished));
      return getComputedStyle(el).backgroundColor;
    }),
  );
  assert.notEqual(initial.color, hover.color);
  await trigger.click();
  const promote = page.getByTestId('thread-start-matter-coordinator');
  await promote.waitFor();
  const bounds = await promote.boundingBox();
  assert.ok(
    bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize()!.width,
    JSON.stringify(bounds),
  );
  assert.equal(await promote.evaluate((el) => getComputedStyle(el).borderTopWidth), '0px');
  await checkWidth(page);
  await trigger.click();
}

async function checkUsageTab(page: Page) {
  const pane = page.getByTestId('pier-side-pane');
  await pane.getByTestId('pier-usage-sidepane').waitFor();
  assert.ok(await pane.getByRole('tab', { name: '用量', exact: true }).isVisible());
  assert.equal(await pane.getByText('用量', { exact: true }).count(), 1);
  assert.equal(await pane.getByTestId('side-pane-action-bar').count(), 0);
  assert.equal(await pane.locator('.pier-usage-sp-title').count(), 0);
  assert.ok(await pane.getByTestId('usage-open-dashboard-btn').isVisible());
  await pane.getByRole('button', { name: '刷新', exact: true }).click();
  await checkWidth(page);
  await pane.getByTestId('side-pane-tab-close').click();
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
        } else if (url.startsWith('/?')) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width">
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
      for (const theme of ['light', 'dark']) {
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
          await checkHeaderActions(page, theme);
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
          const customBar = page.getByTestId('side-pane-action-bar');
          await customBar.waitFor();
          assert.equal(await customBar.getByTestId('side-pane-subtitle').count(), 0);
          await customBar.getByRole('button', { name: 'Done' }).click();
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
          const close = page.getByTestId('side-pane-close');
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
          }
          await close.click();
          await badge.click();
          await checkUsageTab(page);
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
        await checkHeaderActions(page, theme);
        await page.getByTestId('pier-usage-badge').click();
        await checkUsageTab(page);
        await page.getByTestId('pier-usage-badge').click();
        await page.getByTestId('usage-open-dashboard-btn').click();
        await page.getByRole('heading', { name: '多通道 Token 用量看板' }).waitFor();
        await page.close();
        t.diagnostic(`web ${theme} ${width}px passed`);
      }
    }
    assert.equal(sent, 0);
  },
);
