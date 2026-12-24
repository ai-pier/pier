import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  PierError,
  type Adapter,
  type ExternalSessionOwnershipSnapshot,
  type NativeChange,
  type NativeDetail,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { ObserveScopeCache } from '../packages/core/src/observe-scope-cache.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SqliteSessionOwnershipStore } from '../apps/daemon/src/session-ownership-store.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

const execFileAsync = promisify(execFile);

interface LogRecord {
  level: 'debug' | 'info' | 'warn' | 'error';
  fields: Record<string, unknown>;
  msg: string;
}

function captureLog() {
  const entries: LogRecord[] = [];
  const push = (level: LogRecord['level']) => (fields: Record<string, unknown>, msg: string) => {
    entries.push({ level, fields, msg });
  };
  const logger = {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    fatal: push('error'),
    trace: push('debug'),
    child() {
      return this;
    },
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];
  return { entries, logger };
}

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, timeout: 15_000, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } },
  );
  return stdout.trim();
}

function makeSession(nativeId: string, cwd: string, title = nativeId): NativeSession {
  return {
    nativeId,
    title,
    cwd,
    updatedAt: '2026-12-24T00:00:00.000Z',
    activity: { state: 'idle' },
  };
}

test('NativeObserver backs off invisible and missing observed sessions without spamming warn source_subscription', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-observe-not-found-'));
  const store = new SqliteSessionOwnershipStore(dir);
  const events = new EventStore(dir);
  t.after(async () => {
    await store.close();
    events.close();
    await rm(dir, { recursive: true, force: true });
  });

  const storage = '/isolated/claude-home';
  const hiddenSession = makeSession('hidden-outside-root', '/outside/root', 'Outside Root');
  const claimedSession = makeSession('claimed-native-1', '/allowed/project', 'Claimed Session');
  const ownerSession = makeSession('owner-1', '/allowed/project', 'Owner');
  const known = new Map([
    [hiddenSession.nativeId, hiddenSession],
    [claimedSession.nativeId, claimedSession],
  ]);

  const locateCalls = new Map<string, number>();
  let emitNative: ((change: NativeChange) => void) | undefined;

  const nativeAdapter: Adapter = {
    agent: 'claude',
    nativeSessionRef: (nativeId) => ({ family: 'claude', storage, nativeId }),
    list: async () => [hiddenSession, claimedSession],
    async locate(nativeId) {
      locateCalls.set(nativeId, (locateCalls.get(nativeId) ?? 0) + 1);
      const found = known.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found;
    },
    async lookup(nativeId) {
      const found = known.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found;
    },
    read: async () => {
      throw new PierError('session_not_found', 'missing', 404);
    },
    send: async (nativeId) => ({ nativeId }),
    async observe(listener) {
      emitNative = listener;
      return () => {
        emitNative = undefined;
      };
    },
  };

  const ownerAdapter: Adapter = {
    agent: 'owner',
    list: async () => [ownerSession],
    async lookup(id) {
      if (id === ownerSession.nativeId) return ownerSession;
      throw new PierError('session_not_found', 'missing', 404);
    },
    read: async () => ({ session: ownerSession, access: { mode: 'reply' }, messages: [] }),
    send: async (id) => ({ nativeId: id }),
    externalSessionOwnership: async (): Promise<ExternalSessionOwnershipSnapshot> => ({
      revision: 'r1',
      claims: [
        {
          ref: { family: 'claude', storage, nativeId: claimedSession.nativeId },
          ownerNativeId: ownerSession.nativeId,
          evidenceVersion: 'v1',
        },
      ],
      reservations: [],
      coverage: [{ scope: { family: 'claude', storage }, state: 'complete' }],
    }),
  };

  const service = new PierService(
    [
      { adapter: nativeAdapter, source: storage },
      { adapter: ownerAdapter, source: '/isolated/owner' },
    ],
    ({ cwd }) => cwd.startsWith('/allowed/'),
    { ownership: store },
  );
  const { entries, logger } = captureLog();
  const observer = new NativeObserver(events, service, logger, 60_000);
  t.after(async () => {
    await observer.close();
    await service.close();
  });
  observer.start();
  await delay(30);

  // 1. Burst of 20 observe events for an outside-root (invisible) session must back off after 1 locate
  //    and log debug `pier.events.session_unavailable` instead of warn `pier.events.source_subscription`.
  for (let i = 0; i < 20; i += 1) {
    emitNative?.({ nativeId: hiddenSession.nativeId, scope: 'messages' });
  }
  await delay(40);
  for (let i = 0; i < 10; i += 1) {
    emitNative?.({ nativeId: hiddenSession.nativeId, scope: 'messages' });
  }
  await delay(40);

  assert.equal(locateCalls.get(hiddenSession.nativeId), 1);

  // 2. Burst of observe events for a pre-registered/missing requestId nativeId logs debug, never warn.
  const orphanRequestId = randomUUID();
  for (let i = 0; i < 10; i += 1) emitNative?.({ nativeId: orphanRequestId, scope: 'messages' });
  await delay(40);
  for (let i = 0; i < 10; i += 1) emitNative?.({ nativeId: orphanRequestId, scope: 'messages' });
  await delay(40);
  assert.equal(locateCalls.get(orphanRequestId), 1);

  const countLogs = (level: LogRecord['level'], msg: string, code: string) =>
    entries.filter((e) => e.level === level && e.msg === msg && e.fields.code === code);
  assert.equal(countLogs('warn', 'pier.events.source_subscription', 'session_not_found').length, 0);
  assert.ok(countLogs('debug', 'pier.events.session_unavailable', 'session_not_found').length >= 2);

  // 3. Genuine ownership conflict still logs warn pier.events.source_subscription with session context.
  emitNative?.({ nativeId: claimedSession.nativeId, scope: 'messages' });
  await delay(40);
  const ownedWarns = countLogs(
    'warn',
    'pier.events.source_subscription',
    'session_owned_elsewhere',
  );
  assert.equal(ownedWarns.length, 1);
  assert.equal(typeof ownedWarns[0]!.fields.session, 'string');
});

