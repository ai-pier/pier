import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import {
  resolveDocImageUrl,
  sanitizeDocsOverlay,
  sanitizeImagesBaseUrl,
  type DocsOverlayManifest,
} from '../apps/web/src/docs-site/docs-overlay-sanitize.ts';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));

test('sanitizeDocsOverlay validates and normalizes imagesBaseUrl strictly', () => {
  assert.equal(
    sanitizeImagesBaseUrl('https://cdn.example.com/docs/images/'),
    'https://cdn.example.com/docs/images',
  );
  assert.equal(
    sanitizeImagesBaseUrl('https://cdn.example.com/docs/images///'),
    'https://cdn.example.com/docs/images',
  );
  assert.equal(sanitizeImagesBaseUrl('https://cdn.example.com'), 'https://cdn.example.com');
  assert.equal(
    sanitizeImagesBaseUrl('  http://127.0.0.1:9000/bucket/assets/  '),
    'http://127.0.0.1:9000/bucket/assets',
  );

  const valid = sanitizeDocsOverlay({ imagesBaseUrl: 'https://assets.example.org/pier/img/' });
  assert.equal(valid?.imagesBaseUrl, 'https://assets.example.org/pier/img');

  const invalidCases: unknown[] = [
    '',
    '   ',
    123,
    null,
    '/images',
    './images',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:image/png;base64,AAAA',
    'file:///etc/passwd',
    'ftp://cdn.example.com/images',
    'https://user:pass@cdn.example.com/images',
    'https://user@cdn.example.com/images',
    'https://cdn.example.com/images?token=abc',
    'https://cdn.example.com/images?',
    'https://cdn.example.com/images#frag',
    'https://cdn.example.com/images#',
    'https://cdn.example.com/images\n',
    'https://cdn.example.com/\timages',
    'https://cdn.example.com/images\u0000',
    'https://cdn.example.com/images\\sub',
  ];

  for (const candidate of invalidCases) {
    assert.equal(
      sanitizeImagesBaseUrl(candidate),
      undefined,
      `Expected invalid imagesBaseUrl to be rejected: ${JSON.stringify(candidate)}`,
    );
    const manifest = sanitizeDocsOverlay({ imagesBaseUrl: candidate });
    assert.ok(manifest !== null);
    assert.equal(
      'imagesBaseUrl' in manifest,
      false,
      `Expected invalid imagesBaseUrl to be omitted from manifest: ${JSON.stringify(candidate)}`,
    );
  }
});

