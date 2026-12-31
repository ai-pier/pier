import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import type { PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { createPierHub, remoteSession, type HubAuthPolicy } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { loadServerPlugins } from '../apps/daemon/src/plugins.ts';
import {
  createCronPlugin,
  CronClient,
  CronEngine,
  CronScheduleError,
  CronStore,
  describeCron,
  nextCronRun,
  parseCronExpression,
  validateRunAt,
  validateTimezone,
} from '../plugins/cron/src/index.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');
const cronPluginDir = resolve('plugins/cron');
const screenshotDir = process.env.PIER_CRON_SCREENSHOT_DIR || '';

async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], { env });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

interface MockDeliveredMessage {
  nativeId: string;
  text: string;
  atMs: number;
}

interface MockCreatedSession {
  cwd: string;
  text: string;
  permissionMode?: string;
  nativeId: string;
  atMs: number;
}

function createMockAdapter(
  agent: string,
  initialSessions: NativeSession[],
  options?: {
    sendDelayMs?: number;
    onSend?: (nativeId: string, text: string) => Promise<void> | void;
  },
) {
  const sessions = [...initialSessions];
  const byId = new Map(sessions.map((s) => [s.nativeId, s]));
  const delivered: MockDeliveredMessage[] = [];
  const created: MockCreatedSession[] = [];
  let createdSeq = 0;

  const adapter: Adapter = {
    agent,
    async permissionModes() {
      return [
        {
          id: 'default',
          label: 'Default',
          description: 'Ask before risky actions',
          isDefault: true,
        },
        { id: 'acceptEdits', label: 'Accept Edits', description: 'Auto-approve file edits' },
        {
          id: 'bypassPermissions',
          label: 'Full Access',
          description: 'Skip all approvals',
          requiresConfirmation: true,
        },
      ];
    },
    async list() {
      return [...sessions];
    },
    async lookup(nativeId) {
      const found = byId.get(nativeId);
      if (!found) throw new PierError('not_found', `Session not found: ${nativeId}`, 404);
      return found;
    },
    async read(nativeId) {
      const session = await this.lookup(nativeId);
      return {
        session,
        access: { mode: 'reply' },
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: 'Initial prompt' },
          { id: 'm2', turnId: 't1', role: 'assistant', text: 'Ready for scheduled tasks.' },
        ],
      };
    },
    async send(nativeId, text) {
      await this.lookup(nativeId);
      if (options?.sendDelayMs) {
        await new Promise((r) => setTimeout(r, options.sendDelayMs));
      }
      if (options?.onSend) {
        await options.onSend(nativeId, text);
      }
      delivered.push({ nativeId, text, atMs: Date.now() });
      return { nativeId };
    },
    async create(cwd, text, _images, settings) {
      const nativeId = `created-${++createdSeq}`;
      const nowIso = new Date().toISOString();
      const session: NativeSession = {
        nativeId,
        title: text.slice(0, 40),
        cwd,
        updatedAt: nowIso,
        activity: { state: 'idle' },
      };
      sessions.push(session);
      byId.set(nativeId, session);
      created.push({
        cwd,
        text,
        permissionMode: settings?.permissionMode,
        nativeId,
        atMs: Date.now(),
      });
      return { nativeId };
    },
  };

  return { adapter, delivered, created, sessions, byId };
}

function createStubHost(
  stateDir: string,
  overrides?: Partial<PierPluginServerHost>,
): PierPluginServerHost {
  return {
    stateDir,
    options: {},
    workspace() {
      return { id: 'cron-stub-hub', role: 'hub' };
    },
    onWorkspaceChange() {
      return () => {};
    },
    captureSubject() {
      return { id: 'admin', role: 'admin' };
    },
    async requestAs() {
      throw new Error('Not implemented');
    },
    watchEvents() {
      return () => {};
    },
    registerAgentTool() {},
    registerRoutes() {},
    registerWebSocket() {
      throw new Error('Not implemented');
    },
    issueStreamTicket() {
      throw new Error('Not implemented');
    },
    consumeStreamTicket() {
      return undefined;
    },
    async listDevices() {
      return [];
    },
    async getWorkspaceRole() {
      return { role: 'hub' };
    },
    async callDevicePlugin() {
      throw new Error('Not implemented');
    },
    async openDeviceStream() {
      throw new Error('Not implemented');
    },
    getRequestPrincipal() {
      return { id: 'admin', role: 'admin' };
    },
    async authorizeResource() {
      return true;
    },
    async authorizeSession() {
      return true;
    },
    async listSessionsForRequest() {
      return { sessions: [], issues: [] };
    },
    listProviders() {
      return [];
    },
    listRuntimeRoots() {
      return [];
    },
    registerAttentionProvider() {},
    emitPluginEvent() {},
    onEvent() {
      return () => {};
    },
    onHumanSend() {
      return () => {};
    },
    onHumanSendLifecycle() {
      return () => {};
    },
    async readOperation() {
      return undefined;
    },
    onSessionCreated() {
      return () => {};
    },
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    async listSessions() {
      return { sessions: [], issues: [] };
    },
    async readSession() {
      throw new Error('Not implemented');
    },
    async readSessionConfiguration() {
      throw new Error('Not implemented');
    },
    creationCapabilities() {
      return { pierMcp: false };
    },
    permissionModes() {
      return [
        { id: 'default', label: 'Default', description: 'Default', isDefault: true },
        { id: 'acceptEdits', label: 'Accept Edits', description: 'Auto edits' },
        {
          id: 'bypassPermissions',
          label: 'Full Access',
          description: 'Danger',
          requiresConfirmation: true,
        },
      ];
    },
    async sendSystemMessage(sessionId) {
      return { nativeId: sessionId, sessionId };
    },
    async createSession(input) {
      return { nativeId: 'new-1', sessionId: `${input.agent}.000000000000000000000000.new-1` };
    },
    log() {},
    ...overrides,
  };
}