test('ObserveScopeCache stale in-flight failure never clobbers a freshly authorized session scope', async () => {
  const cache = new ObserveScopeCache();
  const id = 'claude.src.new-session';
  let rejectProbe!: (err: unknown) => void;
  const probe = new Promise<{ id: string; cwd: string; agent: 'claude' }>((_res, rej) => {
    rejectProbe = rej;
  });

  const errors: unknown[] = [];
  const delivered: NativeChange[] = [];

  // Early observe probe starts before create() finishes writing the session file.
  cache.dispatchChange({
    id,
    change: { nativeId: 'new-session', scope: 'messages' },
    generation: () => 1,
    isVisible: () => true,
    authorize: () => probe,
    onVisible: (_sid, change) => delivered.push(change),
    onError: (err) => errors.push(err),
  });

  // Concurrent create() finishes and authorizes the new session into the cache.
  assert.equal(cache.remember({ id, cwd: '/allowed/repo', agent: 'claude' }, 1), true);

  // Now the earlier in-flight probe fails with session_not_found.
  rejectProbe(new PierError('session_not_found', 'missing', 404));
  await delay(20);

  assert.equal(cache.lookup(id, 1)?.ok, true, 'fresh positive scope must stay intact');
  assert.equal(
    errors.length,
    0,
    'stale probe rejection must not fire onError after positive scope',
  );

  // Subsequent live event delivers immediately without being suppressed by failure backoff.
  cache.dispatchChange({
    id,
    change: { nativeId: 'new-session', scope: 'messages' },
    generation: () => 1,
    isVisible: () => true,
    authorize: async () => {
      throw new Error('should not re-authorize');
    },
    onVisible: (_sid, change) => delivered.push(change),
    onError: (err) => errors.push(err),
  });
  assert.equal(delivered.length, 1);
});

test('MattersClient.dispatchMatterSession, PierClient.create and createWorkspaceSession normalize transport failures', async () => {
  const mkFetchError =
    (cause?: unknown): typeof fetch =>
    async () => {
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown };
      if (cause !== undefined) err.cause = cause;
      throw err;
    };
  const codeErr = (code: string) => Object.assign(new Error(code), { code });

  const isClientError =
    (code: string, status: number, requestId?: string, causeCode?: string) => (err: unknown) =>
      err instanceof PierClientError &&
      err.code === code &&
      err.status === status &&
      (requestId === undefined || err.requestId === requestId) &&
      (causeCode === undefined ||
        (err.details as { causeCode?: string } | undefined)?.causeCode === causeCode);

  // 1. Headers timeout -> delivery_unknown (502) preserving requestId + causeCode.
  const reqId1 = randomUUID();
  const timeoutPier = new PierClient({
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    fetch: mkFetchError(codeErr('UND_ERR_HEADERS_TIMEOUT')),
  });
  const timeoutMatters = new MattersClient(timeoutPier);

  await assert.rejects(
    timeoutMatters.dispatchMatterSession({
      matterId: randomUUID(),
      goal: 'Goal',
      text: 'Do work',
      requestId: reqId1,
    }),
    isClientError('delivery_unknown', 502, reqId1, 'UND_ERR_HEADERS_TIMEOUT'),
  );
  await assert.rejects(
    timeoutPier.create('claude', '/tmp', 'hello', reqId1),
    isClientError('delivery_unknown', 502, reqId1, 'UND_ERR_HEADERS_TIMEOUT'),
  );
  await assert.rejects(
    timeoutPier.createWorkspaceSession({
      deviceId: 'dev-1',
      agent: 'claude',
      cwd: '/tmp',
      text: 'hello',
      requestId: reqId1,
    }),
    isClientError('delivery_unknown', 502, reqId1, 'UND_ERR_HEADERS_TIMEOUT'),
  );

  // 2. Pure pre-connect ECONNREFUSED -> local_daemon_unavailable (503).
  const reqId2 = randomUUID();
  const refusedMatters = new MattersClient(
    new PierClient({
      baseUrl: 'http://127.0.0.1:1',
      token: 't',
      fetch: mkFetchError(codeErr('ECONNREFUSED')),
    }),
  );
  await assert.rejects(
    refusedMatters.dispatchMatterSession({
      matterId: randomUUID(),
      goal: 'Goal',
      text: 'Do work',
      requestId: reqId2,
    }),
    isClientError('local_daemon_unavailable', 503, reqId2, 'ECONNREFUSED'),
  );

  // 3. Mixed AggregateError([ECONNREFUSED, ECONNRESET]) stays ambiguous delivery_unknown (502).
  const mixedMatters = new MattersClient(
    new PierClient({
      baseUrl: 'http://127.0.0.1:1',
      token: 't',
      fetch: mkFetchError(new AggregateError([codeErr('ECONNREFUSED'), codeErr('ECONNRESET')])),
    }),
  );
  await assert.rejects(
    mixedMatters.dispatchMatterSession({
      matterId: randomUUID(),
      goal: 'Goal',
      text: 'Do work',
      requestId: reqId2,
    }),
    isClientError('delivery_unknown', 502, reqId2, 'ECONNRESET'),
  );
});

