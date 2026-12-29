import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILTIN_DOC_SOURCES } from '../apps/web/build-overlay.mjs';
import {
  buildPublishedRepoPathMap,
  rewriteStaticMarkdownContent,
} from '../apps/web/build-llms-links.mjs';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));

function extractMarkdownLinksOutsideCode(markdown) {
  const urls = [];
  const lines = markdown.split('\n');
  let activeFenceChar = '';
  let activeFenceLen = 0;

  for (const line of lines) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const ch = fence[1][0];
      const len = fence[1].length;
      if (!activeFenceChar) {
        if (ch !== '`' || !fence[2].includes('`')) {
          activeFenceChar = ch;
          activeFenceLen = len;
        }
      } else if (ch === activeFenceChar && len >= activeFenceLen && !fence[2].trim()) {
        activeFenceChar = '';
        activeFenceLen = 0;
      }
      continue;
    }
    if (activeFenceChar) continue;

    const refDef = /^ {0,3}\[[^\]]+\]:\s*(?:<([^>\n]+)>|(\S+))/.exec(line);
    if (refDef) {
      urls.push({ kind: 'link', url: refDef[1] ?? refDef[2] });
      continue;
    }

    // Strip top-level inline code spans outside brackets while scanning links and <img> tags
    let i = 0;
    while (i < line.length) {
      if (line[i] === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line[i] === '`') {
        let ticks = 0;
        while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
        let cursor = i + ticks;
        while (cursor < line.length) {
          if (line[cursor] === '`') {
            let run = 0;
            while (cursor + run < line.length && line[cursor + run] === '`') run++;
            if (run === ticks) {
              cursor += run;
              break;
            }
            cursor += run;
            continue;
          }
          cursor++;
        }
        i = cursor;
        continue;
      }
      if (line[i] === '<' && /^<img\b/i.test(line.slice(i))) {
        const end = line.indexOf('>', i);
        if (end !== -1) {
          const tag = line.slice(i, end + 1);
          const m = /\bsrc\s*=\s*(["'])([^"']+)\1/i.exec(tag);
          if (m) urls.push({ kind: 'image', url: m[2] });
          i = end + 1;
          continue;
        }
      }
      if (line[i] === '[' || (line[i] === '!' && line[i + 1] === '[')) {
        const isImage = line[i] === '!';
        const start = isImage ? i + 1 : i;
        let depth = 0;
        let j = start;
        while (j < line.length) {
          if (line[j] === '\\') {
            j += 2;
            continue;
          }
          if (line[j] === '[') depth++;
          else if (line[j] === ']') {
            depth--;
            if (depth === 0) break;
          }
          j++;
        }
        if (depth === 0 && line[j + 1] === '(') {
          let k = j + 2;
          while (k < line.length && /\s/.test(line[k])) k++;
          let rawUrl = '';
          if (line[k] === '<') {
            const closeAngle = line.indexOf('>', k + 1);
            if (closeAngle !== -1) {
              rawUrl = line.slice(k + 1, closeAngle);
              k = closeAngle + 1;
            }
          } else {
            const urlStart = k;
            let pDepth = 0;
            while (k < line.length) {
              if (line[k] === '(') pDepth++;
              else if (line[k] === ')') {
                if (pDepth === 0) break;
                pDepth--;
              } else if (/\s/.test(line[k])) {
                break;
              }
              k++;
            }
            rawUrl = line.slice(urlStart, k);
          }
          if (rawUrl) {
            urls.push({ kind: isImage ? 'image' : 'link', url: rawUrl });
          }
          const closeParen = line.indexOf(')', k);
          i = closeParen !== -1 ? closeParen + 1 : k;
          continue;
        }
      }
      i++;
    }
  }
  return urls;
}

