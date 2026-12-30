import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { EvalEngine } from '../src/engine.ts';
import { createIsolatedSandbox } from '../src/sandbox-isolation.ts';
import { EvalStore } from '../src/store-sqlite.ts';
import type { EvalSubject } from '../src/model.ts';

function makeSubjects(count: number): EvalSubject[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `subj-${i + 1}`,
    label: `codex / model-${i + 1}`,
    providerId: 'demo-provider',
    harness: 'codex',
    model: `model-${i + 1}`,
    isBaseline: i === 0,
  }));
}

test('QA3-D001: cancelRun converges all pending/running units in a single transaction across queued, inflight, start/cancel race, and fresh reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-qa3-d001-'));
  const store = new EvalStore(dir);
  const engine = new EvalEngine(store, {
    stateDir: dir,
    listProviders: () => [],
    notifyWorkspaceChange: () => {},
    log: () => {},
  });

  try {
    // 1. Queued run (autoStart=false) with 456 units (24 subjects * 19 units in full preset).
    const queued = engine.startRun('admin', {
      name: 'Queued 456 Cancel',
      preset: 'full',
      mode: 'dry-run',
      autoStart: false,
      subjects: makeSubjects(24),
    });
    assert.equal(queued.totalUnits, 456);
    assert.equal(queued.status, 'queued');

    const cancelledQueued = engine.cancelRun(queued.id);
    assert.equal(cancelledQueued?.status, 'cancelled');
    assert.equal(cancelledQueued?.completedUnits, 456);

    const queuedUnits = store.listUnits(queued.id);
    assert.equal(queuedUnits.length, 456);
    assert.equal(
      queuedUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );
    assert.equal(queuedUnits.filter((u) => u.status === 'cancelled').length, 456);

    // 2. Start/cancel race: autoStart=true, cancel immediately on same tick before worker loop executes.
    const raced = engine.startRun('admin', {
      name: 'Start Cancel Race 456',
      preset: 'full',
      mode: 'dry-run',
      autoStart: true,
      subjects: makeSubjects(24),
    });
    const cancelledRaced = engine.cancelRun(raced.id);
    await engine.waitForRun(raced.id);
    assert.equal(cancelledRaced?.status, 'cancelled');

    const racedUnits = store.listUnits(raced.id);
    assert.equal(
      racedUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );

    // 3. Inflight cancel: let a few units start, then cancel; completed units stay intact, rest converge to cancelled.
    const inflight = engine.startRun('admin', {
      name: 'Inflight Cancel',
      preset: 'full',
      mode: 'dry-run',
      autoStart: true,
      subjects: makeSubjects(24),
    });
    await delay(15);
    const cancelledInflight = engine.cancelRun(inflight.id);
    await engine.waitForRun(inflight.id);
    assert.equal(cancelledInflight?.status, 'cancelled');

    const inflightUnits = store.listUnits(inflight.id);
    assert.equal(
      inflightUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );
    const inflightFinalRun = store.getRun(inflight.id)!;
    assert.equal(inflightFinalRun.status, 'cancelled');
    assert.equal(inflightFinalRun.completedUnits, 456);

    // 4. Fresh store reopen reads consistent terminal counts directly from disk.
    await engine.close();
    store.close();
    const reopened = new EvalStore(dir);
    try {
      for (const id of [queued.id, raced.id, inflight.id]) {
        const persistedRun = reopened.getRun(id);
        assert.equal(persistedRun?.status, 'cancelled');
        const persistedUnits = reopened.listUnits(id);
        assert.equal(
          persistedUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
          0,
        );
      }
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA3-D002: 456-unit createRun does not block event loop and concurrent /api/health stays responsive under 500ms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-qa3-d002-'));
  const store = new EvalStore(dir);
  const engine = new EvalEngine(store, {
    stateDir: dir,
    listProviders: () => [],
    notifyWorkspaceChange: () => {},
    log: () => {},
  });

  const app = Fastify();
  app.get('/api/health', async () => ({ ok: true }));
  app.post('/runs', async () => {
    return engine.startRun('admin', {
      name: 'Scale 456 Event Loop Probe',
      preset: 'full',
      mode: 'dry-run',
      autoStart: true,
      subjects: makeSubjects(24),
    });
  });
  app.post<{ Params: { id: string } }>('/runs/:id/cancel', async (req) => {
    return engine.cancelRun(req.params.id);
  });

  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  let sampling = true;
  const sampleTimestamps: number[] = [];
  const healthLatenciesMs: number[] = [];

  const sampler = (async () => {
    while (sampling) {
      const t0 = performance.now();
      const res = await fetch(`${address}/api/health`);
      assert.equal(res.status, 200);
      const t1 = performance.now();
      sampleTimestamps.push(t1);
      healthLatenciesMs.push(t1 - t0);
      await delay(20);
    }
  })();

  try {
    await delay(40);
    const createStart = performance.now();
    const createRes = await fetch(`${address}/runs`, { method: 'POST' });
    const createWallMs = performance.now() - createStart;
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as { id: string; totalUnits: number };
    assert.equal(created.totalUnits, 456);

    // Let workers execute concurrently while health sampling continues.
    await delay(120);

    // Cancel must arrive promptly and converge all 456 units with zero pending/running left.
    const cancelStart = performance.now();
    const cancelRes = await fetch(`${address}/runs/${created.id}/cancel`, { method: 'POST' });
    const cancelWallMs = performance.now() - cancelStart;
    assert.equal(cancelRes.status, 200);
    await engine.waitForRun(created.id);

    sampling = false;
    await sampler;

    let maxGapMs = 0;
    for (let i = 1; i < sampleTimestamps.length; i += 1) {
      maxGapMs = Math.max(maxGapMs, sampleTimestamps[i]! - sampleTimestamps[i - 1]!);
    }
    const maxHealthMs = Math.max(0, ...healthLatenciesMs);

    assert.ok(createWallMs < 500, `Expected createRun < 500ms, got ${createWallMs.toFixed(1)}ms`);
    assert.ok(cancelWallMs < 500, `Expected cancelRun < 500ms, got ${cancelWallMs.toFixed(1)}ms`);
    assert.ok(
      maxGapMs < 500,
      `Expected max health sample gap < 500ms, got ${maxGapMs.toFixed(1)}ms`,
    );
    assert.ok(
      maxHealthMs < 500,
      `Expected max health latency < 500ms, got ${maxHealthMs.toFixed(1)}ms`,
    );

    const finalUnits = store.listUnits(created.id);
    assert.equal(
      finalUnits.filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );
  } finally {
    sampling = false;
    await sampler.catch((err) => {
      console.debug('[qa3-d002-test] sampler stopped during teardown:', err);
    });
    await engine.close();
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('QA3-D001: runCommandAsync kills SIGTERM-ignoring process and its descendant tree on abort', async () => {
  const sandbox = createIsolatedSandbox({ prefix: 'pier-eval-pgkill-', preferBwrap: false });
  const pidFile = join(sandbox.workDir, 'pids.txt');
  const controller = new AbortController();

  try {
    // Child traps SIGTERM and spawns a background descendant sleep process, writing both PIDs to file.
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'process.on("SIGTERM", () => {});',
      'const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      `writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + descendant.pid + "\\n");`,
      'setInterval(() => {}, 1000);',
    ].join('\n');

    const runPromise = sandbox.runCommandAsync(process.execPath, ['-e', script], {
      signal: controller.signal,
      timeoutMs: 10_000,
    });

    // Wait until both PIDs are written.
    let pids: number[] = [];
    for (let i = 0; i < 60; i += 1) {
      try {
        const lines = readFileSync(pidFile, 'utf8')
          .trim()
          .split('\n')
          .map((v) => Number(v))
          .filter((v) => Number.isInteger(v) && v > 0);
        if (lines.length === 2) {
          pids = lines;
          break;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      await delay(25);
    }
    assert.equal(pids.length, 2, 'Expected both parent and descendant PIDs to be recorded');

    controller.abort();
    await runPromise;

    // Give kernel a brief moment to reap the SIGKILLed process group, then verify both PIDs are gone.
    await delay(100);
    for (const pid of pids) {
      assert.throws(
        () => process.kill(pid, 0),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ESRCH',
        `Process ${pid} survived process-group abort`,
      );
    }
  } finally {
    sandbox.cleanup();
  }
});

test('P1-4: runCommandAsync still SIGKILLs detached-stdio SIGTERM-ignoring descendant when group leader exits immediately on SIGTERM', async () => {
  const sandbox = createIsolatedSandbox({ prefix: 'pier-eval-leader-exit-', preferBwrap: false });
  const pidFile = join(sandbox.workDir, 'descendant.pid');
  const controller = new AbortController();

  try {
    // Leader exits IMMEDIATELY on SIGTERM, while its descendant has stdio='ignore' and traps SIGTERM.
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const desc = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(desc.pid));`,
      'process.on("SIGTERM", () => process.exit(0));',
      'setInterval(() => {}, 1000);',
    ].join('\n');

    const runPromise = sandbox.runCommandAsync(process.execPath, ['-e', script], {
      signal: controller.signal,
      timeoutMs: 10_000,
    });

    let descendantPid = 0;
    for (let i = 0; i < 60; i += 1) {
      try {
        const parsed = Number(readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(parsed) && parsed > 0) {
          descendantPid = parsed;
          break;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      await delay(25);
    }
    assert.ok(descendantPid > 0, 'Expected descendant PID to be recorded');

    controller.abort();
    await runPromise;

    // Immediately after runCommandAsync resolves, the SIGTERM-ignoring descendant must already be ESRCH.
    assert.throws(
      () => process.kill(descendantPid, 0),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ESRCH',
      `Descendant process ${descendantPid} leaked after fast leader exit`,
    );
  } finally {
    sandbox.cleanup();
  }
});

test('QA3-D001: legacy cancelled runs with 456 lingering pending units converge on startup recovery and re-cancel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-legacy-cancel-'));
  const store = new EvalStore(dir);
  const engine = new EvalEngine(store, {
    stateDir: dir,
    listProviders: () => [],
    notifyWorkspaceChange: () => {},
    log: () => {},
  });

  try {
    const runRecover = engine.startRun('admin', {
      name: 'Legacy Cancelled Startup Recovery',
      preset: 'full',
      mode: 'dry-run',
      autoStart: false,
      subjects: makeSubjects(24),
    });
    const runRecancel = engine.startRun('admin', {
      name: 'Legacy Cancelled Re-Cancel',
      preset: 'full',
      mode: 'dry-run',
      autoStart: false,
      subjects: makeSubjects(24),
    });

    // Simulate legacy pre-fix DB state: eval_runs.status = 'cancelled', while all 456 eval_units stay 'pending'.
    const rawDb = new DatabaseSync(store.filePath);
    try {
      rawDb
        .prepare(
          "UPDATE eval_runs SET status = 'cancelled', halt_reason = 'cancelled_by_user' WHERE id IN (?, ?)",
        )
        .run(runRecover.id, runRecancel.id);
    } finally {
      rawDb.close();
    }

    // 1. Re-calling cancelRun on legacy cancelled run converges all 456 pending units to cancelled.
    const recancelled = engine.cancelRun(runRecancel.id);
    assert.equal(recancelled?.status, 'cancelled');
    assert.equal(recancelled?.completedUnits, 456);
    assert.equal(
      store
        .listUnits(runRecancel.id)
        .filter((u) => u.status === 'pending' || u.status === 'running').length,
      0,
    );

    // 2. Startup recovery (markInterruptedRunsRecovered) converges remaining legacy cancelled run.
    const recoveredCount = store.markInterruptedRunsRecovered(new Date().toISOString());
    assert.equal(recoveredCount, 1);
    const recoveredRun = store.getRun(runRecover.id);
    assert.equal(recoveredRun?.status, 'cancelled');
    assert.equal(recoveredRun?.completedUnits, 456);
    assert.equal(
      store.listUnits(runRecover.id).filter((u) => u.status === 'pending' || u.status === 'running')
        .length,
      0,
    );
  } finally {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
