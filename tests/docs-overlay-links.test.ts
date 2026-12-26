import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  sanitizeDocsOverlay,
  type DocsOverlayManifest,
} from '../apps/web/src/docs-site/docs-overlay-sanitize.ts';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));

test('sanitizeDocsOverlay validates headerLinks strictly, rejects unsafe URLs, and caps at 2 items', () => {
  const manifest = sanitizeDocsOverlay({
    headerLinks: [
      {
        label: { zh: '团队手册 ↗', en: 'Team Handbook ↗' },
        url: { zh: 'https://docs.example.com/zh', en: 'https://docs.example.com/en' },
      },
      {
        label: { zh: '危险脚本', en: 'XSS' },
        url: { zh: 'javascript:alert(1)', en: 'JAVASCRIPT:alert(1)' },
      },
      {
        label: { zh: 'Data URL', en: 'Data URL' },
        url: 'data:text/html,<script>alert(1)</script>',
      },
      {
        label: { zh: '相对路径', en: 'Relative' },
        url: '/local/path',
      },
      {
        label: { zh: '   ', en: '   ' },
        url: 'https://docs.example.com/ignored-empty',
      },
      {
        label: { zh: '开发文档 ↗', en: 'Dev Docs ↗' },
        url: 'http://localhost:8080/guide',
      },
      {
        label: { zh: '第三条应被截断', en: 'Third Capped' },
        url: 'https://docs.example.com/third',
      },
    ],
  });

  assert.ok(manifest !== null);
  assert.equal(manifest.headerLinks?.length, 2);
  assert.deepEqual(manifest.headerLinks?.[0], {
    label: { zh: '团队手册 ↗', en: 'Team Handbook ↗' },
    url: { zh: 'https://docs.example.com/zh', en: 'https://docs.example.com/en' },
  });
  assert.deepEqual(manifest.headerLinks?.[1], {
    label: { zh: '开发文档 ↗', en: 'Dev Docs ↗' },
    url: { zh: 'http://localhost:8080/guide', en: 'http://localhost:8080/guide' },
  });
});

test('sanitizeDocsOverlay validates extraQuickStartTabs externalLink and rejects unsafe URLs', () => {
  const manifest = sanitizeDocsOverlay({
    extraQuickStartTabs: [
      {
        id: 'custom-good',
        label: { zh: '自定义开箱', en: 'Custom Setup' },
        note: { zh: '一键安装', en: 'One-line install' },
        code: { zh: 'echo ok', en: 'echo ok' },
        docSlug: 'quick-start',
        externalLink: {
          label: { zh: '查看手册 ↗', en: 'Handbook ↗' },
          url: { zh: 'https://handbook.example.org/doc', en: 'https://handbook.example.org/doc' },
        },
      },
      {
        id: 'custom-xss',
        label: { zh: '恶意链接测试', en: 'XSS Tab' },
        note: { zh: '说明', en: 'Note' },
        code: { zh: 'echo safe', en: 'echo safe' },
        externalLink: {
          label: { zh: '点击', en: 'Click' },
          url: 'javascript:alert(1)',
        },
      },
      {
        id: 'custom-rel',
        label: { zh: '相对路径测试', en: 'Rel Tab' },
        note: { zh: '说明', en: 'Note' },
        code: { zh: 'echo safe', en: 'echo safe' },
        externalLink: {
          label: { zh: '点击', en: 'Click' },
          url: './handbook.html',
        },
      },
    ],
  });

  assert.ok(manifest !== null);
  const good = manifest.extraQuickStartTabs?.find((t) => t.id === 'custom-good');
  const xss = manifest.extraQuickStartTabs?.find((t) => t.id === 'custom-xss');
  const rel = manifest.extraQuickStartTabs?.find((t) => t.id === 'custom-rel');
  assert.deepEqual(good?.externalLink, {
    label: { zh: '查看手册 ↗', en: 'Handbook ↗' },
    url: { zh: 'https://handbook.example.org/doc', en: 'https://handbook.example.org/doc' },
  });
  assert.equal(xss?.externalLink, undefined);
  assert.equal(rel?.externalLink, undefined);
});

