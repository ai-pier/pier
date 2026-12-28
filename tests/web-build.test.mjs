import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));

test(
  'a Web generation replaces its own output instead of shipping obsolete hashed assets',
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-generation-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = join(directory, 'dist');
    await mkdir(join(output, 'assets'), { recursive: true });
    await writeFile(join(output, 'assets/obsolete-entry.js'), 'obsolete build generation');
    const built = spawnSync(process.execPath, ['build.mjs', output, '--no-sourcemaps'], {
      cwd: webDir,
      encoding: 'utf8',
      timeout: 50000,
    });
    assert.equal(built.status, 0, built.stderr);
    await assert.rejects(access(join(output, 'assets/obsolete-entry.js')), { code: 'ENOENT' });
    const html = await readFile(join(output, 'index.html'), 'utf8');
    const script = html.match(/src="(\/assets\/main-[^"]+)"/)?.[1];
    assert.ok(script);
    await access(join(output, script));
  },
);

test(
  'showcase build without --docs-overlay emits zero docs-overlay.json and no overlay meta tag',
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-showcase-base-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = join(directory, 'pages');
    const built = spawnSync(
      process.execPath,
      ['build.mjs', output, '--showcase', '--base', '/pier/', '--no-sourcemaps'],
      {
        cwd: webDir,
        encoding: 'utf8',
        timeout: 50000,
      },
    );
    assert.equal(built.status, 0, built.stderr);
    await assert.rejects(access(join(output, 'docs-overlay.json')), { code: 'ENOENT' });
    const indexHtml = await readFile(join(output, 'index.html'), 'utf8');
    const fallbackHtml = await readFile(join(output, '404.html'), 'utf8');
    assert.ok(!indexHtml.includes('pier-docs-overlay'));
    assert.ok(!indexHtml.includes('rel="manifest"'));
    assert.ok(!fallbackHtml.includes('pier-docs-overlay'));
    const bundle = JSON.parse(await readFile(join(output, 'docs-bundle.json'), 'utf8'));
    assert.ok(bundle['quick-start']?.zh);
    assert.ok(bundle['quick-start']?.en);
  },
);

