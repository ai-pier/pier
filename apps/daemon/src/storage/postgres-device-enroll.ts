import { PierError } from '@ai-pier/core';
import {
  assertDeviceOwnerCompatible,
  digestSecret,
  resolveStoredEndpoint,
  validateDeviceIdentity,
  validateEnrollInput,
} from './devices-logic.ts';
import type { PgRunner } from './postgres.ts';
import type { PostgresTableNames } from './postgres-schema.ts';
import type { VerifiedDeviceEndpoint } from './types.ts';

export async function pgRedeemDevice(
  runner: PgRunner,
  tables: PostgresTableNames,
  hubId: string,
  code: string,
  id: string,
  name: string,
  token: string,
  fallbackEndpoint?: VerifiedDeviceEndpoint,
): Promise<{ hubId: string; ownerId?: string; consoleUrl?: string }> {
  const trimmedName = validateDeviceIdentity(id, hubId, name);
  const codeHash = digestSecret(code);
  const tokenHash = digestSecret(token);
  const now = Date.now();

  return runner.transaction(async (tx) => {
    const existingRes = await tx.query<{
      token_hash: string;
      pair_hash: string | null;
      owner_id: string | null;
    }>(`SELECT token_hash, pair_hash, owner_id FROM ${tables.devices} WHERE id = $1 FOR UPDATE`, [
      id,
    ]);
    const existing = existingRes.rows[0];
    if (existing && existing.token_hash === tokenHash && existing.pair_hash === codeHash) {
      return { hubId, ownerId: existing.owner_id ?? undefined, consoleUrl: undefined };
    }

    const claimed = await tx.query<{
      owner_id: string | null;
      console_url: string | null;
      origin: string | null;
      pin: string | null;
    }>(
      `UPDATE ${tables.deviceInvitations}
          SET redeemed_at = $2
        WHERE hash = $1 AND redeemed_at IS NULL AND expires > $2
       RETURNING owner_id, console_url, origin, pin`,
      [codeHash, now],
    );
    if (claimed.rows.length === 0) {
      const recheck = await tx.query<{
        token_hash: string;
        pair_hash: string | null;
        owner_id: string | null;
      }>(`SELECT token_hash, pair_hash, owner_id FROM ${tables.devices} WHERE id = $1`, [id]);
      const latest = recheck.rows[0];
      if (latest && latest.token_hash === tokenHash && latest.pair_hash === codeHash) {
        return { hubId, ownerId: latest.owner_id ?? undefined, consoleUrl: undefined };
      }
      if (existing || latest) {
        throw new PierError('device_exists', '该设备已经配对，请先解除原配对。', 409);
      }
      throw new PierError('pair_expired', '配对码无效、已使用或已过期。', 410);
    }

    const row = claimed.rows[0]!;
    const inviteOwner = row.owner_id ?? null;
    const inviteConsoleUrl = row.console_url ?? undefined;
    const inviteEndpoint =
      row.origin || row.pin ? { origin: row.origin ?? null, pin: row.pin ?? null } : undefined;
    const resolved = resolveStoredEndpoint(inviteEndpoint, fallbackEndpoint);
    if (existing) {
      assertDeviceOwnerCompatible(existing.owner_id, inviteOwner);
      await tx.query(
        resolved.update
          ? `UPDATE ${tables.devices} SET name = $1, token_hash = $2, pair_hash = $3, last_verified_origin = $4, last_verified_pin = $5 WHERE id = $6`
          : `UPDATE ${tables.devices} SET name = $1, token_hash = $2, pair_hash = $3 WHERE id = $4`,
        resolved.update
          ? [trimmedName, tokenHash, codeHash, resolved.origin, resolved.pin, id]
          : [trimmedName, tokenHash, codeHash, id],
      );
      return { hubId, ownerId: existing.owner_id ?? undefined, consoleUrl: inviteConsoleUrl };
    }

    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO ${tables.devices} (id, name, token_hash, pair_hash, owner_id, last_verified_origin, last_verified_pin)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [
        id,
        trimmedName,
        tokenHash,
        codeHash,
        inviteOwner,
        resolved.update ? resolved.origin : null,
        resolved.update ? resolved.pin : null,
      ],
    );
    if (inserted.rows.length === 0) {
      throw new PierError('device_exists', '该设备已经配对，请先解除原配对。', 409);
    }
    return { hubId, ownerId: inviteOwner ?? undefined, consoleUrl: inviteConsoleUrl };
  });
}

export async function pgEnrollDevice(
  runner: PgRunner,
  tables: PostgresTableNames,
  hubId: string,
  id: string,
  name: string,
  token: string,
  ownerId?: string,
  endpoint?: VerifiedDeviceEndpoint,
): Promise<{ hubId: string; ownerId?: string; enrolledOwner?: string }> {
  const { trimmedName, owner } = validateEnrollInput(id, hubId, name, ownerId);
  const tokenHash = digestSecret(token);
  const resolved = resolveStoredEndpoint(endpoint);
  const enrolledOwner = await runner.transaction(async (tx) => {
    const existing = (
      await tx.query<{ owner_id: string | null }>(
        `SELECT owner_id FROM ${tables.devices} WHERE id = $1 FOR UPDATE`,
        [id],
      )
    ).rows[0];
    if (existing) {
      assertDeviceOwnerCompatible(existing.owner_id, owner);
      await tx.query(
        resolved.update
          ? `UPDATE ${tables.devices} SET name = $1, token_hash = $2, pair_hash = NULL, last_verified_origin = $3, last_verified_pin = $4 WHERE id = $5`
          : `UPDATE ${tables.devices} SET name = $1, token_hash = $2, pair_hash = NULL WHERE id = $3`,
        resolved.update
          ? [trimmedName, tokenHash, resolved.origin, resolved.pin, id]
          : [trimmedName, tokenHash, id],
      );
      return existing.owner_id ?? undefined;
    }
    await tx.query(
      `INSERT INTO ${tables.devices} (id, name, token_hash, pair_hash, owner_id, last_verified_origin, last_verified_pin)
       VALUES ($1, $2, $3, NULL, $4, $5, $6)`,
      [
        id,
        trimmedName,
        tokenHash,
        owner,
        resolved.update ? resolved.origin : null,
        resolved.update ? resolved.pin : null,
      ],
    );
    return owner ?? undefined;
  });
  return { hubId, ...(owner && { ownerId: owner }), enrolledOwner };
}
