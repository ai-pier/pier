import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { withDaemonControl } from '../apps/daemon/src/daemon-control.ts';
import { detectSelfRestart } from '../apps/daemon/src/workspace-restart.ts';
import { PierService } from '../packages/core/src/service.ts';

interface Gate<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function gate<T = void>(): Gate<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface SetupOptions {
  canSelfRestart?: boolean;
  triggerRestart?: () => Promise<void> | void;
}

async function setup(options: SetupOptions = {}) {
  const state = await mkdtemp(join(tmpdir(), 'pier-restart-routes-'));
  const journal = new SendJournal(state);
  const server = buildServer({
    service: new PierService([], () => true),
    journal,
    pluginManagement: async () => ({ plugins: [], sources: [], restartRequired: false }),
    runtimeManagement: async () => ({ entries: [], restartRequired: false }),
    policy: {
      resolvePrincipal: (request) =>
        request.headers.authorization === 'Bearer member'
          ? { role: 'user', id: 'member' }
          : undefined,
    },
    ...(options.canSelfRestart !== undefined && { canSelfRestart: options.canSelfRestart }),
    ...(options.triggerRestart && { triggerRestart: options.triggerRestart }),
  });
  return { state, journal, server };
}

function postRestart(
  server: Awaited<ReturnType<typeof setup>>['server'],
  token: string,
  url = '/api/workspace/restart',
) {
  return server.inject({
    method: 'POST',
    url,
    headers: { authorization: 'Bearer ' + token },
  });
}

test('detectSelfRestart answers false for a state dir without proven ownership', () => {
  return mkdtemp(join(tmpdir(), 'pier-restart-detect-')).then(async (state) => {
    assert.equal(detectSelfRestart(state).canSelfRestart, false);
    await rm(state, { recursive: true, force: true });
  });
});

test('admin restart returns 202 and runs the injected trigger after the reply', async (t) => {
  const blocked = gate<void>();
  const started = gate<void>();
  let calls = 0;
  const { state, journal, server } = await setup({
    canSelfRestart: true,
    triggerRestart: () => {
      calls += 1;
      started.resolve();
      return blocked.promise;
    },
  });
  t.after(async () => {
    blocked.resolve();
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  const response = await postRestart(server, journal.token);
  assert.equal(response.statusCode, 202, response.body);
  assert.deepEqual(response.json(), { restarting: true, expectedReturnSec: 30 });

  await withTimeout(started.promise, 2000, 'trigger invocation');
  assert.equal(calls, 1);
  blocked.resolve();
  await withTimeout(blocked.promise, 2000, 'trigger completion');
});

test('non-admin principals are rejected with 403', async (t) => {
  const { state, journal, server } = await setup({ canSelfRestart: true });
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  const response = await postRestart(server, 'member');
  assert.equal(response.statusCode, 403, response.body);
  assert.equal(response.json().error.code, 'forbidden');
  // The admin token still works on the same endpoint.
  const admin = await postRestart(server, journal.token);
  assert.equal(admin.statusCode, 202, admin.body);
});

test('unsupported running mode returns 409 restart_unsupported and capability false', async (t) => {
  const { state, journal, server } = await setup();
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  const runtimeView = await server.inject({
    url: '/api/runtime-management',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(runtimeView.statusCode, 200, runtimeView.body);
  assert.equal(runtimeView.json().canSelfRestart, false);

  const pluginView = await server.inject({
    url: '/api/plugin-management',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(pluginView.statusCode, 200, pluginView.body);
  assert.equal(pluginView.json().canSelfRestart, false);

  const response = await postRestart(server, journal.token);
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'restart_unsupported');
});

test('restart capability is decorated as true on both management views', async (t) => {
  const { state, journal, server } = await setup({ canSelfRestart: true });
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  for (const path of ['/api/plugin-management', '/api/runtime-management']) {
    const view = await server.inject({
      url: path,
      headers: { authorization: 'Bearer ' + journal.token },
    });
    assert.equal(view.statusCode, 200, view.body);
    assert.equal(view.json().canSelfRestart, true, path);
  }
});

test('a second restart while the trigger is in flight returns 409 restart_in_progress', async (t) => {
  const blocked = gate<void>();
  const started = gate<void>();
  const { state, journal, server } = await setup({
    canSelfRestart: true,
    triggerRestart: () => {
      started.resolve();
      return blocked.promise;
    },
  });
  t.after(async () => {
    blocked.resolve();
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  const first = await postRestart(server, journal.token);
  assert.equal(first.statusCode, 202, first.body);
  await withTimeout(started.promise, 2000, 'first trigger');

  const second = await postRestart(server, journal.token);
  assert.equal(second.statusCode, 409, second.body);
  assert.equal(second.json().error.code, 'restart_in_progress');

  blocked.resolve();
  await withTimeout(blocked.promise, 2000, 'trigger drain');
});

test('the upgrade/control lock held by another operation returns 409 restart_in_progress', async (t) => {
  const acquired = gate<void>();
  const release = gate<void>();
  const { state, journal, server } = await setup({ canSelfRestart: true });
  t.after(async () => {
    release.resolve();
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  const lock = withDaemonControl(journal.directory, async () => {
    acquired.resolve();
    await release.promise;
  });
  await withTimeout(acquired.promise, 2000, 'control lock acquisition');

  const response = await postRestart(server, journal.token);
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, 'restart_in_progress');

  release.resolve();
  await withTimeout(lock, 2000, 'control lock release');
});

test('non-empty body and unexpected query parameters are rejected with 400', async (t) => {
  const { state, journal, server } = await setup({ canSelfRestart: true });
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });

  const extraBody = await server.inject({
    method: 'POST',
    url: '/api/workspace/restart',
    headers: { authorization: 'Bearer ' + journal.token, 'content-type': 'application/json' },
    payload: { unexpected: true },
  });
  assert.equal(extraBody.statusCode, 400, extraBody.body);
  assert.equal(extraBody.json().error.code, 'invalid_request');

  const withQuery = await postRestart(server, journal.token, '/api/workspace/restart?debug=1');
  assert.equal(withQuery.statusCode, 400, withQuery.body);

  // A bodyless POST is the valid empty request and is accepted.
  const ok = await postRestart(server, journal.token);
  assert.equal(ok.statusCode, 202, ok.body);
});
