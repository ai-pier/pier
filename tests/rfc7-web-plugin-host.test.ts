import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import {
  PierClient,
  createPierWebPluginHost,
  createSharedEventStream,
  type PierWebPluginHost,
  type PierWebState,
} from '../packages/sdk/src/index.ts';

test('web plugin state, shared events, commands and async visibility have one disposable owner', async () => {
  const subscriptions = new Set<() => void>();
  let stopped = 0;
  let notify: (() => void) | undefined;
  let visible = false;
  let watcherClosed = 0;
  let stateEvents = 0;
  let publish: (() => void) | undefined;
  let bridge!: PierWebPluginHost;
  const opened: string[] = [];
  const state: PierWebState = {
    sessions: [],
    devices: [],
    runtimes: [],
    selectedSessionId: 'demo',
  };
  const stream = createSharedEventStream({
    subscribe(_event, options) {
      publish = () => options?.onCatalog?.(4);
      return () => stopped++;
    },
  });
  const calls: string[] = [];
  const client = new PierClient({
    token: 'test-only',
    fetch: async (url, options) => {
      calls.push(String(url));
      assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer test-only');
      return Response.json([]);
    },
  });
  const host = createPierWebPluginHost(client, {
    baseUrl: '/pier-hub/',
    eventStream: stream,
    actions: {
      getState: () => state,
      subscribe(fn) {
        subscriptions.add(fn);
        return () => subscriptions.delete(fn);
      },
      selectSession: (id) => opened.push(id),
      openSidePaneTab: (id) => opened.push(id),
      openWorkspaceView: (id) => opened.push(id),
      appendComposerContext: ({ sessionId }) => {
        opened.push('draft:' + sessionId);
      },
    },
    builtinPlugins: [
      {
        id: 'demo',
        register(plugin) {
          bridge = plugin;
          plugin.subscribe(() => stateEvents++);
          plugin.registerSidePaneTab({
            id: 'panel',
            title: 'Panel',
            mount() {},
            isVisible: (ctx) => visible && ctx.cwd === '/project',
            watchVisibility(_ctx, fn) {
              notify = fn;
              return () => watcherClosed++;
            },
          });
          plugin.registerWorkspaceView({ id: 'view', title: 'View', mount() {} });
          plugin.registerCommand({
            id: 'select',
            title: 'Select',
            run: () => plugin.selectSession('demo'),
          });
          plugin.registerBubbleTransformer((text) => ({ text: text.toUpperCase() }));
          plugin.registerMentionRanker(() => new Map([['demo', { score: 2 }]]));
          plugin.registerSidebarPartitioner((_, ctx) => ({
            hiddenSessionIds: ['demo'],
            sessionPills: new Map([['row', [{ label: ctx?.isEn ? 'First' : '一' }]]]),
          }));
          plugin.registerSidebarPartitioner(() => ({
            hiddenSessionIds: [],
            sessionPills: new Map([['row', [{ label: '2' }]]]),
          }));
        },
      },
    ],
  });
  await host.ready;
  await bridge.request('/api/example');
  assert.deepEqual(calls, ['/pier-hub/api/plugins', '/pier-hub/api/example']);
  assert.equal(stream.subscriberCount, 1);
  assert.equal(subscriptions.size, 1);
  subscriptions.forEach((fn) => fn());
  publish!();
  assert.equal(stateEvents, 2);
  assert.equal(host.transform('hi').text, 'HI');
  assert.equal(host.ranks({ isEn: false }).get('demo')?.score, 2);
  const partition = host.partition([], { hasActiveFilter: false, isEn: true });
  assert.ok(partition.hidden.has('demo'));
  assert.deepEqual(partition.pills?.get('row'), [{ label: 'First' }, { label: '2' }]);
  const ctx = { cwd: '/project', locale: 'zh', theme: 'dark' } as const;
  const off = host.watchVisibility(ctx);
  assert.deepEqual(host.visibleSidePaneTabs(ctx), []);
  const before = host.getSnapshot();
  assert.equal(host.getSnapshot(), before);
  let changes = 0;
  host.subscribe(() => changes++);
  await Promise.resolve();
  visible = true;
  notify!();
  assert.equal(changes, 1);
  assert.notEqual(host.getSnapshot(), before);
  assert.equal(host.visibleSidePaneTabs(ctx)[0].key, 'demo:panel');
  assert.equal(host.visibleSidePaneTabs({ ...ctx, cwd: '/other' }).length, 0);
  await host.getRegisteredCommands()[0].run();
  bridge.openSidePaneTab('panel');
  bridge.openWorkspaceView('view');
  await bridge.appendComposerContext({ text: 'quote' });
  assert.deepEqual(opened, ['demo', 'demo:panel', 'demo:view', 'draft:demo']);
  assert.deepEqual(host.getSnapshot().openTabIds, ['demo:panel']);
  host.dispose();
  const closed = host.getSnapshot();
  assert.equal(stopped, 1);
  assert.equal(stream.subscriberCount, 0);
  assert.equal(subscriptions.size, 0);
  assert.equal(watcherClosed, 1);
  assert.equal(
    closed.commands.length + closed.sidePaneTabs.length + closed.workspaceViews.length,
    0,
  );
  assert.deepEqual(closed.openTabIds, []);
  assert.equal(host.transform('hi').text, 'hi');
  assert.equal(host.ranks({ isEn: false }).size, 0);
  off();
  notify!();
  assert.equal(host.getSnapshot(), closed);
  assert.throws(() => bridge.registerSlot('overlay', () => {}), /closed/);
  await assert.rejects(bridge.appendComposerContext({ text: 'late' }), /closed/);
  host.dispose();
  assert.equal(watcherClosed, 1);
});

