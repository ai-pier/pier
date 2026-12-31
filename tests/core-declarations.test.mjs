import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { rewriteCoreDeclarations } from '../scripts/build-core.mjs';

test('Core packaging rewrites only relative module paths throughout nested declarations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-core-types-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nested = join(root, 'input-binding', 'nested');
  await mkdir(nested, { recursive: true });
  const index = join(root, 'index.d.ts');
  const contract = join(nested, 'contract.d.ts');
  const note = join(nested, 'note.txt');
  const unchanged = [
    "import type { Vendor } from 'vendor.ts';",
    "export type Example = './literal.ts';",
    "// export { C } from './comment.ts';",
    "export { kept } from './kept.js';",
  ];
  const content = (ext) =>
    [
      "import { Parent } from '../../index." + ext + "';",
      'export type F = import("./field.' + ext + '").Field;',
      ...unchanged,
    ].join('\n');
  await writeFile(index, "export * from './input-binding/nested/contract.ts';");
  await writeFile(contract, content('ts'));
  await writeFile(note, content('ts'));
  await rewriteCoreDeclarations(root);
  assert.equal(
    await readFile(index, 'utf8'),
    "export * from './input-binding/nested/contract.js';",
  );
  assert.equal(await readFile(contract, 'utf8'), content('js'));
  assert.equal(await readFile(note, 'utf8'), content('ts'));
});
