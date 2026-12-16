import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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
