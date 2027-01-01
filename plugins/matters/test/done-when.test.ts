import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import {
  applyDoneWhenUpdates,
  doneWhenLimits,
  formatDoneWhenCallbackField,
  formatDoneWhenEnvelopeLine,
  mergeDoneWhenOnUpdate,
  normalizeDoneWhenInput,
  parseCliDoneWhenCheck,
  summarizeDoneWhen,
} from '../src/done-when.ts';
import { formatMatterCallbackEnvelope, formatMatterEnvelope } from '../src/model.ts';
import { MattersStore, mattersDatabase } from '../src/store.ts';
import { PostgresMattersStore } from '../src/store-postgres.ts';
import type { MattersStoreLike } from '../src/store-types.ts';
import { matterTools } from '../src/tools.ts';

function makePgliteContext(db: PGlite, schema: string): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await db.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    query: exec.query.bind(exec),
    transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return db.transaction((pgTx) =>
        fn({
          async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await pgTx.query<TRow>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async ping() {
      await db.query('SELECT 1');
      return true;
    },
  };
}

test('done-when normalization, validation, partial checkoff, and envelope formatting', () => {
  const now = '2026-12-23T12:00:00.000Z';
  const normalized = normalizeDoneWhenInput(['Unit tests pass', 'Narrow screen clean'], now);
  assert.ok(normalized);
  assert.equal(normalized.length, 2);
  assert.deepEqual(
    normalized.map((i) => ({ id: i.id, text: i.text, status: i.status })),
    [
      { id: 'dw-1', text: 'Unit tests pass', status: 'pending' },
      { id: 'dw-2', text: 'Narrow screen clean', status: 'pending' },
    ],
  );

  // Bounds validation
  assert.throws(
    () =>
      normalizeDoneWhenInput(
        Array.from({ length: doneWhenLimits.maxItems + 1 }, (_, i) => `item-${i}`),
      ),
    { code: 'invalid_request' },
  );
  assert.throws(() => normalizeDoneWhenInput(['   ']), { code: 'invalid_request' });
  assert.throws(() => normalizeDoneWhenInput(['x'.repeat(doneWhenLimits.maxTextChars + 1)]), {
    code: 'invalid_request',
  });
  assert.throws(
    () =>
      normalizeDoneWhenInput([
        { id: 'dup', text: 'First' },
        { id: 'dup', text: 'Second' },
      ]),
    { code: 'invalid_request' },
  );

  // Per-item checkoff updates & evidence
  const later = '2026-12-23T12:05:00.000Z';
  const checked = applyDoneWhenUpdates(
    normalized,
    [{ id: 'dw-1', status: 'passed', evidence: 'pnpm test green' }],
    later,
  );
  assert.equal(checked.progressed, true);
  assert.equal(checked.items[0]?.status, 'passed');
  assert.equal(checked.items[0]?.evidence, 'pnpm test green');
  assert.equal(checked.items[0]?.updatedAt, later);
  assert.equal(checked.items[1]?.status, 'pending');

  // Unknown item id & conflicting full+partial update fail-closed
  assert.throws(() => applyDoneWhenUpdates(normalized, [{ id: 'dw-99', status: 'passed' }]), {
    code: 'invalid_request',
  });
  assert.throws(
    () => mergeDoneWhenOnUpdate(normalized, ['Replace'], [{ id: 'dw-1', status: 'passed' }]),
    { code: 'invalid_request' },
  );

  // CLI check parser
  assert.deepEqual(parseCliDoneWhenCheck('dw-1=passed::CI green'), {
    id: 'dw-1',
    status: 'passed',
    evidence: 'CI green',
  });
  assert.deepEqual(parseCliDoneWhenCheck('dw-2=skipped'), {
    id: 'dw-2',
    status: 'skipped',
  });
  assert.throws(() => parseCliDoneWhenCheck('dw-1=bogus'), { code: 'invalid_request' });
  assert.throws(() => parseCliDoneWhenCheck('badformat'), { code: 'invalid_request' });

  // Summary & envelope formatting
  assert.deepEqual(summarizeDoneWhen(checked.items), {
    total: 2,
    pending: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    resolved: 1,
  });
  const envLine = formatDoneWhenEnvelopeLine(checked.items);
  assert.ok(envLine?.includes('[dw-1] Unit tests pass'));
  const matterEnv = formatMatterEnvelope('Do work', {
    matterId: 'm1',
    matterTitle: 'Demo',
    role: 'member',
    goal: 'Ship it',
    doneWhen: checked.items,
    hasMcp: true,
  });
  assert.match(matterEnv, /done_when=\[dw-1\] Unit tests pass; \[dw-2\] Narrow screen clean/);

  const cbField = formatDoneWhenCallbackField(checked.items);
  assert.ok(cbField?.includes('1/2 passed'));
  assert.ok(cbField?.includes('dw-2:Narrow screen clean'));
  const cbText = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-1',
      childSessionId: 'child-1',
      childTitle: 'Worker',
      matterId: 'm1',
      matterTitle: 'Demo',
      goal: 'Ship it',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 5,
      digest: 'Finished draft',
      doneWhen: checked.items,
    },
  ]);
  assert.match(cbText, /doneWhen=/);
  assert.match(cbText, /待核销 doneWhen：1 项/);
  const footerLine = cbText.split('</pier-matter-events>')[1]!.trim();
  assert.equal(footerLine.includes('\n'), false);
  assert.ok(footerLine.length <= 100);
});