test(
  'showcase build with --docs-overlay merges bundle, overlay metadata, and images without leaking local paths',
  { timeout: 120000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-overlay-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const docsDir = join(directory, 'docs');
    const overlayDir = join(directory, 'team-overlay');
    const overlayImagesDir = join(overlayDir, 'images');
    await mkdir(docsDir, { recursive: true });
    await mkdir(overlayImagesDir, { recursive: true });

    await writeFile(
      join(docsDir, 'team-quickstart.md'),
      '# Acme Corp 团队 3 分钟上手\n\n![架构图](./images/team-arch.png)\n',
    );
    await writeFile(
      join(docsDir, 'team-quickstart.en.md'),
      '# Acme Corp Team Quick Start\n\n![Architecture](./images/team-arch.png)\n',
    );
    await writeFile(
      join(docsDir, 'gateway-guide.md'),
      '# Internal Gateway Guide\n\nConfigure your custom provider endpoint.\n',
    );
    const pngStub = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000020101005a170a8f0000000049454e44ae426082',
      'hex',
    );
    await writeFile(join(overlayImagesDir, 'team-arch.png'), pngStub);

    const overlayFile = join(overlayDir, 'overlay.json');
    await writeFile(
      overlayFile,
      JSON.stringify(
        {
          siteBadge: { zh: '团队增强版', en: 'Team Edition' },
          extraGroups: [
            {
              id: 'team-guides',
              label: { zh: '团队专属指南', en: 'Team Guides' },
              position: 'start',
            },
          ],
          extraDocs: [
            {
              slug: 'team-quickstart',
              group: 'team-guides',
              title: { zh: '团队 3 分钟上手', en: 'Team Quick Start' },
              summary: {
                zh: '接入团队代理网关与扩展。',
                en: 'Connect team gateways and extensions.',
              },
              files: {
                zh: '../docs/team-quickstart.md',
                en: '../docs/team-quickstart.en.md',
              },
              sourceUrl: {
                zh: 'https://example.com/team/docs/team-quickstart.md',
                en: 'https://example.com/team/docs/team-quickstart.en.md',
              },
            },
            {
              slug: 'internal-gateway-guide',
              group: 'team-guides',
              title: { zh: '内部网关指南', en: 'Internal Gateway Guide' },
              summary: {
                zh: '无外链示例文档。',
                en: 'Example guide without sourceUrl.',
              },
              files: { zh: '../docs/gateway-guide.md' },
            },
          ],
          extraQuickStartTabs: [
            {
              id: 'team-bundle',
              label: { zh: '团队全家桶', en: 'Team Bundle' },
              code: 'pier plugin add @acme/plugin-demo --registry=https://registry.example.com',
            },
            {
              id: 'team-gateway',
              label: { zh: '团队网关接入', en: 'Team Gateway' },
              note: { zh: '使用统一代理网关。', en: 'Use the shared proxy gateway.' },
              code: {
                zh: 'pier provider add acme-gateway',
                en: 'pier provider add acme-gateway',
              },
              docSlug: 'team-quickstart',
              position: 'end',
            },
          ],
          extraImagesDir: './images',
        },
        null,
        2,
      ),
    );

    // Build passing directory path via --docs-overlay <dir> from apps/web
    const outputFromDir = join(directory, 'out-dir');
    const builtFromDir = spawnSync(
      process.execPath,
      [
        'build.mjs',
        outputFromDir,
        '--showcase',
        '--base',
        '/',
        '--no-sourcemaps',
        '--docs-overlay',
        overlayDir,
      ],
      {
        cwd: webDir,
        encoding: 'utf8',
        timeout: 50000,
      },
    );
    assert.equal(builtFromDir.status, 0, builtFromDir.stderr);

    const indexHtml = await readFile(join(outputFromDir, 'index.html'), 'utf8');
    const fallbackHtml = await readFile(join(outputFromDir, '404.html'), 'utf8');
    const demoHtml = await readFile(join(outputFromDir, 'demo/index.html'), 'utf8');
    assert.ok(indexHtml.includes('<meta name="pier-docs-overlay" content="1" />'));
    assert.ok(fallbackHtml.includes('<meta name="pier-docs-overlay" content="1" />'));
    assert.ok(!demoHtml.includes('pier-docs-overlay'));

    const bundle = JSON.parse(await readFile(join(outputFromDir, 'docs-bundle.json'), 'utf8'));
    assert.ok(bundle['quick-start']?.zh);
    assert.equal(
      bundle['team-quickstart']?.zh,
      '# Acme Corp 团队 3 分钟上手\n\n![架构图](./images/team-arch.png)\n',
    );
    assert.equal(
      bundle['team-quickstart']?.en,
      '# Acme Corp Team Quick Start\n\n![Architecture](./images/team-arch.png)\n',
    );
    assert.equal(bundle['internal-gateway-guide']?.en, bundle['internal-gateway-guide']?.zh);

    const overlayRaw = await readFile(join(outputFromDir, 'docs-overlay.json'), 'utf8');
    assert.ok(!overlayRaw.includes(directory), 'docs-overlay.json must not leak temp dir path');
    assert.ok(
      !overlayRaw.includes('../docs'),
      'docs-overlay.json must not leak relative file paths',
    );
    assert.ok(
      !overlayRaw.includes('extraImagesDir'),
      'docs-overlay.json must not include extraImagesDir',
    );
    assert.ok(!overlayRaw.includes('"files"'), 'docs-overlay.json must not include files field');

    const overlayJson = JSON.parse(overlayRaw);
    assert.deepEqual(overlayJson.siteBadge, { zh: '团队增强版', en: 'Team Edition' });
    assert.equal(overlayJson.extraGroups.length, 1);
    assert.equal(overlayJson.extraGroups[0].id, 'team-guides');
    assert.equal(overlayJson.extraGroups[0].position, 'start');
    assert.equal(overlayJson.extraDocs.length, 2);
    assert.deepEqual(overlayJson.extraDocs[0].sourceUrl, {
      zh: 'https://example.com/team/docs/team-quickstart.md',
      en: 'https://example.com/team/docs/team-quickstart.en.md',
    });
    assert.equal(overlayJson.extraDocs[1].sourceUrl, undefined);
    assert.equal(overlayJson.extraQuickStartTabs.length, 2);
    assert.deepEqual(overlayJson.extraQuickStartTabs[0].code, {
      zh: 'pier plugin add @acme/plugin-demo --registry=https://registry.example.com',
      en: 'pier plugin add @acme/plugin-demo --registry=https://registry.example.com',
    });
    assert.equal(overlayJson.extraQuickStartTabs[0].position, 'start');
    assert.equal(overlayJson.extraQuickStartTabs[1].position, 'end');
    assert.equal(overlayJson.extraQuickStartTabs[1].docSlug, 'team-quickstart');

    // Both overlay image and built-in images exist in output/images/
    const copiedPng = await readFile(join(outputFromDir, 'images/team-arch.png'));
    assert.deepEqual(copiedPng, pngStub);
    await access(join(outputFromDir, 'images/showcase-console.png'));

    // Also verify passing direct JSON file path via --docs-overlay=<file> from repo root
    const outputFromFile = join(directory, 'out-file');
    const builtFromFile = spawnSync(
      process.execPath,
      [
        'apps/web/build.mjs',
        outputFromFile,
        '--showcase',
        '--base=/team-docs/',
        '--no-sourcemaps',
        `--docs-overlay=${overlayFile}`,
      ],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 50000,
      },
    );
    assert.equal(builtFromFile.status, 0, builtFromFile.stderr);
    const fileIndexHtml = await readFile(join(outputFromFile, 'index.html'), 'utf8');
    assert.ok(fileIndexHtml.includes('<meta name="pier-base" content="/team-docs/" />'));
    assert.ok(fileIndexHtml.includes('<meta name="pier-docs-overlay" content="1" />'));
    const fileOverlayRaw = await readFile(join(outputFromFile, 'docs-overlay.json'), 'utf8');
    assert.equal(fileOverlayRaw, overlayRaw);
  },
);