test('local dispatch failure cleans worktree and leaves zero orphan delegations across a fresh daemon instance; CLI prints structured error details', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pier-dispatch-rollback-')));
  const stateDir = join(dir, 'state');
  const repo = join(dir, 'repo');
  const worktreeBase = join(dir, 'worktrees');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(repo, { recursive: true });
  await git(repo, 'init');
  await git(repo, 'checkout', '-b', 'main');
  await writeFile(join(repo, 'app.txt'), 'v1\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'init');

  let failNextCreate = false;
  const sessions = new Map<string, NativeDetail>();
  const makeAdapter = (): Adapter => ({
    agent: 'claude',
    supportsPierMcp: true,
    async permissionModes() {
      return [{ id: 'bypassPermissions', label: 'Full', description: 'full' }];
    },
    async list() {
      return [...sessions.values()].map((d) => d.session);
    },
    async lookup(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found.session;
    },
    async read(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return structuredClone(found);
    },
    async create(cwd, text, _images, settings) {
      if (failNextCreate) {
        failNextCreate = false;
        throw new PierError('create_failed', 'simulated create failure', 500);
      }
      const nativeId = randomUUID();
      sessions.set(nativeId, {
        session: {
          nativeId,
          cwd,
          title: 'Session',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' },
        messages: [{ id: randomUUID(), role: 'user', text }],
        replySelection: settings,
      });
      return { nativeId, turnId: randomUUID() };
    },
    async send(nativeId) {
      return { nativeId, turnId: randomUUID() };
    },
  });

  const boot = async () => {
    const journal = new SendJournal(stateDir);
    const service = new PierService([{ adapter: makeAdapter(), source: dir }], () => true);
    const app = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ worktreeBase })],
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return { app, journal, baseUrl };
  };

  let instance = await boot();
  t.after(async () => {
    await instance.app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const api = new PierClient({ baseUrl: instance.baseUrl, token: instance.journal.token });
  const matters = new MattersClient(api);
  const matter = await matters.createMatter({ title: 'Rollback Matter' });
  const lead = await api.create('claude', repo, 'Lead', randomUUID(), {
    settings: { permissionMode: 'bypassPermissions' },
    pluginData: { matters: { matterId: matter.id, role: 'coordinator' } },
  });

  // 1. Failing dispatch with --worktree create rolls back worktree and marks operation failed.
  failNextCreate = true;
  const failedRequestId = randomUUID();
  await assert.rejects(
    matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: lead.sessionId,
      agent: 'claude',
      cwd: repo,
      goal: 'Should fail cleanly',
      text: 'Do failing work',
      worktree: 'create',
      baseBranch: 'main',
      requestId: failedRequestId,
    }),
    { code: 'create_failed', status: 500 },
  );
  assert.deepEqual(await readdir(join(worktreeBase, 'repo')), []);
  assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
  const op = await api.operation(failedRequestId);
  assert.equal(op.state, 'failed');
  assert.equal((await matters.listDelegations({ matterId: matter.id })).length, 0);

  // 2. CLI surfaces structured worktree_git_failed `details` when git fails (e.g., bad baseBranch).
  const cliPort = new URL(instance.baseUrl).port;
  const cliEnv = { ...process.env, PIER_STATE_DIR: stateDir, HOME: dir, PIER_PORT: cliPort };
  await execFileAsync(
    process.execPath,
    [resolve('apps/daemon/src/cli.ts'), 'plugin', 'add', resolve('plugins/matters')],
    { env: cliEnv },
  );
  let cliStderr = '';
  try {
    await execFileAsync(
      process.execPath,
      [
        resolve('apps/daemon/src/cli.ts'),
        'matter',
        'dispatch',
        matter.id,
        '--supervisor',
        lead.sessionId!,
        '--agent',
        'claude',
        '--cwd',
        repo,
        '--goal',
        'Bad branch test',
        '--worktree',
        'create',
        '--base-branch',
        'nonexistent-branch-xyz',
      ],
      { env: cliEnv },
    );
    assert.fail('expected CLI dispatch with nonexistent base branch to fail');
  } catch (err) {
    cliStderr = String((err as { stderr?: string }).stderr ?? '');
  }
  const errorLine = cliStderr
    .trim()
    .split('\n')
    .find((line) => line.startsWith('{'));
  assert.ok(errorLine, `expected JSON error on stderr, got: ${cliStderr}`);
  const parsedErr = JSON.parse(errorLine) as {
    code?: string;
    details?: { command?: string; stderr?: string };
  };
  assert.equal(parsedErr.code, 'worktree_git_failed');
  assert.equal(parsedErr.details?.command, 'rev-parse');
  assert.ok(parsedErr.details?.stderr && parsedErr.details.stderr.length > 0);

  // 3. Brand-new daemon instance sees clean failed state and zero orphan delegations/pending created.
  await instance.app.close();
  instance = await boot();
  const freshApi = new PierClient({ baseUrl: instance.baseUrl, token: instance.journal.token });
  const freshMatters = new MattersClient(freshApi);
  assert.equal((await freshApi.operation(failedRequestId)).state, 'failed');
  assert.equal((await freshMatters.listDelegations({ matterId: matter.id })).length, 0);
  assert.deepEqual(instance.journal.listPendingSessionCreated(), []);
});

