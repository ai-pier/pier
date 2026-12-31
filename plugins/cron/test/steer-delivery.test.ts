import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError, type Activity, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { CronEngine } from '../src/engine.ts';
import { CronStore } from '../src/store.ts';

type SendSystemOptions = Parameters<PierPluginServerHost['sendSystemMessage']>[3];

interface RecordedSystemSend {
  sessionId: string;
  text: string;
  requestId: string;
  options?: SendSystemOptions;
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'codex.src.target',
    nativeId: 'target',
    agent: 'codex',
    title: 'Target Session',
    cwd: '/tmp/cron-steer',
    updatedAt: '2026-12-30T00:00:00.000Z',
    activity: { state: 'idle' },
    ...overrides,
  };
}

function makeHost(input: {
  sessions: () => Session[];
  onSend: (call: RecordedSystemSend) => Promise<{ nativeId: string; sessionId: string }>;
}): PierPluginServerHost {
  return {
    stateDir: '/tmp',
    options: {},
    listSessions: async () => ({ sessions: input.sessions(), issues: [] }),
    sendSystemMessage: async (
      sessionId: string,
      text: string,
      requestId: string,
      options?: SendSystemOptions,
    ) => input.onSend({ sessionId, text, requestId, options }),
    readOperation: async () => undefined,
    permissionModes: () => [],
    emitPluginEvent: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
  } as unknown as PierPluginServerHost;
}

test('CronEngine delegates running/waiting catalog states to sendSystemMessage({ steerIfBusy: true, sender }) without stale-catalog pre-blocking', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-cron-engine-steer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new CronStore(dir);
  let nowMs = Date.parse('2026-12-30T09:00:00.000Z');
  let catalogActivity: Activity = { state: 'running', since: '2026-12-30T08:59:00.000Z' };
  let online = true;
  let nextSendError: PierError | undefined;
  const calls: RecordedSystemSend[] = [];

  const host = makeHost({
    sessions: () => [
      makeSession({
        activity: catalogActivity,
        device: { id: 'dev-1', name: 'Worker Node', online },
      }),
    ],
    onSend: async (call) => {
      calls.push(call);
      if (nextSendError) {
        const err = nextSendError;
        nextSendError = undefined;
        throw err;
      }
      return { nativeId: 'target', sessionId: call.sessionId };
    },
  });

  const engine = new CronEngine(store, host, { now: () => nowMs });
  await engine.start();
  t.after(async () => {
    await engine.close();
  });

  const job = await engine.createJob({
    name: 'Release Health Watch',
    kind: 'cron',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'codex.src.target',
    prompt: 'Check build queue status',
  });

  // 1. Running session in catalog -> CronEngine MUST NOT pre-reject; passes steerIfBusy + cron sender
  const runningResult = await engine.runJobNow(job.id);
  assert.equal(runningResult.run.status, 'succeeded');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.options, {
    steerIfBusy: true,
    sender: { kind: 'cron', label: 'Release Health Watch' },
  });

  // 2. Stale waiting-approval / waiting-input in catalog -> still delegates to authoritative sendSystemMessage
  for (const staleState of ['waiting-approval', 'waiting-input'] as const) {
    catalogActivity = { state: staleState };
    const staleResult = await engine.runJobNow(job.id);
    assert.equal(staleResult.run.status, 'succeeded');
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[1]?.options?.steerIfBusy, true);
  assert.equal(calls[2]?.options?.steerIfBusy, true);

  // 3. Scheduled tick() also forwards steerIfBusy + sender
  catalogActivity = { state: 'running' };
  nowMs = Date.parse(job.nextRunAt!);
  await engine.tick();
  await engine.waitForIdle();
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3]?.options, {
    steerIfBusy: true,
    sender: { kind: 'cron', label: 'Release Health Watch' },
  });

  // 4. Authoritative rejection from sendSystemMessage (non-steerable busy / waiting interaction) -> run fails cleanly
  nextSendError = new PierError(
    'session_busy',
    '目标会话正在运行（busy），当前运行时不支持直接插入（steer），请等待当前轮次完成。',
    409,
  );
  const rejected = await engine.runJobNow(job.id);
  assert.equal(rejected.run.status, 'failed');
  assert.match(rejected.run.error ?? '', /busy/i);
  assert.equal(calls.length, 5);

  // 5. Offline device in catalog still fails fast with device_offline without invoking sendSystemMessage
  online = false;
  const offline = await engine.runJobNow(job.id);
  assert.equal(offline.run.status, 'failed');
  assert.match(offline.run.error ?? '', /offline/i);
  assert.equal(calls.length, 5, 'offline device check must prevent calling sendSystemMessage');
});