test(
  'showcase build rejects invalid --docs-overlay manifests and mismatched flags',
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-overlay-invalid-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const sampleDoc = join(directory, 'sample.md');
    await writeFile(sampleDoc, '# Sample\n');

    const cases = [
      {
        name: 'slug collision with built-in doc',
        manifest: {
          extraDocs: [
            {
              slug: 'quick-start',
              group: 'start',
              title: { zh: '冲突', en: 'Conflict' },
              files: { zh: './sample.md', en: './sample.md' },
            },
          ],
        },
        expectError: /conflicts with a built-in doc slug/i,
      },
      {
        name: 'invalid slug characters',
        manifest: {
          extraDocs: [
            {
              slug: 'Bad_Slug!',
              group: 'start',
              title: { zh: '非法', en: 'Invalid' },
              files: { zh: './sample.md', en: './sample.md' },
            },
          ],
        },
        expectError: /kebab-case slug/i,
      },
      {
        name: 'missing markdown file',
        manifest: {
          extraDocs: [
            {
              slug: 'missing-doc',
              group: 'start',
              title: { zh: '缺失文件', en: 'Missing File' },
              files: { zh: './does-not-exist.md', en: './sample.md' },
            },
          ],
        },
        expectError: /does not exist/i,
      },
      {
        name: 'non-http sourceUrl rejected',
        manifest: {
          extraDocs: [
            {
              slug: 'bad-url-doc',
              group: 'start',
              title: { zh: '非法链接', en: 'Bad URL' },
              files: { zh: './sample.md', en: './sample.md' },
              sourceUrl: { zh: 'javascript:alert(1)', en: 'https://example.com/doc.md' },
            },
          ],
        },
        expectError: /http:\/\/ or https:\/\//i,
      },
      {
        name: 'unknown group rejected',
        manifest: {
          extraDocs: [
            {
              slug: 'orphan-doc',
              group: 'nonexistent-group',
              title: { zh: '未知分组', en: 'Unknown Group' },
              files: { zh: './sample.md', en: './sample.md' },
            },
          ],
        },
        expectError: /must match a built-in group or an id in extraGroups/i,
      },
      {
        name: 'non-array hiddenQuickStartTabIds rejected',
        manifest: {
          hiddenQuickStartTabIds: 'single',
        },
        expectError: /hiddenQuickStartTabIds.*array/i,
      },
      {
        name: 'non-boolean replaceQuickStartTabs rejected',
        manifest: {
          replaceQuickStartTabs: 'yes',
        },
        expectError: /replaceQuickStartTabs.*boolean/i,
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const tc = cases[i];
      const manifestPath = join(directory, `invalid-${i}.json`);
      await writeFile(manifestPath, JSON.stringify(tc.manifest));
      const result = spawnSync(
        process.execPath,
        [
          'build.mjs',
          join(directory, `out-${i}`),
          '--showcase',
          '--no-sourcemaps',
          '--docs-overlay',
          manifestPath,
        ],
        {
          cwd: webDir,
          encoding: 'utf8',
          timeout: 20000,
        },
      );
      assert.notEqual(result.status, 0, `Expected failure for case: ${tc.name}`);
      assert.match(result.stderr, tc.expectError, `Unexpected stderr for case: ${tc.name}`);
    }

    // Also verify --docs-overlay without --showcase is rejected
    const validManifest = join(directory, 'empty.json');
    await writeFile(validManifest, '{}');
    const withoutShowcase = spawnSync(
      process.execPath,
      ['build.mjs', join(directory, 'out-no-showcase'), '--docs-overlay', validManifest],
      {
        cwd: webDir,
        encoding: 'utf8',
        timeout: 20000,
      },
    );
    assert.notEqual(withoutShowcase.status, 0);
    assert.match(withoutShowcase.stderr, /--docs-overlay.*--showcase/i);
  },
);

