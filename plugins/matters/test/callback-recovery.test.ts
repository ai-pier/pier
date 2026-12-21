import assert from 'node:assert/strict';
import test from 'node:test';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { createMattersPlugin } from '../src/index.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MattersStore } from '../src/store.ts';
import { callbackContract } from './callback-contract.ts';

callbackContract(async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-callback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return async () => new MattersStore(dir);
});

test('missing operation lookup fails at plugin startup', async () => {
  const plugin = createMattersPlugin();
  await assert.rejects(
    async () => plugin.server!({} as PierPluginServerHost),
    /requires host.readOperation/,
  );
});