async function runSymmetricWatchdogDoneWhenContract(
  label: string,
  create: () => Promise<{ store: MattersStoreLike; close: () => Promise<void> }>,
) {
  const { store, close } = await create();
  try {
    // 1. Matter policy defaultStallTimeoutMs & stallEscalationAlerts CRUD
    const matter = await store.createMatter({
      title: `Watchdog Contract (${label})`,
      policy: {
        defaultStallTimeoutMs: 600_000,
        stallEscalationAlerts: 3,
      },
    });
    assert.equal(matter.policy.defaultStallTimeoutMs, 600_000);
    assert.equal(matter.policy.stallEscalationAlerts, 3);

    const updatedMatter = await store.updateMatter(matter.id, {
      policy: { defaultStallTimeoutMs: 1_200_000, stallEscalationAlerts: 2 },
    });
    assert.equal(updatedMatter.policy.defaultStallTimeoutMs, 1_200_000);
    assert.equal(updatedMatter.policy.stallEscalationAlerts, 2);

    // 2. Delegation with doneWhen + stallTimeoutMs override
    const del = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-1',
      goal: 'Ship watchdog and checklist',
      doneWhen: ['Tests green', 'Mobile 390px clean'],
      stallTimeoutMs: 300_000,
    });
    assert.equal(del.stallTimeoutMs, 300_000);
    assert.equal(del.doneWhen?.length, 2);
    assert.equal(del.doneWhen?.[0]?.id, 'dw-1');
    assert.equal(del.doneWhen?.[0]?.status, 'pending');
    assert.equal(del.stallWatchdog?.alertCount, 0);
    assert.ok(del.stallWatchdog?.lastProgressAt);

    // 3. Explicit 0 disables delegation watchdog even though matter has default
    const disabledDel = await store.updateDelegation(del.id, { stallTimeoutMs: 0 });
    assert.equal(disabledDel.stallTimeoutMs, 0);

    // 4. Passing null clears override back to inherit matter default
    const inheritedDel = await store.updateDelegation(del.id, { stallTimeoutMs: null });
    assert.equal(inheritedDel.stallTimeoutMs, undefined);

    // 5. Partial doneWhenUpdates with evidence
    const checkedDel = await store.updateDelegation(del.id, {
      doneWhenUpdates: [{ id: 'dw-1', status: 'passed', evidence: 'unit + pg tests passed' }],
    });
    assert.equal(checkedDel.doneWhen?.[0]?.status, 'passed');
    assert.equal(checkedDel.doneWhen?.[0]?.evidence, 'unit + pg tests passed');
    assert.equal(checkedDel.doneWhen?.[1]?.status, 'pending');
    assert.equal(checkedDel.stallWatchdog?.lastProgressKind, 'checklist');

    // 6. Fail-closed on invalid item id
    await assert.rejects(
      async () =>
        store.updateDelegation(del.id, {
          doneWhenUpdates: [{ id: 'missing-id', status: 'passed' }],
        }),
      { code: 'invalid_request' },
    );

    // 7. Clear doneWhen with null
    const clearedDel = await store.updateDelegation(del.id, { doneWhen: null });
    assert.equal(clearedDel.doneWhen, undefined);

    // 8. Backward compatibility: delegation created without doneWhen or stallTimeoutMs
    const plainDel = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-2',
      goal: 'Legacy delegation',
    });
    assert.equal(plainDel.doneWhen, undefined);
    assert.equal(plainDel.stallTimeoutMs, undefined);

    // 9. Escalation resolution resets stallWatchdog alertCount
    const stalled = await store.transitionDelegation(plainDel.id, {
      expected: plainDel,
      status: 'needs-human',
      escalation: {
        reason: 'Stalled for 20m',
        options: ['Continue', 'Cancel'],
        raisedBy: 'system',
        raisedAt: new Date().toISOString(),
      },
      bumpEscalationRevision: true,
      stallWatchdog: {
        lastProgressAt: '2026-12-23T10:00:00.000Z',
        alertCount: 2,
        lastAlertAt: '2026-12-23T10:20:00.000Z',
        dedupeKey: '2026-12-23T10:00:00.000Z:2',
      },
    });
    assert.ok(stalled);
    assert.equal(stalled.stallWatchdog?.alertCount, 2);
    const reqId = '11111111-1111-4111-8111-111111111111';
    const claim = await store.claimEscalationResolution(stalled.id, {
      escalationRevision: stalled.escalationRevision,
      optionIndex: 0,
      target: 'child',
      requestId: reqId,
    });
    assert.equal(claim.kind, 'claimed');
    const settled = await store.completeEscalationResolution(stalled.id, {
      escalationRevision: stalled.escalationRevision,
      optionIndex: 0,
      target: 'child',
      requestId: reqId,
      optionText: 'Continue',
    });
    assert.equal(settled.delegation.status, 'active');
    assert.equal(settled.delegation.stallWatchdog?.alertCount, 0);
    assert.equal(settled.delegation.stallWatchdog?.lastProgressKind, 'resumed');
  } finally {
    await close();
  }
}