test('mention groups survive independent score contributions and invalid groups stay isolated', async () => {
  const group = { id: 'team', label: 'Product', order: -1, badge: 'Current' };
  const client = new PierClient({ fetch: async () => Response.json([]) });
  const host = createPierWebPluginHost(client, {
    builtinPlugins: [
      {
        id: 'teams',
        register(plugin) {
          plugin.registerMentionRanker(() => new Map([['a', { score: 10, label: 'Lead', group }]]));
        },
      },
      {
        id: 'scores',
        register(plugin) {
          plugin.registerMentionRanker(() => new Map([['a', { score: 2 }]]));
        },
      },
      {
        id: 'invalid',
        register(plugin) {
          plugin.registerMentionRanker(
            () => new Map([['a', { score: 90, group: { ...group, id: '' } }]]),
          );
        },
      },
    ],
  });
  try {
    await host.ready;
    assert.deepEqual(host.ranks({ isEn: true }).get('a'), { score: 12, label: 'Lead', group });
    assert.deepEqual(host.failures, [{ pluginId: 'invalid', phase: 'rank' }]);
    assert.deepEqual(host.ranks({ isEn: true }).get('a'), { score: 12, label: 'Lead', group });
  } finally {
    host.dispose();
  }
});

test('a closed event stream rolls back the host state subscription before discovery', () => {
  const stream = createSharedEventStream({ subscribe: () => () => {} });
  stream.close();
  let released = 0;
  assert.throws(
    () =>
      createPierWebPluginHost(new PierClient(), {
        eventStream: stream,
        actions: { subscribe: () => () => released++ },
      }),
    /closed/,
  );
  assert.equal(released, 1);
});

test('late register cleanup runs once and disposal aborts pending discovery', async () => {
  let finish!: (cleanup: () => void) => void;
  const pending = new Promise<() => void>((resolve) => {
    finish = resolve;
  });
  let released = 0;
  let requests = 0;
  const client = new PierClient({
    fetch: (_, init) => {
      requests++;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    },
  });
  const host = createPierWebPluginHost(client, {
    builtinPlugins: [{ id: 'late', register: () => pending }],
  });
  host.dispose();
  finish(() => released++);
  await host.ready;
  assert.equal(requests, 0);
  assert.equal(released, 1);
  const next = createPierWebPluginHost(client);
  assert.equal(requests, 1);
  next.dispose();
  await next.ready;
  assert.deepEqual(next.failures, []);
});