test('resolveDocImageUrl handles overlay CDN URLs, default fallback, relative normalization, external URLs, and traversal defense', () => {
  const overlay: DocsOverlayManifest = {
    imagesBaseUrl: 'https://cdn.example.com/pier-assets',
  };

  // Fallback without overlay keeps `${base}images/${fileName}` unchanged
  assert.equal(
    resolveDocImageUrl('showcase-console.png', '/', null),
    '/images/showcase-console.png',
  );
  assert.equal(
    resolveDocImageUrl('showcase-console.en.png', '/pier/', undefined),
    '/pier/images/showcase-console.en.png',
  );
  assert.equal(
    resolveDocImageUrl('./images/matters-quick-switcher.png', '/pier/', {}),
    '/pier/images/matters-quick-switcher.png',
  );

  // With valid overlay.imagesBaseUrl
  assert.equal(
    resolveDocImageUrl('showcase-console.png', '/pier/', overlay),
    'https://cdn.example.com/pier-assets/showcase-console.png',
  );
  assert.equal(
    resolveDocImageUrl('./images/matters-quick-switcher.png', '/', overlay),
    'https://cdn.example.com/pier-assets/matters-quick-switcher.png',
  );
  assert.equal(
    resolveDocImageUrl('images/matters-quick-switcher.en.png', '/', overlay),
    'https://cdn.example.com/pier-assets/matters-quick-switcher.en.png',
  );
  assert.equal(
    resolveDocImageUrl('./docs/images/showcase-mesh.png', '/', overlay),
    'https://cdn.example.com/pier-assets/showcase-mesh.png',
  );
  assert.equal(
    resolveDocImageUrl('../images/nested/diagram.png', '/', overlay),
    'https://cdn.example.com/pier-assets/nested/diagram.png',
  );

  // Unsanitized trailing slash or invalid overlay imagesBaseUrl still handled safely
  assert.equal(
    resolveDocImageUrl('showcase-mesh.png', '/', {
      imagesBaseUrl: 'https://cdn.example.com/img///',
    }),
    'https://cdn.example.com/img/showcase-mesh.png',
  );
  assert.equal(
    resolveDocImageUrl('showcase-mesh.png', '/pier/', { imagesBaseUrl: 'javascript:alert(1)' }),
    '/pier/images/showcase-mesh.png',
  );

  // External HTTP(S) URLs stay untouched regardless of overlay
  assert.equal(
    resolveDocImageUrl('https://img.shields.io/badge/MIT-111827.svg', '/pier/', overlay),
    'https://img.shields.io/badge/MIT-111827.svg',
  );
  assert.equal(
    resolveDocImageUrl('http://example.org/pic.png', '/', null),
    'http://example.org/pic.png',
  );

  // Traversal and unsafe schemes are blocked
  for (const unsafe of [
    '../secret.png',
    '../../etc/passwd',
    'images/../../secret.png',
    'sub/../secret.png',
    '%2e%2e/secret.png',
    'images/%2e%2e/secret.png',
    '..\\secret.png',
    'javascript:alert(1)',
    'data:image/svg+xml,<svg/>',
    '//evil.example.com/a.png',
    'bad\nname.png',
    '',
  ]) {
    assert.equal(
      resolveDocImageUrl(unsafe, '/pier/', overlay),
      '',
      `Expected unsafe image path to be rejected: ${JSON.stringify(unsafe)}`,
    );
  }
});

