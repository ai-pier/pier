import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Adapter, NativeChange, NativeSession } from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import {
  createHubStorage,
  createPierHub,
  type CreatePierHubOptions,
} from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  createMattersPlugin,
  MattersClient,
  MattersStore,
  PostgresMattersStore,
  type MattersStoreLike,
} from '../plugins/matters/src/index.ts';
import type { CallbackBatch } from '../plugins/matters/src/callback-state.ts';

type Database = CreatePierHubOptions['database'];
type Cut = 'before-journal' | 'after-ack';
const coalesceMs = 15;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function start(dir: string, database: Database, cut?: Cut) {
  const sessions = new Map<string, NativeSession>();
  for (const nativeId of ['parent', 'next', 'first', 'second', 'paused']) {
    sessions.set(nativeId, {
      nativeId,
      title: nativeId,
      cwd: dir,
      updatedAt: '2026-01-01T00:00:00.000Z',
      activity: { state: 'idle' },
    });
  }
  const writes: { id: string; target: string; text: string }[] = [];
  const lookups: { key: string; state: string }[] = [];
  const attempts: string[] = [];
  const observed: string[] = [];
  const errors: string[] = [];
  const woken = barrier();
  let notify: ((change: NativeChange) => void) | undefined;
  let currentTurn = barrier();
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      // Inside the real host's pre-dispatch authorization, before its journal claim.
      if (cut === 'before-journal' && id === 'parent' && attempts.length) process.exit(61);
      const session = sessions.get(id);
      assert.ok(session);
      return session;
    },
    async read(id) {
      const session = sessions.get(id);
      assert.ok(session);
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send(nativeId, text, _images, _settings, context) {
      assert.ok(context);
      writes.push({ id: context.requestId, target: nativeId, text });
      return { nativeId, turnId: cut ? 'first-review' : 'second-review' };
    },
    async observe(listener) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
  };
  const matters = createMattersPlugin({ coalesceMs });
  // Observe the bound host methods, keeping its sender, journal and event subscription intact.
  const plugin: PierPlugin = {
    ...matters,
    server(host) {
      return matters.server!({
        ...host,
        async readOperation(key) {
          const op = await host.readOperation(key);
          lookups.push({ key, state: op?.state ?? 'absent' });
          return op;
        },
        async sendSystemMessage(target, text, key) {
          attempts.push(key);
          if (cut) await writeFile(join(dir, 'operation'), key);
          const receipt = await host.sendSystemMessage(target, text, key);
          if (cut === 'after-ack') process.exit(62);
          return receipt;
        },
        onEvent(listener) {
          return host.onEvent(async (event, meta) => {
            await listener(event, meta);
            if (event.type === 'turn.completed' && event.turnId) {
              observed.push(event.turnId);
              currentTurn.resolve();
            }
          });
        },
        log(level, name, fields) {
          if (name === 'pier.matters.supervisor_woken') woken.resolve();
          if (level === 'error' || level === 'warn') errors.push(name);
          host.log(level, name, fields);
        },
      });
    },
  };
  const options = { stateDir: dir, name: 'callback-test', env: {} };
  const storage = createHubStorage({ ...options, database });
  // Inject each native terminal between real collector passes. A transition
  // arriving inside a PG publish/delete pair can be consumed before publication.
  const initialScan = barrier();
  let scan = initialScan;
  async function collect<T>(fn: () => Promise<T>) {
    const pass = (scan = barrier());
    try {
      return await storage.events.withCollectorLock(fn);
    } finally {
      pass.resolve();
      initialScan.resolve();
    }
  }
  const events = new Proxy(storage.events, {
    get(target, key) {
      return key === 'withCollectorLock' ? collect : target[key as keyof typeof target];
    },
  });
  const hub = await createPierHub({
    ...options,
    storage: { ...storage, events },
    bindings: [{ adapter, source: dir }],
    plugins: [plugin],
  });
  const baseUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: hub.masterToken });
  const api = new MattersClient(client);
  const tool = (name: string, input: Record<string, unknown>) =>
    client.callPluginAgentTool(name, input, 'read-write');
  return {
    hub,
    client,
    api,
    tool,
    writes,
    attempts,
    lookups,
    observed,
    errors,
    woken,
    async complete(turnId: string) {
      await scan.promise;
      assert.ok(notify);
      currentTurn = barrier();
      notify({
        scope: 'messages',
        nativeId: 'parent',
        transition: { type: 'turn.completed', turnId },
      });
      await currentTurn.promise;
      assert.equal(observed.at(-1), turnId);
    },
    async ready(delegationId: string) {
      await tool('matter_escalate', { delegationId, toHuman: false, reason: 'Review result' });
    },
  };
}

async function interrupt(dir: string, database: Database, cut: Cut) {
  const f = await start(dir, database, cut);
  const sessions = (await f.client.list()).sessions;
  const id = (key: string) => sessions.find((s) => s.nativeId === key)!.id;
  const { id: matterId } = await f.api.createMatter({ title: 'Callback release' });
  for (const child of ['first', 'second', 'paused']) {
    await f.tool('matter_delegate', {
      matterId,
      goal: child,
      supervisorSessionId: id('parent'),
      childSessionId: id(child),
    });
  }
  const all = await f.api.listDelegations();
  await f.tool('matter_delegate', {
    delegationId: all.find((d) => d.goal === 'paused')!.id,
    status: 'paused-by-human',
  });
  await f.ready(all.find((d) => d.goal === 'first')!.id);
  await delay(3000);
  assert.fail('The callback did not reach ' + cut + ' ' + JSON.stringify(f.errors));
}

const actions = [
  'completed',
  'cancelled',
  'reassign',
  'done',
  'archived',
  'overlap',
  'after-ack',
] as const;
type Action = (typeof actions)[number];

