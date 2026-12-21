import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isProcessAlive, readLiveDaemonPid } from '../apps/daemon/src/daemon-control.ts';
import { openLocalPier } from '../packages/sdk/src/local.ts';

const run = promisify(execFile);
const entry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const unix = { skip: process.platform === 'win32', timeout: 60_000 };

async function until(probe: () => boolean | Promise<boolean>, label: string, timeout = 10_000) {
  const limit = Date.now() + timeout;
  while (!(await probe())) {
    if (Date.now() >= limit) assert.fail('Timed out waiting for ' + label);
    await delay(25);
  }
}

test(
  'runtime-broker forwards setPermissionMode across daemon restart and enforces maxPermissionMode lock',
  unix,
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-perm-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const logFile = join(root, 'perm-calls.jsonl');
    const modPath = join(root, 'perm-broker-runtime.mjs');
    const nativeOnlyPath = join(root, 'native-only-runtime.mjs');

    await writeFile(
      modPath,
      `import { appendFileSync } from 'node:fs';
const root = ${JSON.stringify(root)};
const logFile = ${JSON.stringify(logFile)};
const modes = [
  { id: 'read-only', label: 'Read Only', description: 'Read only' },
  { id: 'default', label: 'Default', description: 'Ask approval', isDefault: true },
  { id: 'accept-edits', label: 'Accept Edits', description: 'Auto accept edits' },
  { id: 'full-access', label: 'Full Access', description: 'Auto approve all', requiresConfirmation: true },
];
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'perm-broker',
  label: 'Permission Broker Fixture',
  create() {
    let observer;
    const sessions = new Map([
      [
        'wait-1',
        {
          nativeId: 'wait-1',
          cwd: root,
          title: 'Waiting approval broker session',
          updatedAt: new Date().toISOString(),
          mode: 'default',
          pending: true,
        },
      ],
    ]);
    return {
      source: root,
      adapter: {
        agent: 'perm-broker',
        async permissionModes() {
          return modes;
        },
        async setPermissionMode(nativeId, mode) {
          const item = sessions.get(nativeId);
          if (!item) throw new Error('missing');
          item.mode = mode;
          if (mode === 'full-access') item.pending = false;
          item.updatedAt = new Date().toISOString();
          appendFileSync(logFile, JSON.stringify({ nativeId, mode }) + '\\n');
          observer?.({ nativeId, scope: 'session' });
          return { permissionMode: mode };
        },
        async observe(listener) {
          observer = listener;
          return () => { observer = undefined; };
        },
        async list() {
          return [...sessions.values()].map((s) => ({
            nativeId: s.nativeId,
            cwd: s.cwd,
            title: s.title,
            updatedAt: s.updatedAt,
            activity: { state: s.pending ? 'waiting-approval' : 'running' },
          }));
        },
        async lookup(nativeId) {
          const s = sessions.get(nativeId);
          if (!s) throw new Error('missing');
          return {
            nativeId: s.nativeId,
            cwd: s.cwd,
            title: s.title,
            updatedAt: s.updatedAt,
            activity: { state: s.pending ? 'waiting-approval' : 'running' },
          };
        },
        async read(nativeId) {
          const s = sessions.get(nativeId);
          if (!s) throw new Error('missing');
          return {
            session: {
              nativeId: s.nativeId,
              cwd: s.cwd,
              title: s.title,
              updatedAt: s.updatedAt,
              activity: { state: s.pending ? 'waiting-approval' : 'running' },
            },
            access: s.pending
              ? { mode: 'read-only', reason: 'Waiting for native approval' }
              : { mode: 'reply' },
            canReview: s.pending,
            messages: [],
            replySelection: { permissionMode: s.mode },
            ...(s.pending
              ? {
                  approvals: [
                    {
                      key: 'appr-broker-1',
                      title: 'Run command',
                      description: 'npm test',
                      choices: ['accept', 'always', 'decline'],
                    },
                  ],
                }
              : {}),
          };
        },
        async create(cwd, _text, _images, settings) {
          const id = 'locked-' + sessions.size;
          sessions.set(id, {
            nativeId: id,
            cwd,
            title: 'Locked session',
            updatedAt: new Date().toISOString(),
            mode: settings?.permissionMode ?? 'read-only',
            pending: false,
          });
          return { nativeId: id };
        },
        async send(nativeId) {
          return { nativeId };
        },
      },
    };
  },
};`,
    );

    await writeFile(
      nativeOnlyPath,
      `const root = ${JSON.stringify(root)};
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'native-only',
  label: 'Native Managed Fixture',
  create() {
    const session = {
      nativeId: 'native-1',
      cwd: root,
      title: 'Native managed session',
      updatedAt: new Date().toISOString(),
      activity: { state: 'waiting-approval' },
    };
    return {
      source: root,
      adapter: {
        agent: 'native-only',
        async permissionModes() { return []; },
        async list() { return [session]; },
        async lookup() { return session; },
        async read() {
          return { session, access: { mode: 'read-only', reason: 'managed' }, messages: [] };
        },
        async send(id) { return { nativeId: id }; },
      },
    };
  },
};`,
    );

    await writeFile(
      join(state, 'runtimes.json'),
      JSON.stringify([{ module: modPath }, { module: nativeOnlyPath }]),
    );
    const srv = createServer().listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const port = (srv.address() as { port: number }).port;
    srv.close();
    await once(srv, 'close');

    const env = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
      PIER_PORT: String(port),
      PIER_PROJECTS: JSON.stringify([root]),
      PIER_LOG_LEVEL: 'info',
    };
    const pidFile = join(state, 'runtime-broker.pid');
    const cli = async (...args: string[]) =>
      JSON.parse((await run(process.execPath, [entry, ...args], { env, timeout: 25_000 })).stdout);
    const readCalls = (): Array<{ nativeId: string; mode: string }> =>
      existsSync(logFile)
        ? readFileSync(logFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { nativeId: string; mode: string })
        : [];

    t.after(async () => {
      try {
        const pid = readLiveDaemonPid(state);
        if (pid) {
          process.kill(pid, 'SIGTERM');
          await until(() => !isProcessAlive(pid), 'daemon exit');
        }
        if (existsSync(pidFile)) {
          const brokerPid = Number(readFileSync(pidFile, 'utf8'));
          if (isProcessAlive(brokerPid)) {
            process.kill(brokerPid, 'SIGTERM');
            await until(() => !isProcessAlive(brokerPid), 'broker exit');
          }
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    await cli('connect');
    const client = openLocalPier(env);
    const listed = await client.list();
    const waitSession = listed.sessions.find((s) => s.agent === 'perm-broker')!;
    const nativeOnly = listed.sessions.find((s) => s.agent === 'native-only')!;
    assert.ok(waitSession && nativeOnly);

    // 1. Live hot-switch to full-access penetrates the detached runtime-broker and clears approvals.
    const before = await client.read(waitSession.id);
    assert.equal(before.session.activity.state, 'waiting-approval');
    assert.equal(before.approvals?.length, 1);

    const switched = await client.setSessionPermissionMode(waitSession.id, 'full-access');
    assert.deepEqual(switched, { permissionMode: 'full-access' });
    const afterFull = await client.read(waitSession.id);
    assert.equal(afterFull.replySelection?.permissionMode, 'full-access');
    assert.equal(afterFull.approvals?.length ?? 0, 0);
    assert.equal(afterFull.session.activity.state, 'running');

    // 2. Restart daemon while broker stays alive: capability survives re-attach & mode downgrades cleanly.
    const brokerBefore = (await cli('runtime', 'status')).pid;
    await cli('connect', '--restart');
    assert.equal((await cli('runtime', 'status')).pid, brokerBefore);
    assert.equal((await client.read(waitSession.id)).replySelection?.permissionMode, 'full-access');

    const downgraded = await client.setSessionPermissionMode(waitSession.id, 'accept-edits');
    assert.deepEqual(downgraded, { permissionMode: 'accept-edits' });
    assert.equal(
      (await client.read(waitSession.id)).replySelection?.permissionMode,
      'accept-edits',
    );

    // 3. Read-only maxPermissionMode ceiling blocks escalation at the daemon before touching the broker.
    const created = await client.create(
      'perm-broker',
      root,
      'Create read-only locked session',
      crypto.randomUUID(),
      { maxPermissionMode: 'read-only', settings: { permissionMode: 'read-only' } },
    );
    assert.ok(created.sessionId);
    const lockedModes = await client.sessionPermissionModes(created.sessionId);
    assert.deepEqual(
      lockedModes.map((m) => m.id),
      ['read-only'],
    );
    const callsBeforeBlocked = readCalls().length;
    await assert.rejects(client.setSessionPermissionMode(created.sessionId, 'full-access'), {
      code: 'permission_locked',
      status: 403,
    });
    assert.equal(readCalls().length, callsBeforeBlocked);

    const allowedLocked = await client.setSessionPermissionMode(created.sessionId, 'read-only');
    assert.deepEqual(allowedLocked, { permissionMode: 'read-only' });

    // 4. Native-managed broker source (empty modes, no setter) rejects honestly with 409.
    assert.deepEqual(await client.sessionPermissionModes(nativeOnly.id), []);
    await assert.rejects(client.setSessionPermissionMode(nativeOnly.id, 'full-access'), {
      code: 'permission_mode_unavailable',
      status: 409,
    });

    assert.deepEqual(readCalls(), [
      { nativeId: 'wait-1', mode: 'full-access' },
      { nativeId: 'wait-1', mode: 'accept-edits' },
      { nativeId: created.nativeId, mode: 'read-only' },
    ]);
  },
);
