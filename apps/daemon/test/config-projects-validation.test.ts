import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configuration } from '../src/config.ts';

test('QA1-D008: malformed PIER_PROJECTS JSON includes env key name and SyntaxError cause', () => {
  assert.throws(
    () => configuration({ PIER_PROJECTS: 'not-json' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /PIER_PROJECTS/);
      assert.match(error.message, /JSON/);
      assert.ok(error.cause instanceof SyntaxError);
      return true;
    },
  );
});

test('QA1-D008: non-array, relative path, and missing directory PIER_PROJECTS all fail closed with key name', () => {
  for (const raw of ['{}', '["relative/path"]', JSON.stringify(['/nonexistent-pier-dir-99999'])]) {
    assert.throws(
      () => configuration({ PIER_PROJECTS: raw }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /PIER_PROJECTS/);
        return true;
      },
    );
  }
});

test('QA1-D008: valid PIER_PROJECTS JSON array resolves canonical project directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-projects-cfg-'));
  try {
    const cfg = configuration({ PIER_PROJECTS: JSON.stringify([dir]) });
    assert.deepEqual(cfg.roots, [realpathSync.native(dir)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
