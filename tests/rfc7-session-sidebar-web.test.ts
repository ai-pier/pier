import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';
import type { NativeSession, Session } from '../packages/core/src/index.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

async function bundle(dir: string, framework: 'react' | 'vue') {
  const react = framework === 'react';
  await build({
    stdin: {
      resolveDir: resolve('packages/vue'),
      contents: `
      import {PierClient,createSharedEventStream,createPierWebPluginHost} from '@ai-pier/sdk';
      import {PierPluginHost,PierSessionSidebar} from '@ai-pier/${framework}';
      import '@ai-pier/${framework}/${react ? 'styles' : 'primitives'}.css';
      ${
        react
          ? "import {createElement as h,useState,StrictMode} from 'react'; import {createRoot} from 'react-dom/client';"
          : "import {createApp,h,ref} from 'vue';"
      }
      const client=new PierClient({baseUrl:'',token:location.hash.slice(1)});
      const params=new URLSearchParams(location.search);
      const theme=params.get('theme');
      const controlled=params.has('controlled');
      const eventStream=createSharedEventStream(client);
      const slow=params.has('slow');
      if (slow) {
        const list=client.list.bind(client);
        const body=document.body;
        let first=true;
        client.list=async(options)=>{
          if(!first){
            if(body.hasAttribute('data-holding')) body.dataset.overlap='yes';
            return list(options);
          }
          first=false;
          const initial=await list(options);
          body.dataset.holding='yes';
          await new Promise(resolve=>{
            const unsubscribe=eventStream.subscribe(()=>{}, { onCatalog(){
              unsubscribe();
              setTimeout(resolve,200);
            }});
          });
          delete body.dataset.holding;
          body.dataset.aborted=String(options.signal.aborted);
          return initial;
        };
      }
      const options={eventStream,denyPlugins:controlled||slow?['matters']:[]};
      const host=theme==='dark'?createPierWebPluginHost(client,options):undefined;
      const provider=host?{host}:{client,...options};
      const app=document.querySelector('#app');
      const tag = s=>h('small',{'data-testid':'tag'},'Project '+s.nativeId);
      const header=()=>h('b',null,'Header');
      const footer=()=>h('span',null,'Footer');
      const input=(id,pick)=>({
        client,host,theme,selectedSessionId:id,locale:controlled?'en':'zh',
        onSelectSession(value){document.body.dataset.selected=value;pick(value);},
        onNewSession(seed){document.body.dataset.seed=JSON.stringify(seed??{});},
        onOpenCommandBar(){document.body.dataset.shortcut='yes';},
        ...(controlled?{sessions:window.controlled,dismissals:{},
         devices:[{id:'lab',name:'Empty Lab',online:true}],
         onRenameSession(sessionId,title){document.body.dataset.renamed=JSON.stringify({sessionId,title});},
        }:{}),
      });
      ${
        react
          ? `
        function Workbench(){
          const [id,pick]=useState('');
          return h(PierSessionSidebar,{...input(id,pick),headerExtra:header(),footerExtra:footer(),renderSessionExtra:tag});
        }
        createRoot(app).render(h(StrictMode,null,h(PierPluginHost,provider,h(Workbench))));
      `
          : `
        const Workbench={setup(){
          const selected=ref('');
          return ()=>h(PierSessionSidebar,input(selected.value,id=>selected.value=id),{
            'header-extra':header,'footer-extra':footer,'session-extra':({session})=>tag(session),
          });
        }};
        createApp({render:()=>h(PierPluginHost,provider,{default:()=>h(Workbench)})}).mount(app);
      `
      }
    `,
    },
    outfile: join(dir, framework + '.js'),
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
  await writeFile(
    join(dir, framework + '.html'),
    `<!doctype html><html lang="zh">
   <meta charset="utf-8"><meta name="viewport" content="width=device-width">
   <link rel="icon" href="data:,">
   <link rel="stylesheet" href="/${framework}.css">
   <style>body{margin:0}#app{display:flex;height:100dvh}</style>
   <main id="app"></main><script type="module" src="/${framework}.js"></script></html>`,
  );
}

async function checkLayout(page: Page, theme: string) {
  const result = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('.pier-session-sidebar')!;
    const tabs = [...sidebar.querySelectorAll('.triage-tab')];
    return {
      color: getComputedStyle(sidebar).getPropertyValue('--pier-surface').trim(),
      rows: new Set(tabs.map((el) => el.getBoundingClientRect().top)).size,
      overflow: [
        document.documentElement,
        sidebar,
        sidebar.querySelector('.side-scroll')!,
        sidebar.querySelector('.side-tools')!,
      ]
        .filter((el) => el.scrollWidth > el.clientWidth)
        .map((el) => el.className),
      outOfBounds: [
        ...document.querySelectorAll('[role=menu],dialog,[role=listbox],[role=dialog]'),
      ].some((el) => {
        const box = el.getBoundingClientRect();
        return box.left < 0 || box.right > innerWidth || box.bottom > innerHeight;
      }),
    };
  });
  assert.deepEqual(result, {
    color: theme === 'dark' ? '#14171e' : '#ffffff',
    rows: 1,
    overflow: [],
    outOfBounds: false,
  });
}

