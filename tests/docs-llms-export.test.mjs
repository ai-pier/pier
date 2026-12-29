import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILTIN_DOC_SOURCES } from '../apps/web/build-overlay.mjs';

const webDir = fileURLToPath(new URL('../apps/web/', import.meta.url));

test(
  'showcase pages build emits machine-readable /llms.txt and raw /docs/<slug>.md without HTML shell',
  { timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-llms-docs-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = join(directory, 'pages');

    const built = spawnSync(
      process.execPath,
      ['build.mjs', output, '--showcase', '--base', '/pier/', '--no-sourcemaps'],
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
    assert.ok(llmsTxt.includes('/docs/plugins.md'));
    assert.ok(llmsTxt.includes('/docs/plugins.en.md'));
    assert.ok(llmsTxt.includes('/docs/integration.md'));

    for (const slug of Object.keys(BUILTIN_DOC_SOURCES)) {
      assert.ok(llmsTxt.includes(`/docs/${slug}.md`), `llms.txt missing zh path for ${slug}`);
      assert.ok(llmsTxt.includes(`/docs/${slug}.en.md`), `llms.txt missing en path for ${slug}`);

      const zhMd = await readFile(join(output, 'docs', `${slug}.md`), 'utf8');
      const enMd = await readFile(join(output, 'docs', `${slug}.en.md`), 'utf8');
      assert.equal(zhMd, bundle[slug].zh, `docs/${slug}.md should match docs-bundle.json zh`);
      assert.equal(enMd, bundle[slug].en, `docs/${slug}.en.md should match docs-bundle.json en`);
      assert.ok(!/^\s*<!doctype html>/i.test(zhMd), `docs/${slug}.md must not be an HTML shell`);
      assert.ok(!/^\s*<!doctype html>/i.test(enMd), `docs/${slug}.en.md must not be an HTML shell`);
    }

    const integrationMd = await readFile(join(output, 'docs/integration.md'), 'utf8');
    assert.equal(integrationMd, bundle.architecture.zh);
    assert.ok(!/^\s*<!doctype html>/i.test(integrationMd));

    const pluginsZh = await readFile(join(output, 'docs/plugins.md'), 'utf8');
    const pluginsEn = await readFile(join(output, 'docs/plugins.en.md'), 'utf8');
    for (const [label, content] of [
      ['plugins.md', pluginsZh],
      ['plugins.en.md', pluginsEn],
    ]) {
      assert.ok(content.includes('--minify'), `${label} should include --minify`);
      assert.ok(content.includes('process.env.NODE_ENV'), `${label} should define NODE_ENV`);
      assert.ok(content.includes('flex-shrink: 0'), `${label} should include flex-shrink: 0`);
      assert.ok(content.includes('pier plugin init'), `${label} should document pier plugin init`);
    }
  },
);
