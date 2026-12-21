import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { ShutdownPhases, type ShutdownPhaseError } from '../apps/daemon/src/shutdown-phases.ts';

test('ShutdownPhases runs begin synchronously before first await and orders async phases strictly', async () => {
  const events: string[] = [];
  const phases = new ShutdownPhases();

  phases.register(
    'afterTransport',
    'after-20',
    async () => {
      await delay(5);
      events.push('after:20');
    },
    20,
  );
  phases.register(
    'afterTransport',
    'after-10',
    () => {
      events.push('after:10');
    },
    10,
  );
  phases.register(
    'beforeTransport',
    'before-20',
    async () => {
      await delay(5);
      events.push('before:20');
    },
    20,
  );
  phases.register(
    'beforeTransport',
    'before-10-a',
    () => {
      events.push('before:10-a');
    },
    10,
  );
  phases.register(
    'beforeTransport',
    'before-10-b',
    () => {
      events.push('before:10-b');
    },
    10,
  );
  phases.register(
    'begin',
    'begin-20',
    () => {
      events.push('begin:20');
    },
    20,
  );
  phases.register(
    'begin',
    'begin-10',
    () => {
      events.push('begin:10');
    },
    10,
  );

  const unregisterCancelled = phases.register(
    'beforeTransport',
    'cancelled',
    () => {
      events.push('should-not-run');
    },
    5,
  );
  unregisterCancelled();
  unregisterCancelled(); // idempotent

  assert.equal(phases.draining, false);
  const runPromise = phases.run(async () => {
    await delay(5);
    events.push('transport:close');
  });

  // Immediately after invoking run(), before awaiting, begin hooks and draining must already be complete.
  assert.equal(phases.draining, true);
  assert.deepEqual(events, ['begin:10', 'begin:20']);

  await runPromise;
  assert.deepEqual(events, [
    'begin:10',
    'begin:20',
    'before:10-a',
    'before:10-b',
    'before:20',
    'transport:close',
    'after:10',
    'after:20',
  ]);
});

test('ShutdownPhases isolates per-hook errors, completes remaining steps, and rethrows first error', async () => {
  const executed: string[] = [];
  const recorded: ShutdownPhaseError[] = [];
  const firstErr = new Error('first failure in beforeTransport');
  const secondErr = new Error('second failure in afterTransport');

  const phases = new ShutdownPhases({
    onError(entry) {
      recorded.push(entry);
    },
  });

  phases.register(
    'begin',
    'begin-ok',
    () => {
      executed.push('begin-ok');
    },
    1,
  );
  phases.register(
    'beforeTransport',
    'before-fail',
    async () => {
      executed.push('before-fail');
      throw firstErr;
    },
    10,
  );
  phases.register(
    'beforeTransport',
    'before-after-fail',
    () => {
      executed.push('before-after-fail');
    },
    20,
  );
  phases.register(
    'afterTransport',
    'after-fail',
    async () => {
      executed.push('after-fail');
      throw secondErr;
    },
    10,
  );
  phases.register(
    'afterTransport',
    'after-cleanup',
    () => {
      executed.push('after-cleanup');
    },
    20,
  );

  await assert.rejects(
    () => phases.run(),
    (error) => error === firstErr,
  );
  assert.deepEqual(executed, [
    'begin-ok',
    'before-fail',
    'before-after-fail',
    'after-fail',
    'after-cleanup',
  ]);
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].phase, 'beforeTransport');
  assert.equal(recorded[0].name, 'before-fail');
  assert.equal(recorded[0].error, firstErr);
  assert.equal(recorded[1].phase, 'afterTransport');
  assert.equal(recorded[1].name, 'after-fail');
  assert.equal(recorded[1].error, secondErr);
  assert.equal(phases.errors().length, 2);
});

test('ShutdownPhases.run() is idempotent and returns the same Promise across concurrent calls', async () => {
  let beginCalls = 0;
  let beforeCalls = 0;
  let afterCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const phases = new ShutdownPhases();
  phases.register('begin', 'b', () => {
    beginCalls += 1;
  });
  phases.register('beforeTransport', 'bt', async () => {
    beforeCalls += 1;
    await gate;
  });
  phases.register('afterTransport', 'at', () => {
    afterCalls += 1;
  });

  const first = phases.run();
  const second = phases.run();
  assert.equal(first, second);

  release();
  await Promise.all([first, second]);
  const third = phases.run();
  assert.equal(third, first);
  await third;

  assert.equal(beginCalls, 1);
  assert.equal(beforeCalls, 1);
  assert.equal(afterCalls, 1);
});

test('buildServer rejects new writes with 503 server_shutting_down on begin while letting in-flight requests complete', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-shutdown-server-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const journal = new SendJournal(dir);
  const service = new PierService([], () => true);
  const phases = new ShutdownPhases();
  const phaseTrace: string[] = [];

  let enteredBeforeTransport!: () => void;
  const beforeTransportEntered = new Promise<void>((resolve) => {
    enteredBeforeTransport = resolve;
  });
  let releaseBeforeTransport!: () => void;
  const beforeTransportGate = new Promise<void>((resolve) => {
    releaseBeforeTransport = resolve;
  });

  phases.register(
    'begin',
    'trace-begin',
    () => {
      phaseTrace.push('begin');
    },
    1,
  );
  phases.register(
    'beforeTransport',
    'trace-before',
    async () => {
      phaseTrace.push('beforeTransport');
      enteredBeforeTransport();
      await beforeTransportGate;
    },
    5,
  );
  phases.register(
    'afterTransport',
    'trace-after',
    () => {
      phaseTrace.push('afterTransport');
    },
    5,
  );

  const app = buildServer({
    service,
    journal,
    shutdownPhases: phases,
  });

  let enteredHandler!: () => void;
  const handlerEntered = new Promise<void>((resolve) => {
    enteredHandler = resolve;
  });
  let releaseHandler!: () => void;
  const handlerGate = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });
  t.after(async () => {
    releaseBeforeTransport();
    releaseHandler();
    await app.close().catch(() => {});
  });

  app.post('/test-in-flight-write', async () => {
    enteredHandler();
    await handlerGate;
    return { ok: true, finished: true };
  });

  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const inFlightPromise = fetch(baseUrl + '/test-in-flight-write', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });

  await handlerEntered;

  // Trigger shutdown synchronously: begin flips draining before transport closes.
  const closePromise = app.close();
  assert.equal(phases.draining, true);
  assert.equal(phaseTrace[0], 'begin');
  await beforeTransportEntered;

  // While beforeTransport is draining over the live HTTP socket, new write requests are rejected with 503 server_shutting_down.
  const rejectedWrite = await fetch(baseUrl + '/api/sessions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + journal.token,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(rejectedWrite.status, 503);
  assert.equal((await rejectedWrite.json()).error.code, 'server_shutting_down');

  // /readyz reports 503 shutting_down while /healthz stays 200 alive.
  const readyz = await fetch(baseUrl + '/readyz');
  assert.equal(readyz.status, 503);
  assert.deepEqual(await readyz.json(), { ok: false, status: 'shutting_down' });
  const healthz = await fetch(baseUrl + '/healthz');
  assert.equal(healthz.status, 200);

  // Finish beforeTransport, then release the already-admitted in-flight write so it completes before afterTransport.
  releaseBeforeTransport();
  releaseHandler();
  const inFlightRes = await inFlightPromise;
  assert.equal(inFlightRes.status, 200);
  assert.deepEqual(await inFlightRes.json(), { ok: true, finished: true });

  await closePromise;
  assert.deepEqual(phaseTrace, ['begin', 'beforeTransport', 'afterTransport']);
});