test('rewriteStaticMarkdownContent handles HTML <img>, inline-code labels, and preserves code blocks', () => {
  const docsBundle = {
    plugins: { zh: 'zh', en: 'en' },
    architecture: { zh: 'zh', en: 'en' },
  };
  const publishedByRepoPath = buildPublishedRepoPathMap(
    {
      plugins: { zh: 'docs/plugins.md', en: 'docs/plugins.en.md' },
      architecture: { zh: 'docs/integration.md', en: 'docs/architecture.md' },
    },
    docsBundle,
  );
  const input = [
    'See [`PierPlugin`](../packages/core/src/plugin.ts#L10) and [Arch](./architecture.md#intro).',
    '<img src="./images/showcase-console.en.png" alt="console" />',
    'Inline code `[ignored](./missing.md)` stays verbatim.',
    '```md',
    '[fenced](./also-missing.md)',
    '![fenced-img](./images/not-rewritten.png)',
    '```',
  ].join('\n');

  const out = rewriteStaticMarkdownContent(input, {
    basePrefix: '/pier/',
    lang: 'en',
    sourceRepoPath: 'docs/plugins.en.md',
    publishedByRepoPath,
    docsBundle,
    emitIntegrationAlias: true,
  });

  assert.ok(
    out.includes(
      '[`PierPlugin`](https://github.com/ai-pier/pier/blob/main/packages/core/src/plugin.ts#L10)',
    ),
  );
  assert.ok(out.includes('[Arch](/pier/docs/architecture.en.md#intro)'));
  assert.ok(out.includes('<img src="/pier/images/showcase-console.en.png" alt="console" />'));
  assert.ok(out.includes('`[ignored](./missing.md)`'));
  assert.ok(out.includes('[fenced](./also-missing.md)'));
  assert.ok(out.includes('![fenced-img](./images/not-rewritten.png)'));
});

