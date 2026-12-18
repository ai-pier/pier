import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { PierPluginServerHost } from '../../../packages/core/src/runtime.ts';
import type { Session } from '../../../packages/core/src/index.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { MattersStore, mattersDatabase } from '../src/store.ts';

async function freshDir(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-auto-callback-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('autoCallback defaults to true, persists false, and reopens correctly', async (t) => {
  const dir = await freshDir(t);
  const store = new MattersStore(dir);
  const matter = store.createMatter({ title: 'Auto callback semantics' });
  const def = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'lead-1',
    childSessionId: 'child-1',
    goal: 'Default should callback',
  });
  assert.equal(def.autoCallback, true);
  const obs = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'lead-1',
    childSessionId: 'child-2',
    goal: 'Observe only',
    autoCallback: false,
  });
  assert.equal(obs.autoCallback, false);
  store.close();

  const reopened = new MattersStore(dir);
  const rows = reopened.listDelegations({ matterId: matter.id });
  const byChild = new Map(rows.map((d) => [d.childSessionId, d]));
  assert.equal(byChild.get('child-1')?.autoCallback, true);
  assert.equal(byChild.get('child-2')?.autoCallback, false);
  reopened.close();
});

test('flipping a delegation to observe-only clears an armed pending callback', async (t) => {
  const dir = await freshDir(t);
  const store = new MattersStore(dir);
  const matter = store.createMatter({ title: 'Pending clear' });
  const def = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'lead-1',
    childSessionId: 'child-1',
    goal: 'Will be muted',
  });
  const id = def.id;
  store.close();

  const raw = new DatabaseSync(join(dir, mattersDatabase));
  raw.prepare('UPDATE matter_delegations SET pending_callback = 1 WHERE id = ?').run(id);
  raw.close();

  const reopened = new MattersStore(dir);
  const updated = reopened.updateDelegation(id, { autoCallback: false });
  assert.equal(updated.autoCallback, false);
  assert.equal(updated.pendingCallback, false);
  reopened.close();
});

test('legacy SQLite database without auto_callback upgrades with default true and stays idempotent', async (t) => {
  const dir = await freshDir(t);
  const store = new MattersStore(dir);
  const matter = store.createMatter({ title: 'Legacy db' });
  const def = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'lead-old',
    childSessionId: 'child-old',
    goal: 'Created before auto_callback existed',
  });
  store.close();

  // Simulate a pre-003 database by removing the newer column.
  const raw = new DatabaseSync(join(dir, mattersDatabase));
  raw.exec('ALTER TABLE matter_delegations DROP COLUMN auto_callback');
  const cols = raw.prepare("PRAGMA table_info('matter_delegations')").all() as Array<{
    name: string;
  }>;
  assert.equal(
    cols.some((c) => c.name === 'auto_callback'),
    false,
  );
  raw.close();

  const upgraded = new MattersStore(dir);
  const legacy = upgraded.getDelegation(def.id);
  assert.ok(legacy);
  assert.equal(legacy.autoCallback, true);
  // Reopening runs the idempotent migration path again without error.
  upgraded.close();
  const again = new MattersStore(dir);
  assert.equal(again.getDelegation(def.id)?.autoCallback, true);
  again.close();
});

test('flush never delivers a stale armed callback for observe-only delegations, but delivers auto ones', async (t) => {
  const dir = await freshDir(t);
  const store = new MattersStore(dir);
  const matter = store.createMatter({ title: 'Flush guard' });
  const obs = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup-flush',
    childSessionId: 'child-obs',
    goal: 'Observe only',
    autoCallback: false,
  });
  const auto = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup-flush',
    childSessionId: 'child-auto',
    goal: 'Auto callback',
  });
  // Simulate a legacy/Direct row that still carries an armed pending flag.
  const raw = new DatabaseSync(join(dir, mattersDatabase));
  raw.prepare('UPDATE matter_delegations SET pending_callback = 1').run();
  raw.close();

  const now = new Date().toISOString();
  const sessions: Session[] = [
    {
      id: 'sup-flush',
      nativeId: 'sup-flush',
      agent: 'codex',
      cwd: dir,
      title: 'Supervisor',
      updatedAt: now,
      activity: { state: 'idle' },
    },
    {
      id: 'child-obs',
      nativeId: 'child-obs',
      agent: 'codex',
      cwd: dir,
      title: 'Observe Child',
      updatedAt: now,
      activity: { state: 'idle' },
    },
    {
      id: 'child-auto',
      nativeId: 'child-auto',
      agent: 'codex',
      cwd: dir,
      title: 'Auto Child',
      updatedAt: now,
      activity: { state: 'idle' },
    },
  ];
  let sendCalls = 0;
  const host = {
    listSessions: async () => ({ sessions, revision: 1 }),
    readSession: async (sessionId: string) => ({
      session: sessions.find((s) => s.id === sessionId)!,
      access: { mode: 'reply' as const },
      messages: [{ id: 'm1', role: 'assistant' as const, text: `Digest ${sessionId}`, at: now }],
    }),
    sendSystemMessage: async (_id: string, text: string, requestId: string) => {
      sendCalls += 1;
      return { requestId, status: 'completed' as const, nativeId: 'sup-flush' };
    },
    notifyWorkspaceChange() {},
    emitPluginEvent() {},
    log() {},
  } as unknown as PierPluginServerHost;

  const engine = new RecursiveDelegationEngine(store, host, { coalesceMs: 1 });
  t.after(async () => {
    engine.close();
    store.close();
  });

  await engine.flushSupervisor('sup-flush');
  assert.equal(sendCalls, 1, 'only the auto delegation should be delivered');
  assert.equal(store.getDelegation(obs.id)?.pendingCallback, false, 'observe flag must be cleared');
  assert.equal(store.getDelegation(obs.id)?.autoCallback, false);
  assert.equal(store.getDelegation(auto.id)?.autoCallback, true);
});