test('SQLite and PostgreSQL (PGlite) stores symmetrically persist doneWhen and stallWatchdog', async () => {
  await runSymmetricWatchdogDoneWhenContract('sqlite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-wd-sqlite-'));
    const store = new MattersStore(dir);
    return {
      store,
      close: async () => {
        store.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  });

  await runSymmetricWatchdogDoneWhenContract('postgres', async () => {
    const pg = new PGlite();
    const ctx = makePgliteContext(pg, 'matters_wd_test');
    const store = new PostgresMattersStore(ctx);
    await store.init();
    return {
      store,
      close: async () => {
        await store.close();
        await pg.close();
      },
    };
  });
});

test('SQLite pre-existing database without watchdog/done_when columns upgrades cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-wd-upgrade-'));
  try {
    const db = new DatabaseSync(join(dir, mattersDatabase));
    db.exec(`
      CREATE TABLE matters (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        default_max_auto_rounds INTEGER NOT NULL DEFAULT 20,
        auto_wake_supervisors INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE matter_delegations (
        id TEXT PRIMARY KEY,
        matter_id TEXT NOT NULL,
        supervisor_session_id TEXT NOT NULL,
        child_session_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        acceptance_criteria TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        auto_rounds INTEGER NOT NULL DEFAULT 0,
        max_auto_rounds INTEGER NOT NULL DEFAULT 20,
        last_child_activity TEXT,
        last_summary TEXT,
        escalation_json TEXT,
        pending_callback INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      INSERT INTO matters(id, title, created_at, updated_at)
      VALUES ('m-legacy', 'Legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO matter_delegations(id, matter_id, supervisor_session_id, child_session_id, goal, created_at, updated_at)
      VALUES ('d-legacy', 'm-legacy', 'sup', 'child', 'Old task', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    db.close();

    const store = new MattersStore(dir);
    try {
      const m = store.requireMatter('m-legacy');
      assert.equal(m.policy.defaultStallTimeoutMs, undefined);
      const d = store.requireDelegation('d-legacy');
      assert.equal(d.doneWhen, undefined);
      assert.equal(d.stallTimeoutMs, undefined);
      const updated = store.updateDelegation('d-legacy', {
        doneWhen: ['Retroactive item'],
        stallTimeoutMs: 600_000,
      });
      assert.equal(updated.doneWhen?.[0]?.text, 'Retroactive item');
      assert.equal(updated.stallTimeoutMs, 600_000);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MCP tool list includes progress review and exposes doneWhen + stallTimeoutMs parameters', () => {
  assert.equal(matterTools.length, 37);
  assert.equal(matterTools.find((t) => t.name === 'matter_progress')?.access, 'read');
  assert.equal(matterTools.find((t) => t.name === 'matter_distill_submit')?.access, 'read-write');
  const dispatch = matterTools.find((t) => t.name === 'matter_dispatch');
  const delegate = matterTools.find((t) => t.name === 'matter_delegate');
  const update = matterTools.find((t) => t.name === 'matter_update');
  const dispatchProps =
    (dispatch?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
  const delegateProps =
    (delegate?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
  const updatePolicyProps =
    (update?.inputSchema as { properties?: { policy?: { properties?: Record<string, unknown> } } })
      ?.properties?.policy?.properties ?? {};
  assert.ok('doneWhen' in dispatchProps);
  assert.ok('stallTimeoutMs' in dispatchProps);
  assert.ok('doneWhen' in delegateProps);
  assert.ok('doneWhenUpdates' in delegateProps);
  assert.ok('stallTimeoutMs' in delegateProps);
  assert.ok('defaultStallTimeoutMs' in updatePolicyProps);
  assert.ok('stallEscalationAlerts' in updatePolicyProps);
});
