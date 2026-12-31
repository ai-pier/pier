import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PluginSqlExecutor } from '@ai-pier/core/plugin';
import { z } from 'zod';
import { matterSettingsSchema } from './model.ts';
import {
  presetLibrarySchema,
  snapshot,
  type PresetLibrary,
  type Profiles,
} from './preset-store.ts';
import { decodeSettingsJson, parseSettings } from './store-logic.ts';

const legacySchema = matterSettingsSchema.extend({
  enabled: z.boolean(),
  // This retired preference never controlled isolation in the previous release.
  autoWorktreeEnabled: z.boolean().optional(),
});

function backupPreset(library: PresetLibrary, profiles: Profiles) {
  const base = '已停用配置备份';
  const names = new Set(library.custom.map((preset) => preset.name));
  let name = base;
  for (let n = 2; names.has(name); n++) name = base + ' (' + n + ')';
  return { id: 'custom:' + randomUUID(), name, profiles: snapshot(profiles) };
}

type Row = { key: string; value: string };
const keys = "('matters_settings', 'experimental_settings', 'dispatch_presets')";

function migrate(rows: readonly Row[]) {
  const saved = new Map(rows.map(({ key, value }) => [key, value]));
  const writes = new Map<string, string>();
  const legacy = saved.get('experimental_settings');
  const presets = saved.get('dispatch_presets');
  let library: PresetLibrary = { custom: [] };
  let libraryChanged = false;
  if (presets !== undefined) {
    const raw = decodeSettingsJson(presets);
    const parsed = presetLibrarySchema.safeParse(raw);
    if (parsed.success) {
      library = parsed.data;
      // Strict undo validation discards snapshots containing the old switch.
      libraryChanged = Object.hasOwn(raw as object, 'undo') && !library.undo;
    } else {
      writes.set('dispatch_presets_backup:' + randomUUID(), presets);
      libraryChanged = true;
    }
  }

  if (legacy !== undefined && saved.has('matters_settings')) {
    // A stale writer must never replace settings already saved by a newer version.
    writes.set('matters_settings_backup:' + randomUUID(), legacy);
  } else if (legacy !== undefined) {
    const old = legacySchema.safeParse(decodeSettingsJson(legacy)).data;
    const settings = parseSettings();
    if (old?.enabled) {
      settings.autoGroupEnabled = old.autoGroupEnabled;
      settings.autoWorktreeEnabled = old.autoGroupEnabled;
      settings.dispatchProfiles = old.dispatchProfiles;
      settings.rolePrompts = old.rolePrompts;
    } else {
      if (!old) writes.set('matters_settings_backup:' + randomUUID(), legacy);
      if (library.lastAppliedId !== undefined) {
        delete library.lastAppliedId;
        libraryChanged = true;
      }
      if (old && Object.keys(old.dispatchProfiles).length) {
        // Allow this one-time backup even at 32 cards. Normal saves still enforce the limit.
        library.custom.push(backupPreset(library, old.dispatchProfiles));
        libraryChanged = true;
      }
    }
    writes.set('matters_settings', JSON.stringify(settings));
  }
  if (libraryChanged) writes.set('dispatch_presets', JSON.stringify(library));
  return { writes, deleteLegacy: legacy !== undefined };
}

// The caller holds the startup transaction through the read, backups and key replacement.
export function migrateSettingsSqlite(db: DatabaseSync) {
  const rows = db.prepare('SELECT key, value FROM matter_settings WHERE key IN ' + keys).all();
  const { writes, deleteLegacy } = migrate(rows as Row[]);
  for (const [key, value] of writes) {
    db.prepare(
      'INSERT INTO matter_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    ).run(key, value);
  }
  if (deleteLegacy) db.exec("DELETE FROM matter_settings WHERE key='experimental_settings'");
}

export async function migrateSettingsPostgres(tx: PluginSqlExecutor, table: string) {
  // Lock settings before presets, in the same order as regular writes.
  const { rows } = await tx.query<Row>(
    `SELECT key, value FROM ${table} WHERE key IN ${keys} ORDER BY key DESC FOR UPDATE`,
  );
  const { writes, deleteLegacy } = migrate(rows);
  for (const [key, value] of writes) {
    await tx.query(
      `INSERT INTO ${table}(key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      [key, value],
    );
  }
  if (deleteLegacy) await tx.query(`DELETE FROM ${table} WHERE key='experimental_settings'`);
}
