import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseMaxAutoRounds } from '../src/cli-delegations.ts';
import { matterLimits, readMatterContext } from '../src/model.ts';
import { MattersStore } from '../src/store.ts';

test('matterLimits defaults to 20 with max 100 and enforces 0..100 bounds without overwriting legacy rows', async (t) => {
  assert.equal(matterLimits.defaultMaxAutoRounds, 20);
  assert.equal(matterLimits.maxAutoRounds, 100);

  const dir = await mkdtemp(join(tmpdir(), 'matters-rounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Seed a pre-existing database with legacy default_max_auto_rounds=3 and max_auto_rounds=3.
  const legacyDb = new DatabaseSync(join(dir, 'matters.sqlite'));
  legacyDb.exec(`
    CREATE TABLE matters (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      default_max_auto_rounds INTEGER NOT NULL DEFAULT 3,
      auto_wake_supervisors INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO matters(id, parent_id, title, summary, status, default_max_auto_rounds, auto_wake_supervisors, created_at, updated_at)
    VALUES('legacy-m', NULL, 'Legacy Matter', '', 'active', 3, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  legacyDb.close();

  const store = new MattersStore(dir);
  t.after(() => store.close());

  // Existing row preserves stored 3; delegation under it inherits 3 unless overridden.
  const legacy = store.requireMatter('legacy-m');
  assert.equal(legacy.policy.defaultMaxAutoRounds, 3);
  const legacyDel = store.createDelegation({
    matterId: legacy.id,
    supervisorSessionId: 'sup-legacy',
    childSessionId: 'child-legacy',
    goal: 'Keep legacy default',
  });
  assert.equal(legacyDel.maxAutoRounds, 3);

  // Newly created matter defaults to 20; delegation inherits 20.
  const fresh = store.createMatter({ title: 'Fresh Matter' });
  assert.equal(fresh.policy.defaultMaxAutoRounds, 20);
  const freshDel = store.createDelegation({
    matterId: fresh.id,
    supervisorSessionId: 'sup-fresh',
    childSessionId: 'child-fresh',
    goal: 'Use new default',
  });
  assert.equal(freshDel.maxAutoRounds, 20);

  // Accepts 0, 20, 100 on matters, delegations, readMatterContext, and CLI parser.
  for (const valid of [0, 20, 100]) {
    const updatedMatter = store.updateMatter(fresh.id, {
      policy: { defaultMaxAutoRounds: valid },
    });
    assert.equal(updatedMatter.policy.defaultMaxAutoRounds, valid);
    const updatedDel = store.updateDelegation(freshDel.id, { maxAutoRounds: valid });
    assert.equal(updatedDel.maxAutoRounds, valid);
    assert.equal(
      readMatterContext({ matters: { matterId: fresh.id, maxAutoRounds: valid } })?.maxAutoRounds,
      valid,
    );
    assert.equal(parseMaxAutoRounds(String(valid)), valid);
  }

  // Rejects -1 and 101 across store, readMatterContext, and CLI parser.
  for (const invalid of [-1, 101]) {
    assert.throws(() =>
      store.createMatter({ title: 'Bad', policy: { defaultMaxAutoRounds: invalid } }),
    );
    assert.throws(() =>
      store.updateMatter(fresh.id, { policy: { defaultMaxAutoRounds: invalid } }),
    );
    assert.throws(() => store.updateDelegation(freshDel.id, { maxAutoRounds: invalid }));
    assert.throws(() =>
      readMatterContext({ matters: { matterId: fresh.id, maxAutoRounds: invalid } }),
    );
    assert.throws(() => parseMaxAutoRounds(String(invalid)));
  }
  assert.throws(() => parseMaxAutoRounds('1.5'));
  assert.throws(() => parseMaxAutoRounds('abc'));
});