test('remote matter dispatch persists sessionCreated before RPC so reconciliation binds delegation after restart', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pier-remote-dispatch-meta-')));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });

  const remoteDeviceId = randomUUID();
  const remoteToken = randomBytes(32).toString('base64url');
  const boot = async (failRemote: boolean) => {
    const journal = new SendJournal(stateDir);
    const devices = new DevicesStore(stateDir, 'hub');
    const hub = new DeviceHub(devices);
    const service = new FederatedService([], () => true, hub, journal);
    devices.enroll(remoteDeviceId, 'Remote Box', remoteToken);
    service.createRemoteSession = async () => {
      if (failRemote) throw new PierError('delivery_unknown', 'remote timeout', 502);
      return { nativeId: 'rem-1', sessionId: `device.${remoteDeviceId}.claude.src.rem-1` };
    };
    const app = buildServer({
      service,
      journal,
      hub,
      plugins: [createMattersPlugin()],
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return { app, journal, devices, baseUrl, remoteDeviceId };
  };

  let inst = await boot(true);
  t.after(async () => {
    await inst.app.close();
    inst.devices.close();
    await rm(dir, { recursive: true, force: true });
  });

  const api = new PierClient({ baseUrl: inst.baseUrl, token: inst.journal.token });
  const matters = new MattersClient(api);
  const matter = await matters.createMatter({ title: 'Remote Recovery' });
  const requestId = randomUUID();

  await assert.rejects(
    matters.dispatchMatterSession({
      matterId: matter.id,
      delegate: false,
      deviceId: inst.remoteDeviceId,
      agent: 'claude',
      cwd: '/remote/repo',
      goal: 'Remote task',
      text: 'Run remotely',
      requestId,
    }),
    { code: 'delivery_unknown', status: 502 },
  );

  // Even after a full daemon restart, reconciling the remote session applies saved pluginData!
  const remoteSessionId = `device.${inst.remoteDeviceId}.claude.src.recovered-1`;
  await inst.app.close();
  inst.devices.close();
  inst = await boot(false);

  assert.equal(inst.journal.applyPendingOperationSecurity(requestId, remoteSessionId), true);
  // Drain happens automatically via onPendingSessionCreated listener on the running server.
  for (let i = 0; i < 30; i += 1) {
    if (inst.journal.listPendingSessionCreated().length === 0) break;
    await delay(25);
  }
  const freshMatters = new MattersClient(
    new PierClient({ baseUrl: inst.baseUrl, token: inst.journal.token }),
  );
  const ctx = await freshMatters.getMatter(matter.id);
  assert.ok(
    ctx.members.some((m) => m.sessionId === remoteSessionId),
    'reconciled remote session must be bound to the matter after restart',
  );
});