test(
  'docs-overlay supports hiddenQuickStartTabIds and replaceQuickStartTabs in build and catalog merge',
  { timeout: 60000 },
  async (t) => {
    const catalog = await import(
      new URL('../apps/web/src/docs-site/catalog.ts', import.meta.url).href
    );

    // Without overlay: default 4 tabs unchanged
    assert.deepEqual(
      catalog.mergeQuickStartTabs(null).map((tab) => tab.id),
      ['agent', 'single', 'multidevice', 'platform'],
    );
    assert.deepEqual(
      catalog.mergeQuickStartTabs(undefined).map((tab) => tab.id),
      ['agent', 'single', 'multidevice', 'platform'],
    );

    // hiddenQuickStartTabIds hides specific built-in tabs while merging extra tabs
    const hiddenSanitized = catalog.sanitizeDocsOverlay({
      hiddenQuickStartTabIds: ['single', 'single', ''],
      extraQuickStartTabs: [
        {
          id: 'team-agent',
          label: { zh: '团队一键', en: 'Team One-Click' },
          code: 'npx -y @acme/pier-setup',
          kind: 'command',
          position: 'start',
        },
      ],
    });
    assert.deepEqual(hiddenSanitized.hiddenQuickStartTabIds, ['single']);
    assert.equal(hiddenSanitized.replaceQuickStartTabs, undefined);
    assert.deepEqual(
      catalog.mergeQuickStartTabs(hiddenSanitized).map((tab) => tab.id),
      ['team-agent', 'agent', 'multidevice', 'platform'],
    );

    // Hiding all built-ins without extra tabs safely falls back to defaults
    const hideAllOnly = catalog.sanitizeDocsOverlay({
      hiddenQuickStartTabIds: ['agent', 'single', 'multidevice', 'platform'],
    });
    assert.deepEqual(
      catalog.mergeQuickStartTabs(hideAllOnly).map((tab) => tab.id),
      ['agent', 'single', 'multidevice', 'platform'],
    );

    // replaceQuickStartTabs: true with non-empty extraQuickStartTabs shows only overlay tabs
    const replaced = catalog.sanitizeDocsOverlay({
      replaceQuickStartTabs: true,
      extraQuickStartTabs: [
        {
          id: 'custom-a',
          label: { zh: '自定义 A', en: 'Custom A' },
          code: 'echo A',
          kind: 'prompt',
          position: 'start',
        },
        {
          id: 'custom-b',
          label: { zh: '自定义 B', en: 'Custom B' },
          code: 'echo B',
          position: 'end',
        },
      ],
    });
    assert.equal(replaced.replaceQuickStartTabs, true);
    assert.deepEqual(
      catalog.mergeQuickStartTabs(replaced).map((tab) => tab.id),
      ['custom-a', 'custom-b'],
    );
    assert.equal(catalog.mergeQuickStartTabs(replaced)[0].kind, 'prompt');

    // replaceQuickStartTabs: true with empty extraQuickStartTabs keeps built-in tabs
    const replaceEmpty = catalog.sanitizeDocsOverlay({
      replaceQuickStartTabs: true,
      extraQuickStartTabs: [],
    });
    assert.deepEqual(
      catalog.mergeQuickStartTabs(replaceEmpty).map((tab) => tab.id),
      ['agent', 'single', 'multidevice', 'platform'],
    );

    // End-to-end build verification with hiddenQuickStartTabIds + replaceQuickStartTabs
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-overlay-qstabs-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const overlayFile = join(directory, 'overlay.json');
    await writeFile(
      overlayFile,
      JSON.stringify(
        {
          hiddenQuickStartTabIds: ['single', 'single'],
          replaceQuickStartTabs: true,
          extraQuickStartTabs: [
            {
              id: 'org-prompt',
              label: { zh: '发给内部 Agent', en: 'Paste to Org Agent' },
              code: 'Run org setup',
              kind: 'prompt',
            },
          ],
        },
        null,
        2,
      ),
    );
    const outdir = join(directory, 'out');
    const built = spawnSync(
      process.execPath,
      ['build.mjs', outdir, '--showcase', '--no-sourcemaps', '--docs-overlay', overlayFile],
      { cwd: webDir, encoding: 'utf8', timeout: 50000 },
    );
    assert.equal(built.status, 0, built.stderr);
    const emittedOverlay = JSON.parse(await readFile(join(outdir, 'docs-overlay.json'), 'utf8'));
    assert.deepEqual(emittedOverlay.hiddenQuickStartTabIds, ['single']);
    assert.equal(emittedOverlay.replaceQuickStartTabs, true);
    assert.equal(emittedOverlay.extraQuickStartTabs[0].kind, 'prompt');
  },
);