test('browser SDK inherits the prefix, excludes JS and CSS before loading, isolates failed imports, registrations and mounts', async (t) => {
  const bundle = await build({
    stdin: {
      resolveDir: resolve('packages/react'),
      contents: `
        import {PierClient} from '@ai-pier/sdk';
        import {createPierWebPluginHost} from '@ai-pier/sdk/plugins';
        const client = new PierClient({baseUrl:'/pier-hub/', token:'test-only'});
        const options = {
          allowPlugins:['invalid','throw','render','update','good','denied','foreign','query'],
          denyPlugins:['denied'],
        };
        window.run = async () => {
          const host = createPierWebPluginHost(client, options);
          await host.ready;
          const sibling = createPierWebPluginHost(client, {allowPlugins:['good']});
          await sibling.ready;
          const links = () => document.querySelectorAll('link[data-pier-plugin]').length;
          const nodes = [];
          for (const slot of host.slots) {
            const node = document.createElement('div');
            nodes.push(node);
            slot.mount(node, {})?.update?.({});
          }
          const result = {
            failures:host.failures.map(f => [f.pluginId, f.phase]),
            ids:host.getSnapshot().pluginIds,
            slots:host.slots.map(slot => slot.id),
            commands:host.commands.map(command => command.key),
            nodes:nodes.map(node => node.textContent),
            links:[links()],
          };
          host.dispose();
          result.links.push(links());
          sibling.dispose();
          result.links.push(links());
          return {...result, released:window.released, remaining:nodes.map(node => node.textContent)};
        };
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
  });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const requested: string[] = [];
  const scripts: Record<string, string> = {
    invalid: 'throw new Error("import")',
    throw: 'export function register(h){h.registerSlot("overlay",()=>{});throw new Error("bad")}',
    render:
      'export function register(h){h.registerCommand({id:"bad",title:"bad",run(){}});h.registerSlot("overlay",node=>{node.textContent="partial";throw new Error("mount")})}',
    update:
      'export function register(h){h.registerSlot("overlay",()=>({update(){throw new Error("update")}}))}',
    good: `export function register(h) {
      h.registerSlot("overlay", node => {
        node.textContent = "mounted";
        return {update(){node.textContent="ok"}, dispose(){node.replaceChildren(); window.released=true}};
      });
      h.registerCommand({id:"healthy", title:"healthy", run(){}});
    }`,
    denied: 'throw new Error("denied")',
    omitted: 'throw new Error("omitted")',
    foreign: 'export function register(){}',
    query: 'export function register(){}',
  };
  const root = '/pier-hub/api/plugins';
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<script type="module" src="/sdk.js"></script>',
      });
    if (path === '/sdk.js')
      return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
    requested.push(path + url.search);
    if (path === root) {
      assert.equal(route.request().headers().authorization, 'Bearer test-only');
      return route.fulfill({
        json: Object.keys(scripts).map((id) => ({
          id,
          version: '0.2.0 +/?#',
          web: {
            entryUrl:
              id === 'foreign'
                ? '/api/plugins/good/web/entry.js'
                : '/api/plugins/' + id + '/web/entry.js' + (id === 'query' ? '?v=forged' : ''),
            cssUrl: '/api/plugins/' + id + '/web/style.css',
          },
        })),
      });
    }
    const id = path.split('/')[4];
    if (path.endsWith('.css'))
      return route.fulfill({ contentType: 'text/css', body: '.sample{display:block}' });
    await route.fulfill({ contentType: 'text/javascript', body: scripts[id] });
  });
  await page.goto('http://rfc7.test/');
  const result = await page.evaluate(() =>
    (window as unknown as { run(): Promise<unknown> }).run(),
  );
  assert.deepEqual(result, {
    failures: [
      ['invalid', 'import'],
      ['throw', 'register'],
      ['foreign', 'import'],
      ['query', 'import'],
      ['render', 'mount'],
      ['update', 'update'],
    ],
    ids: ['good'],
    slots: ['good'],
    commands: ['good:healthy'],
    nodes: ['', '', 'ok'],
    links: [2, 1, 0],
    released: true,
    remaining: ['', '', ''],
  });
  assert.ok(
    requested.every((path) => path.startsWith(root) && !/denied|omitted|foreign|forged/.test(path)),
  );
  assert.ok(requested.includes(root + '/good/web/style.css?v=0.2.0%20%2B%2F%3F%23'));
  assert.ok(requested.includes(root + '/good/web/entry.js?v=0.2.0%20%2B%2F%3F%23'));
});

test('sidebar state and commands follow the attached sidebar across host restarts', async () => {
  const client = new PierClient({ fetch: async () => Response.json([]) });
  let bridge!: PierWebPluginHost;
  const host = createPierWebPluginHost(client, {
    builtinPlugins: [
      {
        id: 'demo',
        register(plugin) {
          bridge = plugin;
        },
      },
    ],
  });
  const state: PierWebState = { sessions: [], devices: [], runtimes: [], selectedSessionId: 'a' };
  const calls: string[] = [];
  const first = host.bindSidebar({ state });
  await host.ready;
  assert.equal(bridge.getState().selectedSessionId, 'a');
  assert.throws(() => host.bindSidebar({ state }), /only one session sidebar/);
  host.dispose();
  await host.start();
  assert.equal(bridge.getState().selectedSessionId, undefined);
  const second = host.bindSidebar({
    state: { ...state, selectedSessionId: 'b' },
    selectSession(id) {
      calls.push(id);
    },
  });
  first.update({ state });
  first.dispose();
  assert.equal(bridge.getState().selectedSessionId, 'b');
  bridge.selectSession('c');
  host.setActions({
    getState: () => state,
    selectSession(id) {
      calls.push('workspace-' + id);
    },
  });
  assert.equal(bridge.getState().selectedSessionId, 'a');
  bridge.selectSession('d');
  second.dispose();
  assert.deepEqual(calls, ['c', 'workspace-d']);
  host.dispose();
});

test('mobile browser upgrades load a new module identity and stylesheet URL after host disposal', async (t) => {
  const bundle = await build({
    stdin: {
      resolveDir: resolve('packages/react'),
      contents: `
        import {PierClient, createPierWebPluginHost} from '@ai-pier/sdk';
        window.run = async () => {
          const client = new PierClient({token:'test-only'});
          const result = [];
          for (let i = 0; i < 3; i++) {
            const host = createPierWebPluginHost(client);
            await host.ready;
            result.push({title:host.commands[0].title, href:document.querySelector('link[data-pier-plugin]').getAttribute('href')});
            host.dispose();
          }
          return {result, links:document.querySelectorAll('link[data-pier-plugin]').length};
        };
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
  });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const versions = ['0.1.1', '0.2.0', undefined];
  let discovery = 0;
  const entries: string[] = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<script type="module" src="/sdk.js"></script>',
      });
    if (url.pathname === '/sdk.js')
      return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text });
    if (url.pathname === '/api/plugins')
      return route.fulfill({
        json: [
          {
            id: 'telemetry',
            version: versions[discovery++],
            web: {
              entryUrl: '/api/plugins/telemetry/web/entry.js',
              cssUrl: '/api/plugins/telemetry/web/style.css',
            },
          },
        ],
      });
    if (url.pathname.endsWith('/entry.js')) {
      entries.push(url.pathname + url.search);
      return route.fulfill({
        contentType: 'text/javascript',
        body: `export function register(host){host.registerCommand({id:'version', title:${JSON.stringify(url.searchParams.get('v') ?? 'unversioned')},run(){}})}`,
      });
    }
    if (url.pathname.endsWith('/style.css'))
      return route.fulfill({ contentType: 'text/css', body: '.telemetry {color: red}' });
    assert.fail('Unexpected plugin request: ' + url.pathname);
  });
  await page.goto('http://plugin-version.test/');
  const result = await page.evaluate(() =>
    (window as unknown as { run(): Promise<unknown> }).run(),
  );
  assert.deepEqual(result, {
    result: [
      {
        title: '0.1.1',
        href: '/api/plugins/telemetry/web/style.css?v=0.1.1',
      },
      {
        title: '0.2.0',
        href: '/api/plugins/telemetry/web/style.css?v=0.2.0',
      },
      {
        title: 'unversioned',
        href: '/api/plugins/telemetry/web/style.css',
      },
    ],
    links: 0,
  });
  assert.deepEqual(entries, [
    '/api/plugins/telemetry/web/entry.js?v=0.1.1',
    '/api/plugins/telemetry/web/entry.js?v=0.2.0',
    '/api/plugins/telemetry/web/entry.js',
  ]);
});

