import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';

// C1 regression: a Vue SFC/template consumer binds the detail callback in two
// different ways that compile to different runtime normalizations:
//   1. `:on-detail-change="fn"` (a plain v-bind prop) — historically the wrapper
//      only re-emitted `detailChange`, whose emit lookup cannot see a plain
//      `onDetailChange` prop, so the host callback was silently dropped.
//   2. `@detail-change="fn"` (an event listener) — must still fire exactly once
//      and must not be invoked twice via the prop branch plus emit.
// A React shim spy stands in for the real embed and invokes the bridge callback
// once on mount; the test then churns theme/unrelated state and asserts the host
// handler never re-fires and the wrapper keeps handing React a stable function.

const shellHtml = `<!doctype html><html><head><meta charset="utf-8"></head>
<body><div id="colon"></div><div id="at"></div>
<script type="module" src="/bindings.js"></script></body></html>`;

const harnessSource = `
import { createApp, defineComponent } from 'vue';
import { PierSessionEmbed } from './src/SessionEmbed.ts';

globalThis.__bindProbe = { colon: [], at: [], identity: [] };

const ColonHost = defineComponent({
  components: { PierSessionEmbed },
  data: () => ({ theme: 'light', tick: 0 }),
  template: \`
    <section>
      <button data-testid="colon-theme" @click="theme = theme === 'light' ? 'dark' : 'light'">theme</button>
      <button data-testid="colon-tick" @click="tick += 1">tick</button>
      <PierSessionEmbed session-id="s-colon" :theme="theme" :on-detail-change="onColon" />
    </section>\`,
  methods: {
    onColon(detail) {
      globalThis.__bindProbe.colon.push(detail && detail.session ? detail.session.id : null);
    },
  },
});

const AtHost = defineComponent({
  components: { PierSessionEmbed },
  data: () => ({ theme: 'light', tick: 0 }),
  template: \`
    <section>
      <button data-testid="at-theme" @click="theme = theme === 'light' ? 'dark' : 'light'">theme</button>
      <button data-testid="at-tick" @click="tick += 1">tick</button>
      <PierSessionEmbed session-id="s-at" :theme="theme" @detail-change="onAt" />
    </section>\`,
  methods: {
    onAt(detail) {
      globalThis.__bindProbe.at.push(detail && detail.session ? detail.session.id : null);
    },
  },
});

createApp(ColonHost).mount('#colon');
createApp(AtHost).mount('#at');
`;

async function serveHarness(t: { after: (fn: () => void) => void }): Promise<string> {
  const resolveDir = fileURLToPath(new URL('../packages/vue', import.meta.url));
  const reactEntry = fileURLToPath(new URL('../packages/react/src/index.ts', import.meta.url));
  const vueFull = fileURLToPath(
    new URL('../packages/vue/node_modules/vue/dist/vue.esm-bundler.js', import.meta.url),
  );
  const directory = await mkdtemp(join(tmpdir(), 'pier-vue-bindings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const shimPath = join(directory, 'react-shim.mjs');
  await writeFile(
    shimPath,
    [
      "import { useEffect, useRef } from 'react';",
      `export * from ${JSON.stringify(reactEntry)};`,
      'function EmbedSpy(props) {',
      '  const last = useRef(null);',
      '  if (last.current) {',
      '    globalThis.__bindProbe.identity.push({ id: props.sessionId, same: last.current === props.onDetailChange });',
      '  }',
      '  last.current = props.onDetailChange;',
      '  useEffect(() => {',
      '    if (typeof props.onDetailChange === "function") {',
      '      props.onDetailChange({ session: { id: props.sessionId } });',
      '    }',
      '    // Intentionally mount-only: React must not re-notify on re-render.',
      '    // eslint-disable-next-line react-hooks/exhaustive-deps',
      '  }, []);',
      '  return null;',
      '}',
      'export const PierSessionEmbed = EmbedSpy;',
      '',
    ].join('\n'),
  );
  const bundle = await build({
    stdin: { contents: harnessSource, sourcefile: 'bindings-host.ts', resolveDir, loader: 'ts' },
    outdir: join(directory, 'out'),
    entryNames: 'bindings',
    format: 'esm',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    },
    write: false,
    bundle: true,
    logLevel: 'silent',
    nodePaths: [resolveDir + '/node_modules'],
    alias: { '@ai-pier/react': shimPath, vue: vueFull },
  });
  const assets = new Map<string, Buffer>();
  for (const file of bundle.outputFiles ?? [])
    assets.set('/' + basename(file.path), Buffer.from(file.contents));
  const server: Server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]!;
    if (pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(shellHtml);
      return;
    }
    const asset = assets.get(pathname);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.end(asset);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${address.port}`;
}

async function launch(t: { after: (fn: () => void) => void }): Promise<Browser> {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  return browser;
}

test(
  'C1 Vue detail callback: :on-detail-change and @detail-change each fire exactly once and stay stable',
  { timeout: 120_000 },
  async (t) => {
    const origin = await serveHarness(t);
    const browser = await launch(t);
    const page: Page = await browser.newPage();
    t.after(() => page.close());
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(origin + '/');

    await page.waitForFunction(
      () => {
        const probe = (globalThis as unknown as { __bindProbe?: { colon: string[]; at: string[] } })
          .__bindProbe;
        return probe && probe.colon.length === 1 && probe.at.length === 1;
      },
      { timeout: 20_000 },
    );

    const readProbe = async () =>
      page.evaluate(
        () =>
          (
            globalThis as unknown as {
              __bindProbe: {
                colon: Array<string | null>;
                at: Array<string | null>;
                identity: Array<{ id: string; same: boolean }>;
              };
            }
          ).__bindProbe,
      );

    let probe = await readProbe();
    assert.deepEqual(
      probe.colon,
      ['s-colon'],
      ':on-detail-change prop binding must receive detail',
    );
    assert.deepEqual(probe.at, ['s-at'], '@detail-change event binding must receive detail once');

    // Churn both hosts: theme flips and unrelated reactive ticks.
    for (const testid of ['colon-theme', 'colon-tick', 'at-theme', 'at-tick']) {
      await page.locator(`[data-testid="${testid}"]`).click();
    }
    await page.locator('[data-testid="colon-theme"]').click();
    await page.locator('[data-testid="at-theme"]').click();
    await page.waitForTimeout(200);

    probe = await readProbe();
    assert.deepEqual(probe.colon, ['s-colon'], 'colon prop callback must not re-fire on re-render');
    assert.deepEqual(probe.at, ['s-at'], 'event callback must not re-fire on re-render');

    // The wrapper must hand React the same stable handler identity every render.
    assert.ok(probe.identity.length >= 2, 'spy should observe repeated renders');
    const changed = probe.identity.filter((entry) => !entry.same);
    assert.deepEqual(changed, [], `detail handler identity changed: ${JSON.stringify(changed)}`);

    assert.deepEqual(pageErrors, [], 'page errors: ' + pageErrors.join('\n'));
  },
);