async function exercise(
  page: Page,
  client: PierClient,
  lead: Session,
  failed: Session,
  matterId: string,
  theme: string,
) {
  const tree = page.getByTestId('matter-tree');
  const row = page.locator(`[data-session-id="${lead.id}"]`);
  const item = tree.locator('.session-item').filter({ has: row });
  const all = page.locator('.triage-tab', { hasText: '全部' });
  const running = page.locator('.triage-tab', { hasText: '运行中' });
  const attention = page.locator('.triage-tab', { hasText: '待介入' });
  await tree.getByText('Project lead').waitFor();
  await tree
    .getByTestId('matter-focus-head')
    .getByText(/记忆 1/)
    .waitFor();
  await row.getByText('主控').waitFor();
  await all.getByText('3').waitFor();
  assert.equal(await row.locator('.runtime-badge svg').count(), 1);
  assert.equal(await page.getByTestId('session-row').count(), 1);
  await checkLayout(page, theme);
  await tree.getByTestId('matter-picker-btn').click();
  const picker = page.getByTestId('matter-picker-popover');
  await picker.waitFor();
  assert.equal(
    await picker.evaluate((el) => getComputedStyle(el).backgroundColor),
    theme === 'dark' ? 'rgb(25, 29, 38)' : 'rgb(255, 255, 255)',
  );
  await checkLayout(page, theme);
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await page.getByText('Header').waitFor();
  await page.getByText('Footer').waitFor();
  await page.keyboard.press('Control+k');
  assert.equal(await page.locator('body').getAttribute('data-shortcut'), 'yes');
  await page.getByTestId('sidebar-new-chat').click();
  assert.equal(await page.locator('body').getAttribute('data-seed'), '{}');
  await page.getByTestId('matter-focus-add').click();
  assert.equal(
    JSON.parse((await page.locator('body').getAttribute('data-seed'))!).pluginData.matters.matterId,
    matterId,
  );
  await page.getByRole('button', { name: '打开事项工作台' }).click();
  await page.getByTestId('matter-drawer').waitFor();
  await checkLayout(page, theme);
  await page.getByRole('button', { name: '关闭事项面板' }).click();
  await row.click();
  assert.equal(await page.locator('body').getAttribute('data-selected'), lead.id);
  await page.locator(`[data-session-id="${lead.id}"][aria-current=true]`).waitFor();
  await item.hover();
  await item.getByTestId('session-menu-btn').click();
  await page.getByTestId('session-menu-item-rename').click();
  await page.getByTestId('session-rename-input').fill('  Updated   Lead  ');
  await checkLayout(page, theme);
  await page.keyboard.press('Enter');
  await row.getByText('Updated Lead').waitFor();
  assert.equal(
    (await client.list()).sessions.find((s) => s.id === lead.id)?.customTitle,
    'Updated Lead',
  );
  await row.click({ button: 'right' });
  await checkLayout(page, theme);
  await page.getByTestId('session-menu-item-rename').click();
  await page.getByTestId('session-rename-reset').click();
  await row.getByText(lead.title).waitFor();
  assert.equal(
    (await client.list()).sessions.find((s) => s.id === lead.id)?.customTitle,
    undefined,
  );

  await attention.getByText('1').waitFor();
  await attention.click();
  await page.getByText('Project failed').waitFor();
  await row.waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('session-row').count(), 1);
  await page.getByTestId('attention-clear-all').click();
  await page.getByTestId('attention-dismissed-foot').waitFor();
  assert.ok((await client.attentionDismissals())[failed.id]);
  await page.getByTestId('attention-restore-all').click();
  await page.getByText('Project failed').waitFor();
  await running.getByText('1').waitFor();
  await running.click();
  await tree.getByText('Project lead').waitFor();
  assert.equal(await page.getByTestId('session-row').count(), 1);
  await all.click();
  await tree.getByTestId('matter-scope-standalone').click();
  await page.getByText('Project failed').waitFor();
  const search = page.getByRole('searchbox', { name: '搜索会话' });
  for (const term of ['Fault investigation', 'backend-project', failed.id]) {
    await search.fill(term);
    await page.getByText('Project failed').waitFor();
    await row.waitFor({ state: 'detached' });
    assert.equal(await page.getByTestId('session-row').count(), 1);
  }
  await search.fill('Roadmap');
  await tree.getByText('Project lead').waitFor();
  await search.fill('');
  await page.getByTestId('sidebar-filter-toggle').click();
  await page.getByTestId('sidebar-device-select').click();
  await page.getByRole('option', { name: /Build Laptop/ }).click();
  await page.getByTestId('session-device').getByText('Build Laptop').waitFor();
  await row.waitFor({ state: 'detached' });
  assert.equal(await page.getByTestId('session-row').count(), 1);
  await checkLayout(page, theme);
  // A separate authenticated client publishes a catalog change over the real SSE stream.
  await client.renameSession(failed.id, 'Remote update');
  await page.getByText('Remote update').waitFor();
  await client.renameSession(failed.id, null);
  await page.getByText(failed.title).waitFor();
}