test('DocsLanding and MarkdownView resolve showcase and markdown images via imagesBaseUrl with external links preserved', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-docs-ssr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bundleFile = join(dir, 'ssr-harness.cjs');
  await build({
    absWorkingDir: webDir,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { docCatalog, quickStartTabs } from './src/docs-site/catalog.ts';
        import { DocsLanding } from './src/docs-site/DocsLanding.tsx';
        import { MarkdownView } from './src/docs-site/MarkdownView.tsx';

        export function renderLanding(locale, base, overlay, imagesBasePending = false) {
          return renderToStaticMarkup(
            createElement(DocsLanding, {
              locale,
              isEn: locale === 'en',
              base,
              overlay,
              imagesBasePending,
              mergedCatalog: docCatalog,
              mergedQuickStartTabs: quickStartTabs,
              demoHref: () => base + 'demo/',
              onNavigateDoc: () => {},
            }),
          );
        }

        export function renderMarkdown(markdown, locale, base, overlay) {
          return renderToStaticMarkup(
            createElement(MarkdownView, {
              markdown,
              locale,
              base,
              overlay,
              onNavigateDoc: () => {},
            }),
          );
        }
      `,
      resolveDir: webDir,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    outfile: bundleFile,
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  const harness = (await import(pathToFileURL(bundleFile).href)) as {
    renderLanding: (
      locale: 'zh' | 'en',
      base: string,
      overlay: DocsOverlayManifest | null,
      imagesBasePending?: boolean,
    ) => string;
    renderMarkdown: (
      markdown: string,
      locale: 'zh' | 'en',
      base: string,
      overlay: DocsOverlayManifest | null,
    ) => string;
  };

  const overlay: DocsOverlayManifest = {
    imagesBaseUrl: 'https://r2.example.com/pier-docs',
  };

  const expectedGalleryImages = [
    'matters-workspace-sidebar',
    'zero-intrusion-compare',
    'plugins-matters-vs-world',
    'showcase-context-handoff',
  ];

  for (const locale of ['zh', 'en'] as const) {
    const suffix = locale === 'en' ? '.en.png' : '.png';

    const withOverlayHtml = harness.renderLanding(locale, '/pier/', overlay);
    for (const name of expectedGalleryImages) {
      assert.ok(
        withOverlayHtml.includes(`src="https://r2.example.com/pier-docs/${name}${suffix}"`),
        `Expected DocsLanding (${locale}) to use imagesBaseUrl for ${name}${suffix}`,
      );
    }

    const defaultHtml = harness.renderLanding(locale, '/pier/', null);
    for (const name of expectedGalleryImages) {
      assert.ok(
        defaultHtml.includes(`src="/pier/images/${name}${suffix}"`),
        `Expected DocsLanding (${locale}) without overlay to keep default /pier/images/ path for ${name}${suffix}`,
      );
    }

    const pendingHtml = harness.renderLanding(locale, '/pier/', null, true);
    assert.equal(
      pendingHtml.includes('/pier/images/'),
      false,
      `Expected DocsLanding (${locale}) with imagesBasePending=true to defer local /images/ showcase requests`,
    );
    assert.ok(pendingHtml.includes('gallery-shot-placeholder'));
  }

  const md = [
    '![Local relative](./images/matters-quick-switcher.png)',
    '',
    '![External](https://img.shields.io/badge/MIT-blue.svg)',
    '',
    '<img src="./docs/images/showcase-console.png" alt="HTML image" />',
    '',
    '![Traversal](../secret.png)',
  ].join('\n');

  const mdOverlayHtml = harness.renderMarkdown(md, 'en', '/pier/', overlay);
  assert.ok(
    mdOverlayHtml.includes('src="https://r2.example.com/pier-docs/matters-quick-switcher.png"'),
  );
  assert.ok(mdOverlayHtml.includes('src="https://img.shields.io/badge/MIT-blue.svg"'));
  assert.ok(mdOverlayHtml.includes('src="https://r2.example.com/pier-docs/showcase-console.png"'));
  assert.equal(mdOverlayHtml.includes('secret.png'), false);

  const mdDefaultHtml = harness.renderMarkdown(md, 'en', '/pier/', null);
  assert.ok(mdDefaultHtml.includes('src="/pier/images/matters-quick-switcher.png"'));
  assert.ok(mdDefaultHtml.includes('src="https://img.shields.io/badge/MIT-blue.svg"'));
  assert.ok(mdDefaultHtml.includes('src="/pier/images/showcase-console.png"'));
  assert.equal(mdDefaultHtml.includes('secret.png'), false);
});

test('build-overlay loadDocsOverlay validates and emits normalized imagesBaseUrl', async (t) => {
  const buildOverlayModule = (await import(
    new URL('../apps/web/build-overlay.mjs', import.meta.url).href
  )) as {
    loadDocsOverlay: (overlayInput: string) => Promise<{ manifest: DocsOverlayManifest }>;
  };
  const { loadDocsOverlay } = buildOverlayModule;
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-overlay-images-base-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const validFile = join(dir, 'valid.json');
  await writeFile(
    validFile,
    JSON.stringify({ imagesBaseUrl: 'https://cdn.example.com/static/images///' }),
  );
  const loaded = await loadDocsOverlay(validFile);
  assert.equal(loaded.manifest.imagesBaseUrl, 'https://cdn.example.com/static/images');

  const invalidCases = [
    { name: 'javascript protocol', value: 'javascript:alert(1)' },
    { name: 'userinfo', value: 'https://user:pass@cdn.example.com/images' },
    { name: 'query string', value: 'https://cdn.example.com/images?v=1' },
    { name: 'hash fragment', value: 'https://cdn.example.com/images#top' },
    { name: 'control char', value: 'https://cdn.example.com/images\n' },
  ];
  for (const tc of invalidCases) {
    const badFile = join(dir, `bad-${tc.name.replace(/\s+/g, '-')}.json`);
    await writeFile(badFile, JSON.stringify({ imagesBaseUrl: tc.value }));
    await assert.rejects(
      () => loadDocsOverlay(badFile),
      /imagesBaseUrl/,
      `Expected loadDocsOverlay to reject ${tc.name}`,
    );
  }
});

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

test('DocsLanding emits zero 404s and zero console errors when local images/ are removed and imagesBaseUrl loads asynchronously via docs-overlay.json', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-docs-overlay-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const overlayInput = join(dir, 'overlay-input.json');
  const outDir = join(dir, 'site');
  await writeFile(
    overlayInput,
    JSON.stringify({
      siteBadge: { zh: '测试覆盖', en: 'Test Overlay' },
    }),
  );

  execFileSync(
    process.execPath,
    [
      join(webDir, 'build.mjs'),
      '--showcase',
      '--no-sourcemaps',
      '--docs-overlay',
      overlayInput,
      outDir,
    ],
    { cwd: webDir, stdio: 'pipe' },
  );

  // Simulate post-build TOS image offloading: remove local images/ completely and set imagesBaseUrl only in docs-overlay.json.
  await rm(join(outDir, 'images'), { recursive: true, force: true });

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0]!;
    if (urlPath.startsWith('/cdn-images/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(ONE_PIXEL_PNG);
      return;
    }
    if (urlPath === '/docs-overlay.json') {
      // Delay overlay fetch to reliably expose any first-frame local-image race.
      await new Promise((r) => setTimeout(r, 120));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          siteBadge: { zh: '测试覆盖', en: 'Test Overlay' },
          imagesBaseUrl: `http://127.0.0.1:${port}/cdn-images`,
        }),
      );
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const filePath = join(outDir, rel);
    try {
      const content = await readFile(filePath);
      res.writeHead(200, {
        'content-type': MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  const badResponses: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('response', (resp) => {
    if (resp.status() >= 400) badResponses.push(`${resp.status()} ${resp.url()}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto(`${baseUrl}/?lang=zh`, { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => document.querySelectorAll<HTMLImageElement>('.gallery-shot img').length === 4,
    { timeout: 10_000 },
  );
  // Scroll each lazy-loaded showcase shot into view so Chromium fetches all 4 images.
  await page.evaluate(() => {
    for (const img of document.querySelectorAll<HTMLImageElement>('.gallery-shot img')) {
      img.scrollIntoView({ behavior: 'instant', block: 'center' });
    }
  });
  await page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll<HTMLImageElement>('.gallery-shot img')];
      return imgs.length === 4 && imgs.every((img) => img.complete && img.naturalWidth > 0);
    },
    { timeout: 10_000 },
  );

  const imgSrcs = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLImageElement>('.gallery-shot img')].map((img) => img.src),
  );
  assert.equal(imgSrcs.length, 4);
  for (const src of imgSrcs) {
    assert.ok(src.startsWith(`${baseUrl}/cdn-images/`), `Expected CDN image URL, got ${src}`);
  }
  assert.deepEqual(
    badResponses,
    [],
    `Expected zero >=400 responses, got: ${badResponses.join(', ')}`,
  );
  assert.deepEqual(
    consoleErrors,
    [],
    `Expected zero console errors, got: ${consoleErrors.join(', ')}`,
  );
  assert.deepEqual(pageErrors, [], `Expected zero page errors, got: ${pageErrors.join(', ')}`);

  // Also verify build.mjs emits <meta name="pier-images-base"> when imagesBaseUrl is set at build time.
  const metaOverlayInput = join(dir, 'overlay-meta.json');
  const metaOutDir = join(dir, 'site-meta');
  await writeFile(
    metaOverlayInput,
    JSON.stringify({ imagesBaseUrl: 'https://cdn.example.com/pier-assets/' }),
  );
  execFileSync(
    process.execPath,
    [
      join(webDir, 'build.mjs'),
      '--showcase',
      '--no-sourcemaps',
      '--docs-overlay',
      metaOverlayInput,
      metaOutDir,
    ],
    { cwd: webDir, stdio: 'pipe' },
  );
  const metaHtml = await readFile(join(metaOutDir, 'index.html'), 'utf8');
  assert.ok(
    metaHtml.includes(
      '<meta name="pier-images-base" content="https://cdn.example.com/pier-assets" />',
    ),
    'Expected build.mjs to inject normalized pier-images-base meta tag',
  );
});