for (const basePrefix of ['/', '/pier/']) {
  test(
    `showcase pages build (${basePrefix}) emits zero 404 internal links, zero base escapes, and 100% existing images`,
    { timeout: 60_000 },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), 'ai-pier-llms-docs-'));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const output = join(directory, 'pages');

      const built = spawnSync(
        process.execPath,
        ['build.mjs', output, '--showcase', '--base', basePrefix, '--no-sourcemaps'],
        {
          cwd: webDir,
          encoding: 'utf8',
          timeout: 50_000,
        },
      );
      assert.equal(built.status, 0, built.stderr);

      const bundle = JSON.parse(await readFile(join(output, 'docs-bundle.json'), 'utf8'));
      const llmsTxt = await readFile(join(output, 'llms.txt'), 'utf8');

      assert.ok(llmsTxt.startsWith('# AI Pier\n'));
      assert.ok(llmsTxt.includes('pier plugin init <dir> --template workspace-view'));
      assert.ok(llmsTxt.includes(`${basePrefix}docs/plugins.md`));
      assert.ok(llmsTxt.includes(`${basePrefix}docs/plugins.en.md`));
      assert.ok(llmsTxt.includes(`${basePrefix}docs/integration.md`));

      for (const slug of Object.keys(BUILTIN_DOC_SOURCES)) {
        assert.ok(
          llmsTxt.includes(`${basePrefix}docs/${slug}.md`),
          `llms.txt missing zh path for ${slug}`,
        );
        assert.ok(
          llmsTxt.includes(`${basePrefix}docs/${slug}.en.md`),
          `llms.txt missing en path for ${slug}`,
        );
        assert.ok(typeof bundle[slug]?.zh === 'string' && bundle[slug].zh.length > 0);
        assert.ok(typeof bundle[slug]?.en === 'string' && bundle[slug].en.length > 0);
      }

      const docsFiles = (await readdir(join(output, 'docs')))
        .filter((f) => f.endsWith('.md'))
        .sort();
      assert.ok(docsFiles.includes('integration.md'));

      const brokenLinks = [];
      const baseEscapes = [];
      let imageCount = 0;

      for (const file of docsFiles) {
        const content = await readFile(join(output, 'docs', file), 'utf8');
        assert.ok(!/^\s*<!doctype html>/i.test(content), `docs/${file} must not be an HTML shell`);

        const refs = extractMarkdownLinksOutsideCode(content);
        for (const { kind, url } of refs) {
          if (/^(?:https?:\/\/|mailto:|#)/i.test(url)) continue;

          if (!url.startsWith(basePrefix)) {
            baseEscapes.push(`docs/${file} -> ${url}`);
            continue;
          }

          const pathOnly = url.split(/[?#]/)[0];
          const relFromSiteRoot = pathOnly.slice(basePrefix.length);
          if (kind === 'image' || relFromSiteRoot.startsWith('images/')) {
            imageCount++;
          }
          try {
            await access(join(output, relFromSiteRoot));
          } catch {
            brokenLinks.push(`docs/${file} -> ${url} (missing ${relFromSiteRoot})`);
          }
        }
      }

      assert.deepEqual(baseEscapes, [], `Found links escaping basePrefix ${basePrefix}`);
      assert.deepEqual(brokenLinks, [], `Found 404 internal links/images under ${basePrefix}`);
      assert.ok(imageCount >= 30, `Expected at least 30 verified images, saw ${imageCount}`);

      // Verify language parity and starter contract in emitted static markdown
      const pluginsZh = await readFile(join(output, 'docs/plugins.md'), 'utf8');
      const pluginsEn = await readFile(join(output, 'docs/plugins.en.md'), 'utf8');
      assert.ok(
        pluginsEn.includes(
          `${basePrefix}docs/architecture.en.md#browser-plugin-host-rfc-7-phase-1`,
        ),
        'English plugins doc must link to English architecture.en.md',
      );
      assert.ok(
        pluginsZh.includes(`${basePrefix}docs/architecture.md#`),
        'Chinese plugins doc must link to Chinese architecture.md',
      );
      assert.ok(
        pluginsEn.includes('https://github.com/ai-pier/pier/blob/main/packages/core/src/plugin.ts'),
        'Unpublished repo source links must point to canonical GitHub blob URL',
      );
      for (const [label, content] of [
        ['plugins.md', pluginsZh],
        ['plugins.en.md', pluginsEn],
      ]) {
        assert.ok(content.includes('--minify'), `${label} should include --minify`);
        assert.ok(content.includes('process.env.NODE_ENV'), `${label} should define NODE_ENV`);
        assert.ok(content.includes('flex-shrink: 0'), `${label} should include flex-shrink: 0`);
        assert.ok(
          content.includes('pier plugin init'),
          `${label} should document pier plugin init`,
        );
      }
    },
  );
}

test(
  'explicit integration overlay doc is preserved without being overwritten by architecture alias',
  { timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-llms-integration-overlay-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const overlayDir = join(directory, 'overlay');
    const docsDir = join(overlayDir, 'docs');
    const imagesDir = join(overlayDir, 'images');
    const output = join(directory, 'pages');
    await mkdir(docsDir, { recursive: true });
    await mkdir(imagesDir, { recursive: true });

    const pngStub = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000020101005a170a8f0000000049454e44ae426082',
      'hex',
    );
    await writeFile(join(imagesDir, 'custom-overlay.png'), pngStub);
    await writeFile(
      join(docsDir, 'integration.zh.md'),
      '# Custom Overlay Integration (ZH)\n\n![Overlay](./images/custom-overlay.png)\n',
    );
    await writeFile(
      join(docsDir, 'integration.en.md'),
      '# Custom Overlay Integration (EN)\n\n![Overlay](./images/custom-overlay.png)\n',
    );
    await writeFile(
      join(overlayDir, 'overlay.json'),
      JSON.stringify({
        extraImagesDir: './images',
        extraDocs: [
          {
            slug: 'integration',
            group: 'customize',
            title: { zh: '自定义集成指南', en: 'Custom Integration Guide' },
            summary: { zh: '覆盖集成说明', en: 'Custom integration overlay guide.' },
            files: {
              zh: './docs/integration.zh.md',
              en: './docs/integration.en.md',
            },
          },
        ],
      }),
    );

    const built = spawnSync(
      process.execPath,
      [
        'build.mjs',
        output,
        '--showcase',
        '--base',
        '/pier/',
        '--no-sourcemaps',
        '--docs-overlay',
        overlayDir,
      ],
      {
        cwd: webDir,
        encoding: 'utf8',
        timeout: 50_000,
      },
    );
    assert.equal(built.status, 0, built.stderr);

    const integrationZh = await readFile(join(output, 'docs/integration.md'), 'utf8');
    const integrationEn = await readFile(join(output, 'docs/integration.en.md'), 'utf8');
    const llmsTxt = await readFile(join(output, 'llms.txt'), 'utf8');

    assert.ok(integrationZh.includes('# Custom Overlay Integration (ZH)'));
    assert.ok(integrationZh.includes('(/pier/images/custom-overlay.png)'));
    assert.ok(integrationEn.includes('# Custom Overlay Integration (EN)'));
    assert.ok(!llmsTxt.includes('zh alias: `/pier/docs/integration.md`'));
    assert.ok(llmsTxt.includes('- **integration** — Custom Integration Guide / 自定义集成指南'));
  },
);
