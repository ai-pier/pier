import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test(
  'a Web generation replaces its own output instead of shipping obsolete hashed assets',
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'ai-pier-web-generation-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const output = join(directory, 'dist');
    await mkdir(join(output, 'assets'), { recursive: true });
    await writeFile(join(output, 'assets/obsolete-entry.js'), 'obsolete build generation');
    const cwd = fileURLToPath(new URL('../apps/web/', import.meta.url));
    const built = spawnSync(process.execPath, ['build.mjs', output, '--no-sourcemaps'], {
      cwd,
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
