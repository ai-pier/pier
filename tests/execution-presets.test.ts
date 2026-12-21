import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  executionPresetKey,
  executionPresetLimit,
  executionPresetFieldLimits,
  normalizeRecordExecutionPreset,
  recordExecutionPresetUse,
  sortExecutionPresets,
  type ExecutionPreset,
} from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  executionPresetSchema,
  recordExecutionPresetSchema,
} from '../apps/daemon/src/server/execution-presets-schema.ts';
import { createSqliteHubStorage } from '../apps/daemon/src/storage/sqlite.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { PierService } from '../packages/core/src/service.ts';

const day = 24 * 60 * 60_000;
const now = Date.parse('2026-01-31T00:00:00.000Z');
const selection = { agent: 'codex', model: 'sample' };

test('execution presets validate strictly, deduplicate native defaults, rank and evict', () => {
  const id = randomUUID();
  let presets = recordExecutionPresetUse([], selection, id, now);
  presets = recordExecutionPresetUse(
    presets,
    { ...selection, providerId: 'native', modelLabel: 'Sample' },
    randomUUID(),
    now,
  );
  assert.equal(presets.length, 1);
  assert.equal(presets[0].id, id);
  assert.equal(presets[0].useCount, 2);
  assert.equal(executionPresetKey(selection), executionPresetKey(presets[0]));
  assert.ok(!executionPresetSchema.safeParse({ ...presets[0], password: 'invalid' }).success);

  const stale: ExecutionPreset = {
    ...presets[0],
    id: randomUUID(),
    lastUsedAt: new Date(now - 90 * day).toISOString(),
    useCount: 20,
  };
  const pinned: ExecutionPreset = { ...stale, id: randomUUID(), pinned: true };
  assert.deepEqual(sortExecutionPresets([stale, presets[0], pinned], now), [
    pinned,
    presets[0],
    stale,
  ]);

  let bounded = recordExecutionPresetUse([], { ...selection, pin: true }, id, now - day);
  assert.equal(bounded[0].useCount, 0);
  let firstRegular: string | undefined;
  for (let i = 0; i < executionPresetLimit; i++) {
    const inputId = randomUUID();
    firstRegular ??= inputId;
    bounded = recordExecutionPresetUse(
      bounded,
      { ...selection, model: 'model-' + i },
      inputId,
      now + i,
    );
  }
  assert.equal(bounded.length, 24);
  assert.equal(bounded[0].id, id);
  assert.ok(!bounded.some(({ id }) => id === firstRegular));
});

test('optimistic presets use the same selection normalization and limits as the daemon', () => {
  const requestId = randomUUID();
  const input = {
    agent: 'codex',
    providerId: 'native',
    agentLabel: '  Codex  ',
    model: '  sample  ',
    effort: '  high  ',
    requestId,
    pin: true as const,
  };
  assert.deepEqual(normalizeRecordExecutionPreset(input), recordExecutionPresetSchema.parse(input));
  for (const invalid of [
    { ...input, agent: 'Invalid' },
    { ...input, providerId: 'invalid provider' },
    { ...input, model: '  ' },
    { ...input, model: 'm'.repeat(executionPresetFieldLimits.selection.model + 1) },
    { ...input, unexpected: true },
  ]) {
    assert.equal(normalizeRecordExecutionPreset(invalid), undefined);
    assert.equal(recordExecutionPresetSchema.safeParse(invalid).success, false);
  }
});

for (const driver of ['sqlite', 'postgres'] as const) {
  test(
    `execution preset SDK and admin HTTP CRUD survive a fresh ${driver} daemon`,
    { timeout: 35_000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'pier-execution-presets-'));
      const db = driver === 'postgres' ? new PGlite() : undefined;
      t.after(async () => {
        await db?.close();
        await rm(root, { recursive: true, force: true });
      });
      const open = async () => {
        const storage = db
          ? createPostgresHubStorage({ stateDir: root, executor: db })
          : createSqliteHubStorage({ stateDir: root });
        await storage.init();
        const daemon = buildServer({
          storage,
          journal: storage.journal,
          service: new PierService([], () => true),
        });
        const baseUrl = await daemon.listen({ host: '127.0.0.1', port: 0 });
        return {
          daemon,
          client: new PierClient({ baseUrl, token: storage.journal.token }),
          baseUrl,
        };
      };

      let { daemon, client, baseUrl } = await open();
      try {
        await assert.rejects(
          new PierClient({ baseUrl }).executionPresets(),
          (error: unknown) => error instanceof PierClientError && error.status === 401,
        );
        assert.deepEqual((await client.executionPresets()).presets, []);
        await assert.rejects(
          client.requestJson('/api/workspace/execution-presets/record', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...selection, unexpected: true }),
          }),
          (error: unknown) => error instanceof PierClientError && error.status === 400,
        );
        const requestId = randomUUID();
        await Promise.all([
          ...Array.from({ length: 6 }, () => client.recordExecutionPreset(selection)),
          client.recordExecutionPreset({ ...selection, requestId }),
          client.recordExecutionPreset({ ...selection, requestId }),
        ]);
        const [saved] = (await client.executionPresets()).presets;
        assert.equal(saved.useCount, 7);
        const [edited] = (
          await client.patchExecutionPreset(saved.id, { pinned: true, label: 'Daily' })
        ).presets;
        assert.equal(edited.label, 'Daily');
        assert.equal(edited.pinned, true);
        await daemon.close();
        ({ daemon, client } = await open());
        assert.deepEqual((await client.executionPresets()).presets, [edited]);
        const [unpinned] = (
          await client.patchExecutionPreset(saved.id, { pinned: false, label: null })
        ).presets;
        assert.equal(unpinned.pinned, false);
        assert.equal(unpinned.label, undefined);
        assert.deepEqual((await client.deleteExecutionPreset(saved.id)).presets, []);
      } finally {
        await daemon.close();
      }
    },
  );
}