test('DocsApp and DocsLanding render zero links for empty overlay and safe target=_blank links when configured', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-docs-links-ssr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bundleFile = join(dir, 'ssr-links-harness.cjs');
  await build({
    absWorkingDir: webDir,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { docCatalog, mergeQuickStartTabs } from './src/docs-site/catalog.ts';
        import { DocsApp } from './src/docs-site/DocsApp.tsx';
        import { DocsLanding } from './src/docs-site/DocsLanding.tsx';

        export function renderApp(overlay) {
          return renderToStaticMarkup(createElement(DocsApp, { base: '/', initialOverlay: overlay }));
        }

        export function renderLanding(locale, overlay) {
          return renderToStaticMarkup(
            createElement(DocsLanding, {
              locale,
              isEn: locale === 'en',
              base: '/',
              overlay,
              mergedCatalog: docCatalog,
              mergedQuickStartTabs: mergeQuickStartTabs(overlay),
              demoHref: () => '/demo/',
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
    renderApp: (overlay: DocsOverlayManifest | null) => string;
    renderLanding: (locale: 'zh' | 'en', overlay: DocsOverlayManifest | null) => string;
  };

  const prevLocation = (globalThis as Record<string, unknown>).location;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).location = {
    hash: '',
    search: '?lang=zh',
    pathname: '/',
    href: 'http://localhost/?lang=zh',
  };
  (globalThis as Record<string, unknown>).window = {
    location: (globalThis as Record<string, unknown>).location,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  (globalThis as Record<string, unknown>).document = {
    querySelector: () => null,
    documentElement: { lang: 'zh', dataset: {} },
  };
  t.after(() => {
    if (prevLocation === undefined) delete (globalThis as Record<string, unknown>).location;
    else (globalThis as Record<string, unknown>).location = prevLocation;
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
  });

  // Empty overlay renders zero external overlay links
  const emptyAppHtml = harness.renderApp(null);
  assert.equal(emptyAppHtml.includes('nav-overlay-link-'), false);
  const emptyLandingHtml = harness.renderLanding('zh', null);
  assert.equal(emptyLandingHtml.includes('qs-external-link'), false);

  // Configured overlay renders safe external links in header and quickstart
  const overlay: DocsOverlayManifest = {
    headerLinks: [
      {
        label: { zh: '查看实战手册 ↗', en: 'Open Handbook ↗' },
        url: { zh: 'https://docs.example.org/handbook', en: 'https://docs.example.org/handbook' },
      },
    ],
    extraQuickStartTabs: [
      {
        id: 'org-agent',
        position: 'start',
        label: { zh: '1. 发给 Agent', en: '1. Paste to Agent' },
        note: { zh: '清爽说明，无裸链接', en: 'Clean note without raw URL' },
        code: { zh: 'echo hi', en: 'echo hi' },
        docSlug: 'quick-start',
        externalLink: {
          label: { zh: '查看实战手册 ↗', en: 'Open Handbook ↗' },
          url: { zh: 'https://docs.example.org/handbook', en: 'https://docs.example.org/handbook' },
        },
      },
    ],
  };

  const appHtml = harness.renderApp(overlay);
  assert.match(appHtml, /data-testid="nav-overlay-link-0"/);
  assert.match(appHtml, /href="https:\/\/docs\.example\.org\/handbook"/);
  assert.match(appHtml, /target="_blank"/);
  assert.match(appHtml, /rel="noopener noreferrer"/);
  assert.match(appHtml, /查看实战手册 ↗/);

  const landingHtml = harness.renderLanding('zh', overlay);
  assert.match(landingHtml, /data-testid="qs-external-link"/);
  assert.match(landingHtml, /href="https:\/\/docs\.example\.org\/handbook"/);
  assert.match(landingHtml, /target="_blank"/);
  assert.match(landingHtml, /rel="noopener noreferrer"/);
  assert.match(landingHtml, /查看实战手册 ↗/);
});

test('build-overlay loadDocsOverlay preserves valid headerLinks and externalLink while rejecting unsafe URLs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-build-overlay-links-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const buildOverlayUrl = new URL('../apps/web/build-overlay.mjs', import.meta.url).href;
  const { loadDocsOverlay } = (await import(buildOverlayUrl)) as {
    loadDocsOverlay: (path: string) => Promise<{ manifest: DocsOverlayManifest }>;
  };

  const validFile = join(dir, 'overlay-valid.json');
  await writeFile(
    validFile,
    JSON.stringify({
      headerLinks: [
        {
          label: { zh: '实战手册 ↗', en: 'Handbook ↗' },
          url: { zh: 'https://docs.example.org/h', en: 'https://docs.example.org/h' },
        },
      ],
      extraQuickStartTabs: [
        {
          id: 'org-qs',
          label: { zh: '开箱', en: 'Start' },
          note: { zh: '说明', en: 'Note' },
          code: { zh: 'echo ok', en: 'echo ok' },
          externalLink: {
            label: { zh: '实战手册 ↗', en: 'Handbook ↗' },
            url: { zh: 'https://docs.example.org/h', en: 'https://docs.example.org/h' },
          },
        },
      ],
    }),
  );
  const loaded = await loadDocsOverlay(validFile);
  assert.equal(loaded.manifest.headerLinks?.length, 1);
  assert.equal(loaded.manifest.headerLinks?.[0]?.url.zh, 'https://docs.example.org/h');
  assert.equal(
    loaded.manifest.extraQuickStartTabs?.[0]?.externalLink?.url.zh,
    'https://docs.example.org/h',
  );

  const badFile = join(dir, 'overlay-xss.json');
  await writeFile(
    badFile,
    JSON.stringify({
      headerLinks: [{ label: { zh: 'Bad', en: 'Bad' }, url: 'javascript:alert(1)' }],
    }),
  );
  await assert.rejects(loadDocsOverlay(badFile), /http:\/\/ or https:\/\//);
});

test('MarkdownView resolves relative links against sourceDir without dropping directory prefixes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-pier-markdown-href-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bundleFile = join(dir, 'markdown-href-harness.cjs');
  await build({
    absWorkingDir: webDir,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { MarkdownView, resolveDocRelativePath, resolveHref } from './src/docs-site/MarkdownView.tsx';

        export { resolveDocRelativePath, resolveHref };

        export function renderMarkdown(markdown, sourceDir) {
          return renderToStaticMarkup(
            createElement(MarkdownView, {
              markdown,
              locale: 'en',
              base: '/pier/',
              sourceDir,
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
    resolveDocRelativePath: (sourceDir: string, relPath: string) => string;
    resolveHref: (
      rawHref: string,
      onNavigateDoc: (slug: string, hash?: string) => void,
      sourceDir?: string,
    ) => { href: string; external: boolean };
    renderMarkdown: (markdown: string, sourceDir?: string) => string;
  };

  assert.equal(
    harness.resolveDocRelativePath('examples/', './cross-device-context/README.md'),
    'examples/cross-device-context/README.md',
  );
  assert.equal(
    harness.resolveDocRelativePath('examples/', '../packages/setup/README.md'),
    'packages/setup/README.md',
  );
  assert.equal(
    harness.resolveDocRelativePath('packages/hub/', '../sdk/README.md'),
    'packages/sdk/README.md',
  );
  assert.equal(
    harness.resolveDocRelativePath('docs/', '../examples/minimal-demo/index.ts'),
    'examples/minimal-demo/index.ts',
  );
  assert.equal(harness.resolveDocRelativePath('examples/', '../../../README.md'), 'README.md');

  // Known internal docs still route to #docs/<slug>
  const internalLink = harness.resolveHref(
    '../docs/plugins.en.md#pier-world',
    () => {},
    'examples/',
  );
  assert.equal(internalLink.external, false);
  assert.equal(internalLink.href, '#docs/plugins#pier-world');

  // Relative links inside examples/README.md preserve the examples/ prefix on GitHub fallback
  const md = [
    '- [Cross-Device Context](./cross-device-context/README.md#usage)',
    '- [Setup Package](../packages/setup/README.md)',
    '- [Plugins Guide](../docs/plugins.en.md)',
  ].join('\n');
  const html = harness.renderMarkdown(md, 'examples/');
  assert.match(
    html,
    /href="https:\/\/github\.com\/ai-pier\/pier\/blob\/main\/examples\/cross-device-context\/README\.md#usage"/,
  );
  assert.match(
    html,
    /href="https:\/\/github\.com\/ai-pier\/pier\/blob\/main\/packages\/setup\/README\.md"/,
  );
  assert.match(html, /href="#docs\/plugins"/);
});