test('web-plugin-host streams registration without blocking fast plugins on slow ones, promotes initialView and dynamic prioritizeView', async () => {
  // 1. Streaming index-ordered registration + dynamic promotion during Wave 1
  {
    const registered: string[] = [];
    const importStarted: string[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let fastRegistered!: () => void;
    const fastDone = new Promise<void>((r) => {
      fastRegistered = r;
    });
    let heavyPromotedRegistered!: () => void;
    const heavyPromotedDone = new Promise<void>((r) => {
      heavyPromotedRegistered = r;
    });

    const client = new PierClient({
      fetch: async () =>
        Response.json([
          {
            id: 'fast',
            name: 'Fast',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/fast/web/entry.js',
              entryHash: 'aaaa1111bbbb2222',
              entryBytes: 50_000,
            },
          },
          {
            id: 'slow',
            name: 'Slow',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/slow/web/entry.js',
              entryHash: 'cccc3333dddd4444',
              entryBytes: 60_000,
            },
          },
          {
            id: 'heavy',
            name: 'Heavy',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/heavy/web/entry.js',
              entryHash: 'eeee5555ffff6666',
              entryBytes: 2_500_000,
            },
          },
        ]),
    });

    const host = createPierWebPluginHost(client, {
      loadRemoteModule: async (url) => {
        const id = url.match(/\/api\/plugins\/([^/]+)\/web\/entry\.js/)?.[1] ?? 'unknown';
        importStarted.push(id);
        if (id === 'slow') await slowGate;
        return {
          register() {
            registered.push(id);
            if (id === 'fast') fastRegistered();
            if (id === 'heavy') heavyPromotedRegistered();
          },
        };
      },
    });

    // Fast plugin MUST register immediately while slow plugin is still unresolved
    await fastDone;
    assert.deepEqual(registered, ['fast']);
    assert.equal(host.isViewLoading('heavy:main'), true);
    assert.ok(
      !importStarted.includes('heavy'),
      'heavy must stay deferred until promoted or Wave 2',
    );

    // Dynamically promote heavy while slow Wave 1 plugin is STILL pending
    host.prioritizeView('heavy:main');
    await heavyPromotedDone;
    await Promise.resolve();
    assert.deepEqual(registered, ['fast', 'heavy']);
    assert.equal(host.isViewLoading('heavy:main'), false);

    // Now release slow; ready resolves cleanly with all 3 registered
    releaseSlow();
    await host.ready;
    assert.deepEqual(registered, ['fast', 'heavy', 'slow']);
    host.dispose();
  }

  // 2. Direct ?view=<plugin>:<view> via initialView loads oversized target in Wave 1 immediately
  {
    const importOrder: string[] = [];
    const client = new PierClient({
      fetch: async () =>
        Response.json([
          {
            id: 'normal',
            name: 'Normal',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/normal/web/entry.js',
              entryHash: '1111222233334444',
              entryBytes: 40_000,
            },
          },
          {
            id: 'target-heavy',
            name: 'Target Heavy',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/target-heavy/web/entry.js',
              entryHash: '5555666677778888',
              entryBytes: 3_000_000,
            },
          },
          {
            id: 'other-heavy',
            name: 'Other Heavy',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/other-heavy/web/entry.js',
              entryHash: '9999aaaabbbbcccc',
              entryBytes: 3_000_000,
            },
          },
        ]),
    });

    const host = createPierWebPluginHost(client, {
      initialView: 'target-heavy:dashboard',
      loadRemoteModule: async (url) => {
        const id = url.match(/\/api\/plugins\/([^/]+)\/web\/entry\.js/)?.[1] ?? 'unknown';
        importOrder.push(id);
        return { register() {} };
      },
    });
    await host.ready;
    // target-heavy starts in Wave 1 alongside normal; other-heavy runs in Wave 2
    assert.deepEqual(importOrder.slice(0, 2).sort(), ['normal', 'target-heavy']);
    assert.equal(importOrder[2], 'other-heavy');
    host.dispose();
  }

  // 3. Overlapping dispose() -> start() isolates discovery run state so old finally never clears new deferred wave
  {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let slowAttempts = 0;
    let bothSlowStarted!: () => void;
    const bothSlowReady = new Promise<void>((r) => {
      bothSlowStarted = r;
    });
    const client = new PierClient({
      fetch: async () =>
        Response.json([
          {
            id: 'slow',
            name: 'Slow',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/slow/web/entry.js',
              entryHash: 'aaaa1111bbbb2222',
              entryBytes: 40_000,
            },
          },
          {
            id: 'deferred-heavy',
            name: 'Deferred Heavy',
            capabilities: { routes: false, mcpTools: 0, cli: false, web: true, skill: false },
            web: {
              entryUrl: '/api/plugins/deferred-heavy/web/entry.js',
              entryHash: 'cccc3333dddd4444',
              entryBytes: 7_500_000,
            },
          },
        ]),
    });

    const host = createPierWebPluginHost(client, {
      loadRemoteModule: async (url) => {
        const id = url.match(/\/api\/plugins\/([^/]+)\/web\/entry\.js/)?.[1] ?? 'unknown';
        if (id === 'slow') {
          slowAttempts += 1;
          if (slowAttempts === 2) bothSlowStarted();
          await slowGate;
        }
        return { register() {} };
      },
    });
    // Wait until run #1 starts importing `slow`, then immediately dispose + restart before run #1 settles
    while (slowAttempts < 1) await new Promise((r) => setTimeout(r, 5));
    host.dispose();
    void host.start();
    await bothSlowReady;
    assert.equal(host.isViewLoading('deferred-heavy:main'), true);
    releaseSlow();
    await host.ready;
    assert.deepEqual(host.getSnapshot().pluginIds, ['slow', 'deferred-heavy']);
    assert.deepEqual(host.failures, []);
    assert.equal(host.isViewLoading('deferred-heavy:main'), false);
    host.dispose();
  }
});