test(
  'standard Web build emits spec-compliant manifest, precompressed .br/.gz assets, and allowlist-only sw.js',
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-pwa-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = join(directory, 'dist');
    const built = spawnSync(process.execPath, ['build.mjs', output, '--no-sourcemaps'], {
      cwd: webDir,
      encoding: 'utf8',
      timeout: 50000,
    });
    assert.equal(built.status, 0, built.stderr);

    const html = await readFile(join(output, 'index.html'), 'utf8');
    assert.ok(html.includes('href="/manifest.webmanifest"'));
    assert.equal(html.match(/rel="manifest"/g)?.length, 1);
    assert.ok(html.includes('<meta name="application-name" content="AI Pier"'));
    assert.ok(html.includes('<meta name="mobile-web-app-capable" content="yes"'));
    assert.ok(html.includes('href="/icons/icon.svg"'));
    assert.ok(html.includes('href="/icons/icon-192.png"'));

    const manifest = JSON.parse(await readFile(join(output, 'manifest.webmanifest'), 'utf8'));
    assert.equal(manifest.id, './');
    assert.equal(manifest.start_url, './');
    assert.equal(manifest.scope, './');
    assert.equal(manifest.display, 'standalone');
    assert.deepEqual(manifest.display_override, ['standalone', 'minimal-ui']);
    assert.deepEqual(manifest.launch_handler, { client_mode: ['focus-existing', 'auto'] });
    assert.equal(manifest.prefer_related_applications, false);
    assert.deepEqual(manifest.related_applications, [
      { platform: 'webapp', url: './manifest.webmanifest' },
    ]);
    assert.ok(Array.isArray(manifest.categories) && manifest.categories.includes('developer'));
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 5);
    for (const icon of manifest.icons) {
      assert.notEqual(icon.purpose, 'any maskable');
      assert.ok(icon.purpose === 'any' || icon.purpose === 'maskable');
      await access(join(output, icon.src.replace(/^\//, '')));
    }
    assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 3);
    for (const shortcut of manifest.shortcuts) {
      assert.ok(shortcut.url.startsWith('./'), `shortcut url must stay relative: ${shortcut.url}`);
      for (const icon of shortcut.icons ?? []) {
        await access(join(output, icon.src.replace(/^\//, '')));
      }
    }
    const png192 = await readFile(join(output, 'icons/icon-192.png'));
    const png512 = await readFile(join(output, 'icons/icon-512.png'));
    assert.deepEqual(png192.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.deepEqual(png512.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    // Verify build-time Brotli + Gzip precompression for main JS, CSS, index.html, manifest, and sw.js
    const mainScript = html.match(/src="(\/assets\/main-[^"]+\.js)"/)?.[1];
    const appStyles = html.match(/href="(\/assets\/app-[^"]+\.css)"/)?.[1];
    assert.ok(mainScript, 'index.html must reference hashed main script');
    assert.ok(appStyles, 'index.html must reference hashed app stylesheet');
    for (const rel of [
      mainScript.slice(1),
      appStyles.slice(1),
      'index.html',
      'manifest.webmanifest',
      'sw.js',
    ]) {
      const raw = await readFile(join(output, rel));
      const br = await readFile(join(output, `${rel}.br`));
      const gz = await readFile(join(output, `${rel}.gz`));
      assert.ok(br.byteLength < raw.byteLength, `${rel}.br must be smaller than raw`);
      assert.ok(gz.byteLength < raw.byteLength, `${rel}.gz must be smaller than raw`);
      assert.deepEqual(brotliDecompressSync(br), raw, `${rel}.br must round-trip cleanly`);
      assert.deepEqual(gunzipSync(gz), raw, `${rel}.gz must round-trip cleanly`);
    }
    // Small assets (< 1024 B) and source maps must never get precompressed variants.
    await assert.rejects(access(join(output, 'icons/icon.svg.br')), { code: 'ENOENT' });
    await assert.rejects(access(join(output, `${mainScript.slice(1)}.map`)), { code: 'ENOENT' });
    await assert.rejects(access(join(output, `${mainScript.slice(1)}.map.br`)), {
      code: 'ENOENT',
    });

    const sw = await readFile(join(output, 'sw.js'), 'utf8');
    assert.ok(sw.includes("addEventListener('push'"));
    assert.ok(sw.includes("addEventListener('notificationclick'"));
    assert.ok(sw.includes("addEventListener('fetch'"));
    assert.ok(sw.includes('#session='));
    assert.match(sw, /const CACHE_NAME = 'pier-static-[0-9a-f]{12}';/);
    assert.ok(!sw.includes("'pier-static-dev'"), 'build-pwa must stamp asset fingerprint');
    assert.ok(!sw.includes('ICON_ASSET_PATTERN'), 'sw.js must not Cache-First lock unhashed icons');
  },
);

test(
  'subpath build keeps one manifest link and relative install resources inside its scope',
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-pwa-prefix-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = join(directory, 'dist');
    const built = spawnSync(
      process.execPath,
      ['build.mjs', output, '--base', '/pier-hub/', '--no-sourcemaps'],
      { cwd: webDir, encoding: 'utf8', timeout: 50000 },
    );
    assert.equal(built.status, 0, built.stderr);
    const html = await readFile(join(output, 'index.html'), 'utf8');
    assert.equal(html.match(/rel="manifest"/g)?.length, 1);
    assert.ok(html.includes('href="/pier-hub/manifest.webmanifest"'));
    const manifest = JSON.parse(await readFile(join(output, 'manifest.webmanifest'), 'utf8'));
    const manifestUrl = new URL('https://example.test/pier-hub/manifest.webmanifest');
    assert.equal(new URL(manifest.start_url, manifestUrl).pathname, '/pier-hub/');
    assert.equal(new URL(manifest.scope, manifestUrl).pathname, '/pier-hub/');
    for (const icon of manifest.icons) {
      assert.ok(new URL(icon.src, manifestUrl).pathname.startsWith('/pier-hub/icons/'));
      await access(join(output, icon.src));
    }
    for (const shortcut of manifest.shortcuts) {
      assert.equal(new URL(shortcut.url, manifestUrl).pathname, '/pier-hub/');
      for (const icon of shortcut.icons ?? []) {
        assert.ok(new URL(icon.src, manifestUrl).pathname.startsWith('/pier-hub/icons/'));
        await access(join(output, icon.src));
      }
    }
  },
);