test('Core remains 100% decoupled, CSS uses only semantic tokens, and SKILL.md <= 80 lines', async () => {
  const roots = [
    'packages/core/src',
    'packages/sdk/src',
    'packages/hub/src',
    'apps/daemon/src',
    'apps/web/src',
    'packages/react/src',
    'packages/vue/src',
  ];
  const forbidden =
    /\b(?:plugin-cron|cron_jobs|cron_runs|cron_list|cron_upsert|cron_toggle|cron_run|cron_history|cron_remove)\b/i;
  for (const dir of roots) {
    for (const file of await readdir(dir, { recursive: true })) {
      if (!/\.(ts|tsx|css)$/.test(file) || file.startsWith('docs-site/')) continue;
      const fullPath = join(dir, file);
      const source = await readFile(fullPath, 'utf8');
      const lines = source.split('\n').filter((line) => forbidden.test(line));
      if (dir === 'apps/daemon/src' && file === 'bundled-plugins.ts') {
        assert.deepEqual(
          lines.map((line) => line.trim()),
          ["cron: '@ai-pier/plugin-cron',"],
        );
      } else {
        assert.equal(lines.length, 0, `Core domain leakage in ${fullPath}: ${lines.join(' | ')}`);
      }
    }
  }

  // Zero hardcoded colors in plugin CSS (strictly semantic tokens)
  const css = await readFile(resolve('plugins/cron/src/web/style.css'), 'utf8');
  assert.doesNotMatch(
    css,
    /#[0-9a-fA-F]{3,8}\b/,
    'plugins/cron/src/web/style.css must not contain hardcoded hex colors',
  );
  assert.doesNotMatch(
    css,
    /\b(?:rgba?|hsla?)\s*\(/i,
    'plugins/cron/src/web/style.css must not contain hardcoded rgb/hsl colors',
  );

  // Progressive SKILL.md must stay concise (<= 80 lines)
  const skillMd = await readFile(resolve('plugins/cron/skills/pier-cron/SKILL.md'), 'utf8');
  const skillLines = skillMd.trimEnd().split('\n');
  assert.ok(skillLines.length <= 80, `SKILL.md has ${skillLines.length} lines (limit 80)`);
  assert.match(skillMd, /^---\nname: pier-cron\n/);
});

test('5-field Cron parser handles cross-month, leap year, weekday, timezone/DST, and strict validation', () => {
  // Basic syntax & normalization
  const every15 = parseCronExpression('  */15   9-17   *   *   1-5  ');
  assert.equal(every15.normalized, '*/15 9-17 * * 1-5');
  assert.deepEqual(every15.minutes, [0, 15, 30, 45]);
  assert.deepEqual(every15.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(every15.daysOfWeek, [1, 2, 3, 4, 5]);

  // Stepped ranges & lists
  const complex = parseCronExpression('5,10-20/5 0 1,15 * 0,7');
  assert.deepEqual(complex.minutes, [5, 10, 15, 20]);
  assert.deepEqual(complex.daysOfMonth, [1, 15]);
  assert.deepEqual(complex.daysOfWeek, [0]); // Both 0 and 7 normalize to Sunday (0)

  // Range including 7 (Fri-Sun: 5-7 -> 0, 5, 6)
  assert.deepEqual(parseCronExpression('0 9 * * 5-7').daysOfWeek, [0, 5, 6]);

  // Cross-month & cross-year rollover
  assert.equal(
    new Date(nextCronRun('0 0 1 * *', Date.parse('2026-01-31T23:59:00.000Z'), 'UTC')).toISOString(),
    '2026-02-01T00:00:00.000Z',
  );
  assert.equal(
    new Date(nextCronRun('0 0 1 1 *', Date.parse('2026-12-31T23:59:30.000Z'), 'UTC')).toISOString(),
    '2027-01-01T00:00:00.000Z',
  );
  // April has 30 days -> 31st jumps directly to May 31
  assert.equal(
    new Date(
      nextCronRun('0 8 31 * *', Date.parse('2026-04-01T00:00:00.000Z'), 'UTC'),
    ).toISOString(),
    '2026-05-31T08:00:00.000Z',
  );

  // Leap year Feb 29 (2025 -> 2028) & century non-leap year skip (2096 -> 2104, skipping 2100)
  assert.equal(
    new Date(
      nextCronRun('0 9 29 2 *', Date.parse('2025-01-01T00:00:00.000Z'), 'UTC'),
    ).toISOString(),
    '2028-02-29T09:00:00.000Z',
  );
  assert.equal(
    new Date(
      nextCronRun('0 9 29 2 *', Date.parse('2096-03-01T00:00:00.000Z'), 'UTC'),
    ).toISOString(),
    '2104-02-29T09:00:00.000Z',
  );

  // Weekday matching: 2026-06-01 is Monday (dow=1)
  assert.equal(
    new Date(
      nextCronRun('30 9 * * 1', Date.parse('2026-05-31T10:00:00.000Z'), 'UTC'),
    ).toISOString(),
    '2026-06-01T09:30:00.000Z',
  );
  // Standard Vixie OR semantics when BOTH dom and dow are restricted:
  // 2026-06-01 is Monday (dow=1), 2026-06-15 is also Monday; 2026-06-10 is Wednesday -> dom=10 hits Wed Jun 10, dow=1 hits Mon Jun 8!
  assert.equal(
    new Date(
      nextCronRun('0 9 10 * 1', Date.parse('2026-06-07T00:00:00.000Z'), 'UTC'),
    ).toISOString(),
    '2026-06-08T09:00:00.000Z',
  );
  assert.equal(
    new Date(
      nextCronRun('0 9 10 * 1', Date.parse('2026-06-08T09:00:00.000Z'), 'UTC'),
    ).toISOString(),
    '2026-06-10T09:00:00.000Z',
  );

  // IANA Timezone accuracy: Asia/Shanghai (+08:00) & Asia/Kolkata (+05:30)
  assert.equal(
    new Date(
      nextCronRun('0 9 * * *', Date.parse('2026-06-01T00:30:00.000Z'), 'Asia/Shanghai'),
    ).toISOString(),
    '2026-06-01T01:00:00.000Z',
  );
  assert.equal(
    new Date(
      nextCronRun('0 9 * * *', Date.parse('2026-06-01T00:00:00.000Z'), 'Asia/Kolkata'),
    ).toISOString(),
    '2026-06-01T03:30:00.000Z',
  );

  // America/New_York DST spring-forward (2026-03-08 02:00 jumps to 03:00 EDT = 07:00Z):
  // Nonexistent 02:30 on Mar 8 skips to Mar 9 02:30 EDT (06:30Z)
  assert.equal(
    new Date(
      nextCronRun('30 2 * * *', Date.parse('2026-03-08T06:00:00.000Z'), 'America/New_York'),
    ).toISOString(),
    '2026-03-09T06:30:00.000Z',
  );
  // 03:00 on Mar 8 exists (07:00Z)
  assert.equal(
    new Date(
      nextCronRun('0 3 * * *', Date.parse('2026-03-08T06:00:00.000Z'), 'America/New_York'),
    ).toISOString(),
    '2026-03-08T07:00:00.000Z',
  );

  // Human-readable bilingual descriptions
  assert.equal(describeCron('0 * * * *', 'zh'), '每小时整点');
  assert.equal(describeCron('0 * * * *', 'en'), 'Every hour');
  assert.equal(describeCron('0 9 * * *', 'zh'), '每天 09:00');
  assert.equal(describeCron('0 9 * * 1', 'en'), 'Every Mon at 09:00');
  assert.equal(describeCron('*/15 * * * *', 'zh'), '每 15 分钟');

  // Strict invalid syntax rejection
  const invalidExprs = [
    '',
    '   ',
    '* * * *',
    '* * * * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 0 * *',
    '* * 32 * *',
    '* * * 0 *',
    '* * * 13 *',
    '* * * * 8',
    '*/0 * * * *',
    '*/61 * * * *',
    '10-5 * * * *',
    '1,,2 * * * *',
    '1, * * * *',
    '5/15 * * * *',
    'abc * * * *',
    '0 0 31 2 *', // Feb 31 impossible
    '0 0 31 4,6,9,11 *', // 31st in 30-day months impossible
  ];
  for (const bad of invalidExprs) {
    assert.throws(
      () => parseCronExpression(bad),
      CronScheduleError,
      `Expected CronScheduleError for "${bad}"`,
    );
  }

  assert.throws(() => validateTimezone('Mars/Olympus'), CronScheduleError);
  assert.throws(() => validateRunAt('not-a-date'), CronScheduleError);
  assert.throws(() => validateRunAt('2026-12-31 09:00:00'), CronScheduleError);
  assert.equal(validateRunAt('2026-12-31T09:00:00+08:00'), '2026-12-31T01:00:00.000Z');
});

test('SQLite store enforces plugin-data/cron/cron.sqlite WAL 0600, schema columns, and 50-run rolling retention', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-cron-store-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const store = new CronStore(stateDir);
  t.after(() => store.close());

  assert.equal(store.file, join(stateDir, 'plugin-data', 'cron', 'cron.sqlite'));
  assert.equal(existsSync(store.file), true);
  assert.equal(statSync(store.dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(store.file).mode & 0o777, 0o600);

  // Inspect raw SQLite WAL & exact required schema columns
  const inspector = new DatabaseSync(store.file);
  t.after(() => inspector.close());
  const journalRow = inspector.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
  assert.equal(journalRow.journal_mode.toLowerCase(), 'wal');

  const jobCols = (
    inspector.prepare('PRAGMA table_info(cron_jobs)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const required of [
    'id',
    'name',
    'enabled',
    'kind',
    'cron_expr',
    'run_at',
    'timezone',
    'target_mode',
    'session_id',
    'agent',
    'cwd',
    'device_id',
    'prompt',
    'permission_mode',
    'max_runs',
    'run_count',
    'next_run_at',
    'last_run_at',
    'last_status',
    'last_error',
    'created_at',
    'updated_at',
  ]) {
    assert.ok(jobCols.includes(required), `cron_jobs missing column: ${required}`);
  }

  const runCols = (
    inspector.prepare('PRAGMA table_info(cron_runs)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const required of [
    'id',
    'job_id',
    'trigger',
    'status',
    'session_id',
    'request_id',
    'started_at',
    'finished_at',
    'duration_ms',
    'error',
  ]) {
    assert.ok(runCols.includes(required), `cron_runs missing column: ${required}`);
  }

  const nowIso = new Date().toISOString();
  const job = store.insertJob({
    name: 'Retention Test',
    enabled: true,
    kind: 'cron',
    cron: '0 * * * *',
    runAt: null,
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'claude.000000000000000000000000.s1',
    agent: null,
    cwd: null,
    deviceId: null,
    prompt: 'Ping',
    permissionMode: null,
    maxRuns: null,
    misfirePolicy: 'skip',
    nextRunAt: new Date(Date.now() + 60_000).toISOString(),
    ownerId: null,
    nowIso,
  });

  // Insert 65 runs -> verify strict 50-row rolling cap keeping latest runs
  const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
  for (let i = 1; i <= 65; i++) {
    const ts = new Date(baseMs + i * 1000).toISOString();
    store.insertRun({
      id: `run-${String(i).padStart(3, '0')}`,
      jobId: job.id,
      trigger: 'schedule',
      status: 'succeeded',
      sessionId: job.sessionId,
      requestId: `req-${i}`,
      startedAt: ts,
      finishedAt: ts,
      durationMs: i,
      error: null,
    });
  }

  const retained = store.listRuns(job.id, 50);
  assert.equal(retained.length, 50);
  assert.equal(retained[0]!.id, 'run-065');
  assert.equal(retained[49]!.id, 'run-016');

  // Stale 'running' recovery after unclean exit
  store.insertRun({
    id: 'run-stale',
    jobId: job.id,
    trigger: 'schedule',
    status: 'running',
    sessionId: job.sessionId,
    requestId: 'req-stale',
    startedAt: new Date(baseMs + 70_000).toISOString(),
    finishedAt: null,
    durationMs: null,
    error: null,
  });
  store.updateJobRuntimeState(job.id, { lastStatus: 'running', updatedAt: nowIso });
  assert.equal(store.recoverStaleRuns(new Date(baseMs + 80_000).toISOString()), 1);
  assert.equal(store.getRun('run-stale')?.status, 'failed');
  assert.equal(store.getJob(job.id)?.lastStatus, 'failed');
});

test('CronEngine enforces reentrancy lock, misfire policies, maxRuns auto-disable, anti-escalation, and clean timer/DB close', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-cron-engine-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  let fakeNowMs = Date.parse('2026-06-01T09:00:00.000Z');
  let sendCalls = 0;
  let releaseFirstSend!: () => void;
  let blockNextSend = false;

  const store = new CronStore(stateDir);
  const host = createStubHost(stateDir, {
    async sendSystemMessage(sessionId) {
      sendCalls++;
      if (blockNextSend) {
        blockNextSend = false;
        await new Promise<void>((resolveFn) => {
          releaseFirstSend = resolveFn;
        });
      }
      return { nativeId: sessionId, sessionId };
    },
  });

  const engine = new CronEngine(store, host, {
    now: () => fakeNowMs,
    misfireGraceMs: 60_000,
    maxTimerSliceMs: 3_600_000,
  });
  engine.start();
  t.after(async () => {
    await engine.close();
  });

  // Zero active timers when no jobs exist
  assert.equal(engine.diagnostics().hasActiveTimer, false);

  // 1. Anti-escalation guards
  await assert.rejects(
    () =>
      engine.createJob({
        name: 'Bad Escalation Existing',
        kind: 'cron',
        cron: '0 * * * *',
        timezone: 'UTC',
        targetMode: 'existing-session',
        sessionId: 'claude.000000000000000000000000.s1',
        permissionMode: 'bypassPermissions',
        prompt: 'Hi',
      }),
    { code: 'permission_escalation_denied' },
  );
  await assert.rejects(
    () =>
      engine.createJob({
        name: 'Bad Escalation New',
        kind: 'cron',
        cron: '0 * * * *',
        timezone: 'UTC',
        targetMode: 'new-session',
        agent: 'claude',
        cwd: stateDir,
        permissionMode: 'bypassPermissions',
        prompt: 'Hi',
      }),
    { code: 'permission_escalation_denied' },
  );

  // 2. Per-job reentrancy concurrency lock
  const lockJob = await engine.createJob({
    name: 'Reentrancy Lock Job',
    kind: 'cron',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'claude.000000000000000000000000.s1',
    prompt: 'Check status',
    maxRuns: 2,
  });
  assert.equal(engine.diagnostics().hasActiveTimer, true);

  blockNextSend = true;
  const firstRunPromise = engine.runJobNow(lockJob.id);
  // Immediately invoke overlapping concurrent trigger while first is in-flight
  const secondResult = await engine.runJobNow(lockJob.id);
  assert.equal(secondResult.run.status, 'skipped');
  assert.match(secondResult.run.error ?? '', /still in progress/i);
  assert.equal(sendCalls, 1);

  // Release first run -> finishes cleanly and increments runCount to 1 (skipped did not increment)
  releaseFirstSend();
  const firstResult = await firstRunPromise;
  assert.equal(firstResult.run.status, 'succeeded');
  assert.equal(firstResult.job.runCount, 1);
  assert.equal(firstResult.job.enabled, true);

  // 3. maxRuns auto-disable on 2nd real run
  const thirdResult = await engine.runJobNow(lockJob.id);
  assert.equal(thirdResult.run.status, 'succeeded');
  assert.equal(thirdResult.job.runCount, 2);
  assert.equal(thirdResult.job.enabled, false);
  assert.equal(thirdResult.job.nextRunAt, null);

  // Cannot re-enable without raising maxRuns
  await assert.rejects(() => engine.updateJob(lockJob.id, { enabled: true }), {
    code: 'cron_max_runs_reached',
  });

  // 4. Misfire policies (skip vs run-once) after simulated 2-hour sleep
  sendCalls = 0;
  const skipJob = await engine.createJob({
    name: 'Misfire Skip Job',
    kind: 'cron',
    cron: '*/10 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'claude.000000000000000000000000.s1',
    prompt: 'Skip me when stale',
    misfirePolicy: 'skip',
  });
  const catchupJob = await engine.createJob({
    name: 'Misfire Catchup Job',
    kind: 'cron',
    cron: '*/10 * * * *',
    timezone: 'UTC',
    targetMode: 'existing-session',
    sessionId: 'claude.000000000000000000000000.s1',
    prompt: 'Catch up once',
    misfirePolicy: 'run-once',
  });
  // Both initially scheduled for 09:10:00Z; simulate laptop sleep until 11:05:00Z (115m late)
  fakeNowMs = Date.parse('2026-06-01T11:05:00.000Z');
  await engine.tick();
  await engine.waitForIdle();

  const skipAfter = store.requireJob(skipJob.id);
  assert.equal(skipAfter.runCount, 0);
  assert.equal(skipAfter.lastStatus, 'skipped');
  assert.equal(skipAfter.nextRunAt, '2026-06-01T11:10:00.000Z');

  const catchupAfter = store.requireJob(catchupJob.id);
  assert.equal(catchupAfter.runCount, 1);
  assert.equal(catchupAfter.lastStatus, 'succeeded');
  assert.equal(catchupAfter.nextRunAt, '2026-06-01T11:10:00.000Z');
  assert.equal(sendCalls, 1);

  // 5. Clean shutdown: zero active timers and closed DB handle
  await engine.close();
  const diag = engine.diagnostics();
  assert.equal(diag.closed, true);
  assert.equal(diag.running, false);
  assert.equal(diag.hasActiveTimer, false);
  assert.equal(diag.activeExecutionCount, 0);
  assert.equal(store.isClosed(), true);
});

test(
  'Real PierService E2E: absolute module load, live background one-shot wakeup precision, busy/offline tolerance, new-session, ACL, CLI, progressive skill, MCP & Playwright 1440/390 light/dark UI',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-cron-e2e-'));
    const stateDir = join(root, 'state');
    const homeDir = join(root, 'home');
    const workDir = join(root, 'workspace');
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(join(homeDir, '.agents', 'skills'), { recursive: true }),
      mkdir(workDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    // 1. Verify absolute module path loading through daemon's real loadServerPlugins
    const loadedPlugins = await loadServerPlugins(stateDir, {
      ...process.env,
      PIER_PLUGINS: cronPluginDir,
    });
    assert.equal(loadedPlugins.length, 1);
    assert.equal(loadedPlugins[0]!.id, 'cron');

    const nowIso = new Date().toISOString();
    const mock = createMockAdapter('claude', [
      {
        nativeId: 'idle-sess',
        title: 'Release Watch Session',
        cwd: workDir,
        updatedAt: nowIso,
        activity: { state: 'idle' },
      },
      {
        nativeId: 'busy-sess',
        title: 'Busy Running Session',
        cwd: workDir,
        updatedAt: nowIso,
        activity: { state: 'running' },
      },
    ]);

    const policy: HubAuthPolicy = {
      async resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (req.headers.authorization === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        return undefined;
      },
    };

    const hub = await createPierHub({
      stateDir,
      webRoot: resolve('apps/web/dist'),
      policy,
      bindings: [{ adapter: mock.adapter, source: workDir, label: 'Claude Code' }],
      plugins: [loadedPlugins[0]!],
    });
    t.after(() => hub.close());

    const baseUrl = await hub.listen();
    const adminApi = new PierClient({ baseUrl, token: hub.masterToken });
    const adminCron = new CronClient(adminApi);
    const aliceCron = new CronClient(new PierClient({ baseUrl, token: 'alice-tok' }));
    const bobCron = new CronClient(new PierClient({ baseUrl, token: 'bob-tok' }));

    const listedSessions = (await adminApi.list()).sessions;
    const idleSessionId = listedSessions.find((s) => s.nativeId === 'idle-sess')!.id;
    const busySessionId = listedSessions.find((s) => s.nativeId === 'busy-sess')!.id;

    // 2. Real background scheduled one-shot wakeup E2E + precision measurement
    const scheduledTargetMs = Date.now() + 450;
    const scheduledPrompt = 'Automated one-shot wake check';
    const { job: onceJob } = await adminCron.create({
      name: 'Live One-Shot Wake',
      kind: 'once',
      runAt: new Date(scheduledTargetMs).toISOString(),
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: idleSessionId,
      prompt: scheduledPrompt,
    });
    assert.equal(onceJob.enabled, true);
    assert.equal(onceJob.nextRunAt, new Date(scheduledTargetMs).toISOString());

    // Wait up to 4s for background timer to wake target session automatically
    const deadline = Date.now() + 4000;
    while (mock.delivered.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(mock.delivered.length, 1, 'Background timer did not wake target session');
    assert.equal(mock.delivered[0]!.nativeId, 'idle-sess');
    assert.equal(mock.delivered[0]!.text, scheduledPrompt);
    const scheduleJitterMs = mock.delivered[0]!.atMs - scheduledTargetMs;
    assert.ok(
      scheduleJitterMs >= -50 && scheduleJitterMs < 1500,
      `Unexpected scheduling jitter: ${scheduleJitterMs}ms`,
    );

    // Wait briefly for DB commit after send resolves
    let settledOnce = (await adminCron.get(onceJob.id)).job;
    for (let i = 0; i < 40 && settledOnce.lastStatus !== 'succeeded'; i++) {
      await new Promise((r) => setTimeout(r, 25));
      settledOnce = (await adminCron.get(onceJob.id)).job;
    }
    assert.equal(settledOnce.enabled, false, 'One-shot job must auto-disable after scheduled run');
    assert.equal(settledOnce.nextRunAt, null);
    assert.equal(settledOnce.runCount, 1);
    assert.equal(settledOnce.lastStatus, 'succeeded');

    const onceHistory = await adminCron.history(onceJob.id);
    assert.equal(onceHistory.runs.length, 1);
    assert.equal(onceHistory.runs[0]!.trigger, 'schedule');
    assert.equal(onceHistory.runs[0]!.status, 'succeeded');
    assert.equal(onceHistory.runs[0]!.sessionId, idleSessionId);

    // 3. Busy session & offline remote device fault tolerance (must record failed, never crash Hub)
    const { job: busyJob } = await adminCron.create({
      name: 'Busy Target Probe',
      kind: 'cron',
      cron: '0 9 * * *',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: busySessionId,
      prompt: 'Ping busy session',
    });
    const busyRun = await adminCron.run(busyJob.id);
    assert.equal(busyRun.run.status, 'failed');
    assert.match(busyRun.run.error ?? '', /busy/i);
    assert.equal(busyRun.job.lastStatus, 'failed');

    // Enroll an offline remote device + session owned by alice
    const aliceDeviceId = randomUUID();
    const aliceLocalSessionId = 'claude.0123456789abcdef01234567.alice-1';
    await hub.hub.store.enroll(aliceDeviceId, 'Alice Offline Laptop', 'tok-alice-dev', 'alice');
    await hub.hub.store.snapshot(
      aliceDeviceId,
      [
        {
          id: aliceLocalSessionId,
          nativeId: 'alice-1',
          agent: 'claude',
          title: 'Alice Remote Session',
          cwd: '/alice/work',
          updatedAt: nowIso,
          activity: { state: 'idle' },
        },
      ],
      [],
    );
    await adminApi.refreshCatalog();
    const aliceRemoteSessionId = remoteSession(aliceDeviceId, aliceLocalSessionId);

    const { job: offlineJob } = await adminCron.create({
      name: 'Offline Device Probe',
      kind: 'cron',
      cron: '0 10 * * *',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: aliceRemoteSessionId,
      prompt: 'Ping offline remote device',
    });
    const offlineRun = await adminCron.run(offlineJob.id);
    assert.equal(offlineRun.run.status, 'failed');
    assert.match(offlineRun.run.error ?? '', /offline/i);

    // 4. New-session mode E2E (with allowed non-elevated permissionMode)
    const { job: newSessJob } = await adminCron.create({
      name: 'Nightly Fresh Session',
      kind: 'cron',
      cron: '0 2 * * *',
      timezone: 'UTC',
      targetMode: 'new-session',
      agent: 'claude',
      cwd: workDir,
      permissionMode: 'acceptEdits',
      prompt: 'Run nightly repository audit',
    });
    const newSessRun = await adminCron.run(newSessJob.id);
    assert.equal(newSessRun.run.status, 'succeeded');
    assert.ok(newSessRun.run.sessionId, 'New-session run should record created sessionId');
    assert.equal(mock.created.length, 1);
    assert.equal(mock.created[0]!.permissionMode, 'acceptEdits');

    // 5. Multi-tenant & Share Guest ACL isolation
    const shareGrant = await hub.issueSessionGrant(idleSessionId);
    const guestApi = new PierClient({ baseUrl, token: shareGrant.token });
    await assert.rejects(() => guestApi.requestJson('/api/plugins/cron/jobs'), { status: 403 });

    // Alice can schedule a job on her own remote session, Bob cannot see/run/delete it or target it
    const { job: aliceJob } = await aliceCron.create({
      name: 'Alice Personal Check',
      kind: 'cron',
      cron: '0 8 * * *',
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: aliceRemoteSessionId,
      prompt: 'Alice check',
    });
    assert.equal(aliceJob.ownerId, 'alice');
    await assert.rejects(
      () =>
        aliceCron.create({
          name: 'Alice Forbidden Local',
          kind: 'cron',
          cron: '0 8 * * *',
          timezone: 'UTC',
          targetMode: 'existing-session',
          sessionId: idleSessionId,
          prompt: 'Should be blocked',
        }),
      { status: 403 },
    );
    const bobList = await bobCron.list();
    assert.equal(bobList.jobs.length, 0);
    await assert.rejects(() => bobCron.get(aliceJob.id), { status: 403 });
    await assert.rejects(() => bobCron.run(aliceJob.id), { status: 403 });
    await assert.rejects(() => bobCron.remove(aliceJob.id), { status: 403 });

    // Clean up temporary test jobs before CLI / MCP / UI phases
    for (const id of [onceJob.id, busyJob.id, offlineJob.id, newSessJob.id, aliceJob.id]) {
      await adminCron.remove(id);
    }

    // 6. CLI E2E + Semantic Exit Codes
    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      PIER_STATE_DIR: stateDir,
      PIER_PORT: new URL(baseUrl).port,
      PIER_PLUGINS: cronPluginDir,
    };

    const addCli = await runCli(
      [
        'cron',
        'add',
        '--name',
        'CLI Hourly Sync',
        '--cron',
        '0 * * * *',
        '--tz',
        'Asia/Shanghai',
        '--session',
        idleSessionId,
        '--prompt',
        'CLI scheduled sync check',
        '--json',
      ],
      cliEnv,
    );
    assert.equal(addCli.exitCode, 0, addCli.stderr);
    const cliJobId = (JSON.parse(addCli.stdout) as { job: { id: string } }).job.id;

    const listCli = await runCli(['cron', 'list', '--json'], cliEnv);
    assert.equal(listCli.exitCode, 0, listCli.stderr);
    assert.ok(
      (JSON.parse(listCli.stdout) as { jobs: Array<{ id: string }> }).jobs.some(
        (j) => j.id === cliJobId,
      ),
    );

    const pauseCli = await runCli(['cron', 'pause', cliJobId, '--json'], cliEnv);
    assert.equal(pauseCli.exitCode, 0, pauseCli.stderr);
    assert.equal((JSON.parse(pauseCli.stdout) as { job: { enabled: boolean } }).job.enabled, false);

    const resumeCli = await runCli(['cron', 'resume', cliJobId, '--json'], cliEnv);
    assert.equal(resumeCli.exitCode, 0, resumeCli.stderr);
    assert.equal((JSON.parse(resumeCli.stdout) as { job: { enabled: boolean } }).job.enabled, true);

    const runCliRes = await runCli(['cron', 'run', cliJobId, '--json'], cliEnv);
    assert.equal(runCliRes.exitCode, 0, runCliRes.stderr);
    assert.equal(
      (JSON.parse(runCliRes.stdout) as { run: { status: string } }).run.status,
      'succeeded',
    );

    const histCli = await runCli(['cron', 'history', cliJobId, '--limit', '5', '--json'], cliEnv);
    assert.equal(histCli.exitCode, 0, histCli.stderr);
    assert.equal((JSON.parse(histCli.stdout) as { runs: unknown[] }).runs.length, 1);

    // Semantic exit codes: invalid cron -> 2, unknown ID -> 3
    const invalidCronCli = await runCli(
      [
        'cron',
        'add',
        '--name',
        'Invalid',
        '--cron',
        '99 * * * *',
        '--session',
        idleSessionId,
        '--prompt',
        'Bad',
      ],
      cliEnv,
    );
    assert.equal(invalidCronCli.exitCode, 2);

    const notFoundCli = await runCli(['cron', 'remove', 'nonexistent-cron-id'], cliEnv);
    assert.equal(notFoundCli.exitCode, 3);

    const rmCli = await runCli(['cron', 'remove', cliJobId, '--json'], cliEnv);
    assert.equal(rmCli.exitCode, 0, rmCli.stderr);
    assert.equal((JSON.parse(rmCli.stdout) as { deleted: boolean }).deleted, true);

    // 7. Progressive Skill Materialization via `pier plugin add` / `remove`
    const skillStateDir = join(root, 'skill-state');
    const skillEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      PIER_STATE_DIR: skillStateDir,
    };
    delete skillEnv.PIER_PLUGINS;
    delete skillEnv.PIER_PLUGINS_CONFIG;
    const pluginAddRes = await runCli(['plugin', 'add', cronPluginDir], skillEnv);
    assert.equal(pluginAddRes.exitCode, 0, pluginAddRes.stderr);
    const materializedSkillPath = join(homeDir, '.agents', 'skills', 'pier-cron', 'SKILL.md');
    assert.equal(existsSync(materializedSkillPath), true);
    const materializedSkill = await readFile(materializedSkillPath, 'utf8');
    assert.match(materializedSkill, /<!-- pier-managed-skill: plugin=cron@/);
    assert.match(materializedSkill, /cron_upsert/);
    const skillPrintRes = await runCli(['skill', 'print'], skillEnv);
    assert.equal(skillPrintRes.exitCode, 0, skillPrintRes.stderr);
    assert.match(skillPrintRes.stdout, /@ai-pier\/plugin-cron/);
    const pluginRmRes = await runCli(['plugin', 'remove', 'cron'], skillEnv);
    assert.equal(pluginRmRes.exitCode, 0, pluginRmRes.stderr);
    assert.equal(existsSync(materializedSkillPath), false);

    // 8. Real MCP Stdio E2E (read-only vs read-write)
    const mcpRead = new Client({ name: 'cron-mcp-read', version: '1' });
    await mcpRead.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliEntry, 'mcp', '--access', 'read'],
        env: {
          HOME: homeDir,
          PIER_STATE_DIR: stateDir,
          PIER_PORT: new URL(baseUrl).port,
        },
        stderr: 'pipe',
      }),
    );
    try {
      const readListed = (await mcpRead.listTools()).tools.map((tool) => tool.name);
      assert.ok(readListed.includes('pier_tools_search'));
      assert.equal(
        readListed.some((name) => name.startsWith('cron_')),
        false,
      );
      const readSearch = await mcpRead.callTool({
        name: 'pier_tools_search',
        arguments: { prefix: 'cron_', limit: 20 },
      });
      const readTools = (
        (
          JSON.parse(
            (readSearch.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}',
          ) as { tools?: Array<{ name: string }> }
        ).tools ?? []
      )
        .map((tool) => tool.name)
        .sort();
      assert.deepEqual(readTools, ['cron_history', 'cron_list']);
    } finally {
      await mcpRead.close();
    }

    const mcpRw = new Client({ name: 'cron-mcp-rw', version: '1' });
    await mcpRw.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliEntry, 'mcp', '--access', 'read-write'],
        env: {
          HOME: homeDir,
          PIER_STATE_DIR: stateDir,
          PIER_PORT: new URL(baseUrl).port,
        },
        stderr: 'pipe',
      }),
    );
    try {
      const rwListed = (await mcpRw.listTools()).tools.map((tool) => tool.name);
      assert.ok(rwListed.includes('pier_tools_search'));
      assert.ok(rwListed.includes('pier_tool_call'));
      const rwSearch = await mcpRw.callTool({
        name: 'pier_tools_search',
        arguments: { prefix: 'cron_', limit: 20 },
      });
      const rwTools = (
        (
          JSON.parse(
            (rwSearch.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}',
          ) as { tools?: Array<{ name: string }> }
        ).tools ?? []
      )
        .map((tool) => tool.name)
        .sort();
      assert.deepEqual(rwTools, [
        'cron_history',
        'cron_list',
        'cron_remove',
        'cron_run',
        'cron_toggle',
        'cron_upsert',
      ]);

      const upsertRes = await mcpRw.callTool({
        name: 'cron_upsert',
        arguments: {
          name: 'MCP Weekly Digest',
          kind: 'cron',
          cron: '0 9 * * 1',
          timezone: 'UTC',
          targetMode: 'existing-session',
          sessionId: idleSessionId,
          prompt: 'Generate weekly digest via MCP',
        },
      });
      assert.equal(upsertRes.isError, undefined);
      const mcpJobId = (
        JSON.parse((upsertRes.content as Array<{ text: string }>)[0]!.text) as {
          job: { id: string };
        }
      ).job.id;

      const toggleRes = await mcpRw.callTool({
        name: 'cron_toggle',
        arguments: { id: mcpJobId, enabled: false },
      });
      assert.equal(toggleRes.isError, undefined);
      assert.equal(
        (
          JSON.parse((toggleRes.content as Array<{ text: string }>)[0]!.text) as {
            job: { enabled: boolean };
          }
        ).job.enabled,
        false,
      );

      const runRes = await mcpRw.callTool({ name: 'cron_run', arguments: { id: mcpJobId } });
      assert.equal(runRes.isError, undefined);
      assert.equal(
        (
          JSON.parse((runRes.content as Array<{ text: string }>)[0]!.text) as {
            run: { status: string };
          }
        ).run.status,
        'succeeded',
      );

      const histRes = await mcpRw.callTool({
        name: 'cron_history',
        arguments: { id: mcpJobId, limit: 10 },
      });
      assert.equal(histRes.isError, undefined);
      assert.equal(
        (
          JSON.parse((histRes.content as Array<{ text: string }>)[0]!.text) as {
            runs: unknown[];
          }
        ).runs.length,
        1,
      );

      const listRes = await mcpRw.callTool({ name: 'cron_list', arguments: {} });
      assert.equal(listRes.isError, undefined);
      assert.ok(
        (
          JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text) as {
            jobs: Array<{ id: string }>;
          }
        ).jobs.some((j) => j.id === mcpJobId),
      );

      const delRes = await mcpRw.callTool({ name: 'cron_remove', arguments: { id: mcpJobId } });
      assert.equal(delRes.isError, undefined);
    } finally {
      await mcpRw.close();
    }

    // 9. Playwright Full Interactive UI E2E: Desktop (1440px) & Mobile (390px), Light & Dark
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const browserErrors: string[] = [];
    page.on('pageerror', (err) => browserErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') browserErrors.push(msg.text());
    });

    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(idleSessionId)}`,
    );

    // Open Automations workspace view from nav rail
    const navTab = page.locator('[data-workspace-view-tab="automations"]');
    await navTab.waitFor({ state: 'visible', timeout: 15_000 });
    await navTab.click();
    await page.waitForSelector('[data-testid="pier-cron-view"]', { timeout: 10_000 });
    await page.waitForSelector('[data-testid="cron-empty-state"]', { timeout: 10_000 });

    // Create a job via modal with preset button
    await page.locator('[data-testid="cron-new-job-btn"]').click();
    await page.waitForSelector('[data-testid="cron-editor-modal"]', { timeout: 5_000 });
    await page.locator('[data-testid="cron-field-name"]').fill('每日巡检日报');
    await page.locator('[data-testid="cron-preset-daily9"]').click();
    assert.equal(await page.locator('[data-testid="cron-field-expr"]').inputValue(), '0 9 * * *');
    await page
      .locator('[data-testid="cron-field-prompt"]')
      .fill('汇总过去 24 小时仓库提交与构建状态，并标注阻塞项。');
    await page.locator('[data-testid="cron-editor-submit"]').click();
    await page.locator('[data-testid="cron-editor-modal"]').waitFor({ state: 'detached' });

    // Verify card appeared and extract its ID
    const firstCard = page.locator('[data-testid^="cron-job-card-"]').first();
    await firstCard.waitFor({ state: 'visible', timeout: 10_000 });
    const uiJobId = (await firstCard.getAttribute('data-job-id'))!;
    assert.ok(uiJobId);

    // Run now via UI -> verify succeeded & history expansion
    await page.locator(`[data-testid="cron-run-${uiJobId}"]`).click();
    await page.waitForFunction(
      (id) => {
        const el = document.querySelector(`[data-testid="cron-last-status-${id}"]`);
        return Boolean(el && /成功|Succeeded/.test(el.textContent ?? ''));
      },
      uiJobId,
      { timeout: 10_000 },
    );

    // Expand run history (shows last 20 runs)
    await page.locator(`[data-testid="cron-history-toggle-${uiJobId}"]`).click();
    await page.waitForSelector(`[data-testid="cron-history-panel-${uiJobId}"] li`, {
      timeout: 10_000,
    });

    // Helper: assert zero horizontal overflow
    const assertNoHorizontalOverflow = async (label: string) => {
      const metrics = await page.evaluate(() => ({
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        viewScrollWidth: document.querySelector('[data-testid="pier-cron-view"]')?.scrollWidth ?? 0,
        viewClientWidth: document.querySelector('[data-testid="pier-cron-view"]')?.clientWidth ?? 0,
      }));
      assert.ok(
        metrics.docScrollWidth <= metrics.innerWidth + 1,
        `${label}: document horizontal overflow (${metrics.docScrollWidth} > ${metrics.innerWidth})`,
      );
      assert.ok(
        metrics.viewScrollWidth <= metrics.viewClientWidth + 1,
        `${label}: cron view horizontal overflow (${metrics.viewScrollWidth} > ${metrics.viewClientWidth})`,
      );
    };

    // Desktop 1440px Light check (+ optional screenshot)
    await assertNoHorizontalOverflow('desktop-1440-light');
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true });
      await page.screenshot({ path: join(screenshotDir, 'desktop-1440-light.png') });
    }

    // Toggle pause & resume via UI switch
    const toggleSwitch = page.locator(`[data-testid="cron-toggle-${uiJobId}"]`);
    await toggleSwitch.click({ force: true });
    await page.waitForFunction(
      (id) =>
        (document.querySelector(`[data-testid="cron-toggle-${id}"]`) as HTMLInputElement | null)
          ?.checked === false,
      uiJobId,
    );
    await toggleSwitch.click({ force: true });
    await page.waitForFunction(
      (id) =>
        (document.querySelector(`[data-testid="cron-toggle-${id}"]`) as HTMLInputElement | null)
          ?.checked === true,
      uiJobId,
    );

    // Verify target session jump link navigates back to Console, then return to Automations
    await page.locator(`[data-testid="cron-jump-session-${uiJobId}"]`).click();
    await page.waitForSelector('aside.sidebar', { timeout: 10_000 });
    await navTab.click();
    await page.waitForSelector(`[data-testid="cron-job-card-${uiJobId}"]`, { timeout: 10_000 });
    // Keep-alive <Activity> preserves expanded run history state across view switches;
    // verify it remains open on return and toggling collapse -> re-expand works cleanly.
    const historyToggle = page.locator(`[data-testid="cron-history-toggle-${uiJobId}"]`);
    assert.equal(await historyToggle.getAttribute('aria-expanded'), 'true');
    await page.waitForSelector(`[data-testid="cron-history-panel-${uiJobId}"] li`, {
      timeout: 10_000,
    });
    await historyToggle.click();
    await page
      .locator(`[data-testid="cron-history-panel-${uiJobId}"]`)
      .waitFor({ state: 'detached' });
    await historyToggle.click();
    await page.waitForSelector(`[data-testid="cron-history-panel-${uiJobId}"] li`, {
      timeout: 10_000,
    });

    // Switch to Dark theme & wait for button/switch transitions to settle
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
    });
    await page.waitForTimeout(220);
    await assertNoHorizontalOverflow('desktop-1440-dark');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-1440-dark.png') });
    }

    await page.locator(`[data-testid="cron-edit-${uiJobId}"]`).click();
    await page.waitForSelector('[data-testid="cron-editor-modal"]', { timeout: 5_000 });
    await page.waitForTimeout(120);
    await assertNoHorizontalOverflow('desktop-1440-dark-modal');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-1440-dark-modal.png') });
    }
    await page.locator('[data-testid="cron-editor-cancel"]').click();
    await page.locator('[data-testid="cron-editor-modal"]').waitFor({ state: 'detached' });

    // Mobile 390px Dark check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(220);
    await assertNoHorizontalOverflow('mobile-390-dark');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-390-dark.png') });
    }

    // Mobile 390px Light check (+ modal bottom-sheet check)
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
    });
    await page.waitForTimeout(220);
    await assertNoHorizontalOverflow('mobile-390-light');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-390-light.png') });
    }

    await page.locator(`[data-testid="cron-edit-${uiJobId}"]`).click();
    await page.waitForSelector('[data-testid="cron-editor-modal"]', { timeout: 5_000 });
    await page.waitForTimeout(120);
    await assertNoHorizontalOverflow('mobile-390-light-modal');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-390-light-modal.png') });
    }
    await page.locator('[data-testid="cron-editor-cancel"]').click();
    await page.locator('[data-testid="cron-editor-modal"]').waitFor({ state: 'detached' });

    // Delete job via UI confirm flow
    await page.locator(`[data-testid="cron-delete-${uiJobId}"]`).click();
    await page.locator(`[data-testid="cron-delete-confirm-${uiJobId}"]`).click();
    await page.waitForSelector('[data-testid="cron-empty-state"]', { timeout: 10_000 });

    assert.deepEqual(browserErrors, [], `Browser console/page errors: ${browserErrors.join('; ')}`);
  },
);