test('createPierWebPluginHost.retryFailedPlugins recovers transient remote import failures with ESM cache-busting', async () => {
  const seenUrls: string[] = [];
  let failCaptain = true;
  let pluginListCalls = 0;

  const client = Object.assign(new PierClient({ baseUrl: 'https://hub.example' }), {
    plugins: async () => {
      pluginListCalls += 1;
      return [
        {
          id: 'healthy',
          name: 'Healthy',
          version: '1.0.0',
          web: { entryUrl: '/api/plugins/healthy/web/entry.js', entryHash: 'h1' },
        },
        {
          id: 'captain',
          name: 'Captain',
          version: '0.16.58',
          web: { entryUrl: '/api/plugins/captain/web/entry.js', entryHash: 'c58' },
        },
      ];
    },
  });

  const host = createPierWebPluginHost(client, {
    loadRemoteModule: async (url) => {
      seenUrls.push(url);
      if (url.includes('/captain/') && failCaptain) {
        throw new Error('HTTP 500 during hot upgrade window');
      }
      return { register() {} };
    },
  });

  await host.ready;
  assert.deepEqual(host.getSnapshot().pluginIds, ['healthy']);
  assert.deepEqual(host.failures, [{ pluginId: 'captain', phase: 'import' }]);
  assert.ok(seenUrls.includes('https://hub.example/api/plugins/captain/web/entry.js?v=c58'));

  // Daemon restarts and captain entry.js is now healthy -> retryFailedPlugins recovers it cleanly.
  failCaptain = false;
  await host.retryFailedPlugins();
  assert.deepEqual(host.getSnapshot().pluginIds, ['healthy', 'captain']);
  assert.deepEqual(host.failures, []);
  assert.ok(
    seenUrls.includes('https://hub.example/api/plugins/captain/web/entry.js?v=c58&r=1'),
    `expected cache-busted retry URL, got ${JSON.stringify(seenUrls)}`,
  );

  // Subsequent retry when no failures exist is a zero-traffic no-op.
  const callsAfterRecovery = pluginListCalls;
  await host.retryFailedPlugins();
  assert.equal(pluginListCalls, callsAfterRecovery);
  host.dispose();
});
