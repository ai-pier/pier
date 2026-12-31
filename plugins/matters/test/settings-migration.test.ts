import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { makeDirectPluginDb } from '../../../tests/helpers/plugin-db.ts';
import { activeVersion, fingerprint, snapshot } from '../src/preset-store.ts';
import { mattersDatabase, MattersStore } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';

const defaults = {
  autoGroupEnabled: false,
  autoWorktreeEnabled: false,
  dispatchProfiles: {},
  rolePrompts: {},
};
const dispatchProfiles = {
  coordinator: { agent: 'codex', provider: 'team', model: 'big', effort: 'high' },
  review: { model: 'small' },
};
const rolePrompts = { work: 'Keep this instruction.' };
const disabled = { enabled: false, autoGroupEnabled: true, dispatchProfiles, rolePrompts };
const custom = [
  { id: 'custom:1', name: '已停用配置备份', profiles: { work: { model: 'other' } } },
  { id: 'custom:2', name: '已停用配置备份 (2)', profiles: {} },
];
const oldLibrary = {
  custom,
  lastAppliedId: 'custom:1',
  undo: { enabled: false, profiles: dispatchProfiles, after: 'old-version' },
};

for (const backend of ['SQLite', 'PGlite']) {
  test(backend + ' migrates Matters settings and presets atomically on startup', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-settings-'));
    const sqlite = backend === 'SQLite' ? new DatabaseSync(join(dir, mattersDatabase)) : undefined;
    const pg = backend === 'PGlite' ? new PGlite() : undefined;
    const db = pg && makeDirectPluginDb(pg, 'settings_test');
    const table = db ? 'settings_test.pier_matters_settings' : 'matter_settings';
    t.after(async () => {
      sqlite?.close();
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });

    async function open() {
      if (!db) return new MattersStore(dir);
      const store = new PostgresMattersStore(db);
      await store.init();
      return store;
    }
    async function exec(sql: string) {
      if (pg) await pg.exec(sql);
      else sqlite!.exec(sql);
    }
    async function seed(rows: Record<string, unknown>) {
      await exec(`DELETE FROM ${table} WHERE key <> 'grant_signing_key'`);
      for (const [key, value] of Object.entries(rows)) {
        const raw = typeof value === 'string' ? value : JSON.stringify(value);
        if (db) await db.query(`INSERT INTO ${table} VALUES ($1,$2)`, [key, raw]);
        else sqlite!.prepare(`INSERT INTO ${table} VALUES (?,?)`).run(key, raw);
      }
    }
    async function read() {
      const query = `SELECT key, value FROM ${table} WHERE key <> 'grant_signing_key' ORDER BY key`;
      const rows = db ? (await db.query(query)).rows : sqlite!.prepare(query).all();
      return Object.fromEntries(rows.map((r) => [String(r.key), String(r.value)]));
    }
    async function restart() {
      const store = await open();
      try {
        return { settings: await store.getSettings(), library: await store.getPresetLibrary() };
      } finally {
        await store.close();
      }
    }

    assert.deepEqual(await restart(), { settings: defaults, library: { custom: [] } });

    await t.test('failed key deletion rolls back settings, preset and undo changes', async () => {
      await seed({ experimental_settings: disabled, dispatch_presets: oldLibrary });
      const before = await read();
      await exec(`CREATE TABLE prevent_delete (key TEXT REFERENCES ${table}(key));
        INSERT INTO prevent_delete VALUES ('experimental_settings')`);
      await assert.rejects(open, /foreign key/i);
      assert.deepEqual(await read(), before);
      await exec('DROP TABLE prevent_delete');
    });

    await t.test('disabled profiles become one inactive, collision-free snapshot', async () => {
      await seed({ experimental_settings: disabled, dispatch_presets: oldLibrary });
      const result = await restart();
      assert.deepEqual(result.settings, defaults);
      assert.deepEqual(result.library.custom.slice(0, 2), custom);
      assert.equal(result.library.custom.length, 3);
      const backup = result.library.custom[2]!;
      assert.match(backup.id, /^custom:/);
      assert.equal(backup.name, '已停用配置备份 (3)');
      assert.deepEqual(backup.profiles, snapshot(dispatchProfiles));
      const after = await read();
      assert.equal(after.experimental_settings, undefined);
      assert.deepEqual(JSON.parse(after.matters_settings), defaults);
      assert.deepEqual(JSON.parse(after.dispatch_presets), { custom: [...custom, backup] });
      assert.deepEqual(await restart(), result);
      assert.deepEqual(await read(), after);
    });

    await t.test('empty profiles create no card, and orphaned legacy undo is removed', async () => {
      await seed({ experimental_settings: { ...disabled, dispatchProfiles: {} } });
      assert.deepEqual(await restart(), { settings: defaults, library: { custom: [] } });
      await seed({ dispatch_presets: { custom, undo: oldLibrary.undo } });
      assert.deepEqual(await restart(), { settings: defaults, library: { custom } });
      assert.deepEqual(JSON.parse((await read()).dispatch_presets), { custom });
    });

    await t.test('enabled settings retain roles and derive isolation only from Pilot', async () => {
      for (const autoGroupEnabled of [true, false]) {
        const old = {
          ...disabled,
          enabled: true,
          autoGroupEnabled,
          autoWorktreeEnabled: !autoGroupEnabled,
        };
        await seed({ experimental_settings: old, dispatch_presets: oldLibrary });
        const result = await restart();
        assert.deepEqual(result.settings, {
          autoGroupEnabled,
          autoWorktreeEnabled: autoGroupEnabled,
          dispatchProfiles,
          rolePrompts,
        });
        assert.deepEqual(result.library, { custom, lastAppliedId: oldLibrary.lastAppliedId });
        const after = await read();
        assert.equal(after.experimental_settings, undefined);
        assert.equal('undo' in JSON.parse(after.dispatch_presets), false);
      }
    });

    await t.test(
      'a full library keeps all 32 cards and one visible, inactive migration backup',
      async () => {
        const full = Array.from({ length: 32 }, (_, i) => ({
          id: 'custom:' + i,
          name: 'Preset ' + i,
          profiles: { work: { model: 'model-' + i } },
        }));
        await seed({ experimental_settings: disabled, dispatch_presets: { custom: full } });
        const { settings, library } = await restart();
        assert.deepEqual(settings, defaults);
        assert.equal(library.lastAppliedId, undefined);
        assert.equal(library.custom.length, 33);
        assert.deepEqual(library.custom.slice(0, 32), full);
        assert.deepEqual(library.custom[32]?.profiles, snapshot(dispatchProfiles));
        const after = await read();
        assert.equal(after.experimental_settings, undefined);
        await restart();
        assert.deepEqual(await read(), after);
      },
    );

    await t.test(
      'malformed data never activates routing, and damaged rows are recoverable',
      async () => {
        for (const old of [
          '{',
          { ...disabled, enabled: 'true' },
          { ...disabled, enabled: true, rolePrompts: false },
        ]) {
          await seed({ experimental_settings: old, dispatch_presets: 'broken' });
          assert.deepEqual(await restart(), { settings: defaults, library: { custom: [] } });
          const after = await read();
          assert.equal(after.experimental_settings, undefined);
          assert.ok(
            Object.values(after).includes(typeof old === 'string' ? old : JSON.stringify(old)),
          );
          assert.ok(Object.values(after).includes('broken'));
        }
        await seed({ experimental_settings: disabled, dispatch_presets: { custom: [null] } });
        const result = await restart();
        assert.deepEqual(result.settings, defaults);
        assert.deepEqual(result.library.custom[0]?.profiles, snapshot(dispatchProfiles));
        await seed({ matters_settings: { ...disabled, autoWorktreeEnabled: true } });
        assert.deepEqual((await restart()).settings, defaults);
      },
    );

    await t.test(
      'current settings and undo survive stale legacy data and independent edits',
      async () => {
        const current = { ...defaults, autoWorktreeEnabled: true, dispatchProfiles };
        const undo = { profiles: snapshot({}), after: activeVersion(current) };
        const library = { custom, undo };
        await seed({
          experimental_settings: disabled,
          matters_settings: current,
          dispatch_presets: library,
        });
        const store = await open();
        try {
          assert.deepEqual(await store.getSettings(), current);
          assert.deepEqual(await store.getPresetLibrary(), library);
          assert.equal((await read()).experimental_settings, undefined);
          const changed = await store.updateSettings({ autoGroupEnabled: true, rolePrompts });
          assert.equal(activeVersion(changed), undo.after);
          const next = await store.updateSettings(
            { autoWorktreeEnabled: false, dispatchProfiles: { review: {} } },
            { expected: fingerprint(changed, library), library },
          );
          assert.equal(next.autoGroupEnabled, true);
          assert.equal(next.autoWorktreeEnabled, false);
          assert.deepEqual(next.dispatchProfiles, { coordinator: dispatchProfiles.coordinator });
          assert.notEqual(activeVersion(next), undo.after);
          assert.deepEqual(await restart(), { settings: next, library });
        } finally {
          await store.close();
        }
      },
    );
  });
}