async function verify(
  t: TestContext,
  entry: string,
  db: (dir: string) => Database,
  action: Action,
) {
  const dir = await mkdtemp(join(tmpdir(), 'callback-release-'));
  const cut = action === 'after-ack' ? 'after-ack' : 'before-journal';
  const child = spawnSync(process.execPath, [fileURLToPath(entry), '--cut', dir, cut], {
    encoding: 'utf8',
    timeout: 12000,
  });
  assert.equal(child.status, cut === 'after-ack' ? 62 : 61, child.stdout + child.stderr);
  const key = await readFile(join(dir, 'operation'), 'utf8');
  const database = db(dir);
  const f = await start(dir, database);
  t.after(async () => {
    await f.hub.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.deepEqual(f.lookups, [{ key, state: cut === 'after-ack' ? 'completed' : 'absent' }]);
  assert.equal(await f.hub.journal.hasOperation(key), cut === 'after-ack');
  const read = async (goal: string) => {
    const row = (await f.api.listDelegations()).find((d) => d.goal === goal);
    assert.ok(row);
    return row;
  };
  const a = await read('first');
  const b = await read('second');
  assert.equal(a.status, 'reviewing');
  assert.equal(a.pendingCallback, false);
  assert.equal(f.attempts.length, 0);
  if (cut === 'after-ack') {
    await f.complete('other-turn');
    assert.equal((await read('first')).status, 'reviewing');
    await f.complete('first-review');
    assert.equal((await read('first')).status, 'completed');
    assert.equal(f.attempts.length, 0);
    assert.deepEqual(f.errors, []);
    return;
  }
  assert.ok(a.lastSummary?.includes(key));
  const rejected = barrier();
  const release = barrier();
  const owner: MattersStoreLike = database
    ? PostgresMattersStore.prototype
    : MattersStore.prototype;
  const claim = owner.claimCallbacks;
  let blocked = 0;
  const owners: string[] = [];
  // Hold only the result of the real, committed claim. No store lock is retained.
  t.mock.method(
    owner,
    'claimCallbacks',
    async function (this: MattersStoreLike, batch: CallbackBatch) {
      owners.push(batch.supervisor);
      const result = await claim.call(this, batch);
      if (!result.length && batch.candidates.some((c) => c.delegation.id === b.id)) {
        blocked++;
        rejected.resolve();
        if (action === 'overlap') await release.promise;
      }
      return result;
    },
  );
  await f.ready(b.id);
  await rejected.promise;
  await setImmediate();
  assert.equal((await read('second')).pendingCallback, true);
  assert.equal(f.attempts.length, 0);
  if (action === 'completed') {
    await f.tool('matter_delegate', { delegationId: a.id, maxAutoRounds: 5 });
    await delay(coalesceMs * 4);
    assert.equal((await read('second')).pendingCallback, true);
    assert.deepEqual(owners, [a.supervisorSessionId]);
    assert.deepEqual(f.attempts, []);
  }
  const next = (await f.client.list()).sessions.find((s) => s.nativeId === 'next')!.id;
  if (action === 'done' || action === 'archived') {
    await f.tool('matter_session_note', { sessionId: a.childSessionId, workState: action });
  } else {
    const patch =
      action === 'reassign'
        ? { supervisorSessionId: next }
        : { status: action === 'overlap' ? 'completed' : action };
    await f.tool('matter_delegate', { delegationId: a.id, ...patch });
  }
  if (action === 'overlap') await delay(coalesceMs * 4);
  release.resolve();
  const after = await read('first');
  assert.equal(
    after.status,
    action === 'reassign' ? 'reviewing' : action === 'cancelled' ? 'cancelled' : 'completed',
  );
  if (action === 'reassign') assert.equal(after.supervisorSessionId, next);
  await Promise.race([f.woken.promise, delay(600)]);
  const second = await read('second');
  console.log({
    action,
    blocked,
    pending: second.pendingCallback,
    attempts: f.attempts.length,
    writes: f.writes.length,
    turnsBeforeWake: f.observed.length,
  });
  assert.equal(blocked, 1);
  assert.equal(f.observed.length, 0);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(owners, [a.supervisorSessionId, a.supervisorSessionId]);
  const [sent] = f.writes;
  assert.equal(sent.target, 'parent');
  assert.ok(sent.text.includes(b.id));
  assert.ok(!sent.text.includes(a.id));
  assert.notEqual(sent.id, key);
  assert.deepEqual(f.attempts, [sent.id]);
  assert.equal(second.pendingCallback, false);
  assert.equal(second.status, 'reviewing');
  const operation = await f.hub.journal.operation(sent.id);
  assert.equal(operation.sessionId, a.supervisorSessionId);
  assert.equal(operation.state, 'completed');
  assert.equal(operation.receipt?.turnId, 'second-review');
  await f.complete('first-review');
  assert.equal((await read('second')).status, 'reviewing');
  await f.complete('second-review');
  assert.equal((await read('second')).status, 'completed');
  assert.equal((await read('paused')).status, 'paused-by-human');
  assert.equal((await read('first')).status, after.status);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.attempts, [sent.id]);
  assert.deepEqual(f.errors, []);
}

export async function callbackReleaseTests(
  entry: string,
  db: (dir: string) => Database = () => undefined,
) {
  const [, , mode, dir, cut] = process.argv;
  if (mode === '--cut') {
    assert.ok(cut === 'before-journal' || cut === 'after-ack');
    await interrupt(dir, db(dir), cut);
    return;
  }
  for (const action of actions) {
    test('host callback release ' + action, { timeout: 20000 }, (t) =>
      verify(t, entry, db, action),
    );
  }
}