test(
  'React 19 and Vue 3 session sidebars share live catalog, real Matters rows, menus and host slots',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-sidebar-'));
    const webRoot = join(dir, 'web');
    await mkdir(webRoot);
    await writeFile(join(webRoot, 'index.html'), '<!doctype html>');
    const now = new Date().toISOString();
    const records: (NativeSession & Pick<Session, 'device'>)[] = [
      {
        nativeId: 'lead',
        title: 'Plan delivery',
        cwd: join(dir, 'planning'),
        updatedAt: now,
        activity: { state: 'running' },
      },
      {
        nativeId: 'failed',
        title: 'Fault investigation',
        cwd: join(dir, 'backend-project'),
        updatedAt: now,
        activity: { state: 'failed' },
        device: { id: 'remote', name: 'Build Laptop', online: true },
      },
      { nativeId: 'notes', title: 'Notes', cwd: dir, updatedAt: now, activity: { state: 'idle' } },
    ];
    const hub = await createPierHub({
      webRoot,
      stateDir: join(dir, 'state'),
      env: {},
      plugins: [createMattersPlugin()],
      bindings: [
        {
          source: 'sidebar',
          adapter: {
            agent: 'codex',
            async list() {
              return records;
            },
            async lookup(id) {
              return records.find((s) => s.nativeId === id)!;
            },
            async read(id) {
              return {
                session: records.find((s) => s.nativeId === id)!,
                access: { mode: 'reply' },
                messages: [],
              };
            },
            async send() {
              throw new Error('Unexpected write');
            },
          },
        },
      ],
    });
    const base = await hub.listen();
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await hub.close();
      await rm(dir, { recursive: true, force: true });
    });
    const client = new PierClient({ baseUrl: base, token: hub.masterToken });
    const matters = new MattersClient(client);
    const matter = await matters.createMatter({ title: 'Roadmap' });
    await matters.upsertMatterMemory(matter.id, {
      key: 'progress',
      title: 'Progress',
      content: 'Check the sidebar',
    });
    const sessions = (await client.list()).sessions;
    const lead = sessions.find((s) => s.nativeId === 'lead')!;
    const failed = sessions.find((s) => s.nativeId === 'failed')!;
    await matters.assignSessionMatter(matter.id, {
      sessionId: lead.id,
      role: 'coordinator',
      contextMode: 'organize',
    });
    for (const framework of ['react', 'vue'] as const) {
      await bundle(webRoot, framework);
      for (const theme of ['light', 'dark'])
        for (const width of [1440, 390]) {
          const page = await browser.newPage({
            viewport: { width, height: width === 390 ? 844 : 900 },
          });
          page.setDefaultTimeout(6000);
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(e.message));
          page.on('console', (msg) => {
            if (msg.type() === 'error') errors.push(msg.text());
          });
          const url = base + '/' + framework + '.html?theme=' + theme;
          try {
            await page.goto(url + '#' + hub.masterToken);
            await exercise(page, client, lead, failed, matter.id, theme);
            if (width === 1440 && theme === 'light') {
              // Hold a live catalog read across a newer revision. The sidebar
              // should finish the read and coalesce events into the next one.
              await page.goto(url + '&slow#' + hub.masterToken);
              const body = page.locator('body');
              await page.locator('body[data-holding]').waitFor({ state: 'attached' });
              await client.renameSession(failed.id, 'Fresh catalog');
              await page.getByText('Fresh catalog').waitFor();
              assert.equal(await body.getAttribute('data-overlap'), null);
              assert.equal(await body.getAttribute('data-aborted'), 'false');
              await client.renameSession(failed.id, null);
              await page.getByText(failed.title).waitFor();
            }
            if (width === 390) {
              const reads: string[] = [];
              page.on('request', (req) => {
                const path = new URL(req.url()).pathname;
                if (path === '/api/sessions' || path.startsWith('/api/plugins/matters/web/'))
                  reads.push(path);
              });
              await page.addInitScript((data) => {
                Object.assign(window, { controlled: data });
              }, sessions);
              await page.goto(url + '&controlled#' + hub.masterToken);
              await page.getByText('Project lead').waitFor();
              assert.equal(await page.getByTestId('matter-tree').count(), 0);
              assert.equal(await page.getByTestId('session-row').count(), 3);
              await page.getByTestId('sidebar-filter-toggle').click();
              await page.getByTestId('sidebar-device-select').click();
              await page.getByRole('option', { name: 'Empty Lab' }).waitFor();
              await page.keyboard.press('Escape');
              await page.getByText('Project lead').click({ button: 'right' });
              await page.getByRole('menuitem', { name: 'Rename' }).click();
              await page.getByTestId('session-rename-input').fill('Controlled');
              await page.getByTestId('session-rename-save').click();
              assert.deepEqual(
                JSON.parse((await page.locator('body').getAttribute('data-renamed'))!),
                { sessionId: lead.id, title: 'Controlled' },
              );
              await page.getByText(lead.title).waitFor();
              await checkLayout(page, theme);
              assert.deepEqual(reads, []);
            }
            assert.deepEqual(errors, []);
            t.diagnostic(framework + ' ' + theme + ' ' + width + 'px passed');
          } catch (error) {
            t.diagnostic(
              JSON.stringify({
                framework,
                theme,
                width,
                errors,
                rows: await page.getByTestId('session-row').count(),
              }),
            );
            throw error;
          } finally {
            await page.close();
          }
        }
    }
  },
);
