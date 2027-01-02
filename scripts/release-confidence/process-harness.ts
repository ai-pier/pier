// Isolated daemon lifecycle & Linux /proc steady-state telemetry helpers.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { SendJournal } from '../../apps/daemon/src/journal.ts';

export interface OfficialPluginSpec {
  readonly id: string;
  readonly module: string;
  readonly options?: Readonly<Record<string, unknown>>;
}

export function buildAllOfficialPluginManifest(repoRoot: string): OfficialPluginSpec[] {
  return [
    { id: 'matters', module: resolve(repoRoot, 'plugins/matters/src/index.ts') },
    {
      id: 'terminal',
      module: resolve(repoRoot, 'plugins/terminal/src/index.ts'),
      options: { shell: '/bin/sh' },
    },
    { id: 'preview', module: resolve(repoRoot, 'plugins/preview/src/index.ts') },
    { id: 'usage', module: resolve(repoRoot, 'plugins/usage/src/index.ts') },
    { id: 'files', module: resolve(repoRoot, 'plugins/files/src/index.ts') },
    { id: 'git', module: resolve(repoRoot, 'plugins/git/src/index.ts') },
    { id: 'screen', module: resolve(repoRoot, 'plugins/screen/src/index.ts') },
    { id: 'cron', module: resolve(repoRoot, 'plugins/cron/src/index.ts') },
    { id: 'notify', module: resolve(repoRoot, 'plugins/notify/src/index.ts') },
    { id: 'sync', module: resolve(repoRoot, 'plugins/sync/src/index.ts') },
    { id: 'succession', module: resolve(repoRoot, 'plugins/succession/src/index.ts') },
    { id: 'world', module: resolve(repoRoot, 'plugins/world/src/index.ts') },
    { id: 'eval', module: resolve(repoRoot, 'plugins/eval/src/index.ts') },
    { id: 'briefing', module: resolve(repoRoot, 'plugins/briefing/src/index.ts') },
    { id: 'captain', module: resolve(repoRoot, 'plugins/captain/src/index.ts') },
    { id: 'standby', module: resolve(repoRoot, 'plugins/standby/src/index.ts') },
  ];
}

export function buildAllWorkspaceOfficialPluginManifest(repoRoot: string): OfficialPluginSpec[] {
  return buildAllOfficialPluginManifest(repoRoot);
}

export async function findFreePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Unable to allocate an ephemeral localhost port');
  }
  const { port } = address;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

export async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 25_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  const detail = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

export interface SpawnIsolatedDaemonOptions {
  repoRoot: string;
  stateDir: string;
  homeDir: string;
  projectDir: string;
  port?: number;
  runtimeConfig?: string;
  postgres?: {
    entryScript: string;
    databaseUrl: string;
    schema: string;
    readToken: () => Promise<string>;
  };
  logLevel?: string;
  readyTimeoutMs?: number;
  onSpawned?: (handle: Pick<SpawnedPierDaemon, 'pid' | 'stopGracefully'>) => void;
}

export interface SpawnedPierDaemon {
  child: ChildProcess;
  pid: number;
  port: number;
  baseUrl: string;
  token: string;
  startupMs: number;
  env: NodeJS.ProcessEnv;
  stderr(): string;
  stdout(): string;
  stderrErrorCount(): number;
  stopGracefully(timeoutMs?: number): Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    elapsedMs: number;
  }>;
}

export async function spawnIsolatedPierServe(
  options: SpawnIsolatedDaemonOptions,
): Promise<SpawnedPierDaemon> {
  const port = options.port && options.port > 0 ? options.port : await findFreePort();
  const claudeHome = join(options.homeDir, 'claude');
  const codexHome = join(options.homeDir, 'codex');
  await Promise.all([
    mkdir(options.stateDir, { recursive: true, mode: 0o700 }),
    mkdir(claudeHome, { recursive: true }),
    mkdir(codexHome, { recursive: true }),
  ]);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.homeDir,
    PIER_STATE_DIR: options.stateDir,
    PIER_PORT: String(port),
    PIER_HOST: '127.0.0.1',
    PIER_PROJECTS: JSON.stringify([options.projectDir]),
    PIER_CLAUDE_HOME: claudeHome,
    CODEX_HOME: codexHome,
    PIER_CODEX_ENDPOINT: 'unix://' + join(options.stateDir, 'inactive-codex.sock'),
    PIER_LOG_LEVEL: options.logLevel ?? 'warn',
  };
  if (options.runtimeConfig) env.PIER_RUNTIME_CONFIG = options.runtimeConfig;
  else delete env.PIER_RUNTIME_CONFIG;
  delete env.PIER_DATABASE_URL;
  delete env.PIER_DATABASE_SCHEMA;
  delete env.PIER_DATABASE_SSL;
  if (options.postgres) {
    env.PIER_DATABASE_URL = options.postgres.databaseUrl;
    env.PIER_DATABASE_SCHEMA = options.postgres.schema;
  }
  delete env.PIER_PLUGINS;
  delete env.PIER_PLUGINS_CONFIG;
  delete env.PIER_PUBLIC_CERT;
  delete env.PIER_TOKEN;

  const cliEntry =
    options.postgres?.entryScript ?? resolve(options.repoRoot, 'apps/daemon/src/cli.ts');
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const startAt = Date.now();
  const child = spawn(process.execPath, [cliEntry, 'serve'], {
    cwd: options.repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;

  let stopped = false;
  const stopGracefully = async (timeoutMs = 10_000) => {
    if (stopped) {
      const [code, signal] = await exited;
      return { code, signal, elapsedMs: 0 };
    }
    stopped = true;
    const stopStart = Date.now();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    const result = await Promise.race([
      exited.then(([code, signal]) => ({ code, signal, timedOut: false })),
      delay(timeoutMs, undefined, { ref: false }).then(() => ({
        code: null,
        signal: null,
        timedOut: true,
      })),
    ]);
    if (result.timedOut && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
      throw new Error(
        `pier serve on port ${port} failed to exit within ${timeoutMs}ms. stderr:\n${stderrChunks.join('').slice(-2000)}`,
      );
    }
    return { code: result.code, signal: result.signal, elapsedMs: Date.now() - stopStart };
  };
  options.onSpawned?.({ pid: child.pid ?? 0, stopGracefully });

  const baseUrl = `http://127.0.0.1:${port}`;
  let token: string;
  try {
    await waitForCondition(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(
            `pier serve exited early (${child.exitCode}): ${stderrChunks.join('').slice(-2000)}`,
          );
        }
        try {
          const res = await fetch(`${baseUrl}/readyz`);
          return res.ok;
        } catch {
          return false;
        }
      },
      `pier serve ready on ${baseUrl}`,
      options.readyTimeoutMs ?? 30_000,
    );
    if (options.postgres) token = await options.postgres.readToken();
    else {
      const journal = new SendJournal(options.stateDir);
      token = journal.token;
      journal.close();
    }
  } catch (error) {
    await stopGracefully(5_000);
    throw error;
  }

  const startupMs = Date.now() - startAt;

  const stderrErrorCount = () => {
    const text = stderrChunks.join('');
    if (!text.trim()) return 0;
    return text
      .split('\n')
      .filter((line) =>
        /\b(ERROR|FATAL|UnhandledPromiseRejection|TypeError|RangeError)\b/i.test(line),
      ).length;
  };

  return {
    child,
    pid: child.pid ?? 0,
    port,
    baseUrl,
    token,
    startupMs,
    env,
    stderr: () => stderrChunks.join(''),
    stdout: () => stdoutChunks.join(''),
    stderrErrorCount,
    stopGracefully,
  };
}

export interface ProcSnapshot {
  timestampMs: number;
  cpuTicks: number | null;
  rssBytes: number | null;
  rcharBytes: number | null;
}

const LINUX_CLK_TCK = 100;

export async function readProcSnapshot(pid: number): Promise<ProcSnapshot> {
  const timestampMs = Date.now();
  if (process.platform !== 'linux' || pid <= 0) {
    return { timestampMs, cpuTicks: null, rssBytes: null, rcharBytes: null };
  }
  let cpuTicks: number | null = null;
  let rssBytes: number | null = null;
  let rcharBytes: number | null = null;

  try {
    const statText = await readFile(`/proc/${pid}/stat`, 'utf8');
    const closeParen = statText.lastIndexOf(')');
    if (closeParen !== -1) {
      const fields = statText
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/);
      // After "(comm) ": state=0, ..., utime=11, stime=12
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      if (Number.isFinite(utime) && Number.isFinite(stime)) {
        cpuTicks = utime + stime;
      }
    }
  } catch {
    cpuTicks = null;
  }

  try {
    const statusText = await readFile(`/proc/${pid}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(statusText);
    if (match) {
      rssBytes = Number(match[1]) * 1024;
    }
  } catch {
    rssBytes = null;
  }

  try {
    const ioText = await readFile(`/proc/${pid}/io`, 'utf8');
    const match = /^rchar:\s+(\d+)$/m.exec(ioText);
    if (match) {
      rcharBytes = Number(match[1]);
    }
  } catch {
    rcharBytes = null;
  }

  return { timestampMs, cpuTicks, rssBytes, rcharBytes };
}

export interface EventCountsSnapshot {
  total: number;
  spurious: number;
}

export function readEventsSqliteCounts(stateDir: string): EventCountsSnapshot {
  const dbPath = join(stateDir, 'events.sqlite');
  if (!existsSync(dbPath)) {
    return { total: 0, spurious: 0 };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as
      | { cnt: number }
      | undefined;
    const spuriousRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM events
         WHERE json_extract(payload, '$.type') IN ('session.updated', 'session.failed')`,
      )
      .get() as { cnt: number } | undefined;
    return {
      total: Number(totalRow?.cnt ?? 0),
      spurious: Number(spuriousRow?.cnt ?? 0),
    };
  } finally {
    db.close();
  }
}

export interface SteadyStateSample {
  durationMs: number;
  idleCpuPercent: number;
  idleRcharMbPerSec: number | null;
  rssMb: number;
  totalEventsDelta: number;
  spuriousEventsDelta: number;
}

export async function sampleSteadyState(
  pid: number,
  stateDir: string,
  durationMs: number,
): Promise<SteadyStateSample> {
  const beforeProc = await readProcSnapshot(pid);
  const beforeEvents = readEventsSqliteCounts(stateDir);
  await delay(durationMs);
  const afterProc = await readProcSnapshot(pid);
  const afterEvents = readEventsSqliteCounts(stateDir);

  const elapsedSec = Math.max(0.001, (afterProc.timestampMs - beforeProc.timestampMs) / 1000);
  let idleCpuPercent = 0;
  if (beforeProc.cpuTicks !== null && afterProc.cpuTicks !== null) {
    const deltaTicks = Math.max(0, afterProc.cpuTicks - beforeProc.cpuTicks);
    idleCpuPercent = Number(((deltaTicks / LINUX_CLK_TCK / elapsedSec) * 100).toFixed(2));
  }

  let idleRcharMbPerSec: number | null = null;
  if (beforeProc.rcharBytes !== null && afterProc.rcharBytes !== null) {
    const deltaBytes = Math.max(0, afterProc.rcharBytes - beforeProc.rcharBytes);
    idleRcharMbPerSec = Number((deltaBytes / (1024 * 1024) / elapsedSec).toFixed(3));
  }

  const rssMb =
    afterProc.rssBytes !== null ? Number((afterProc.rssBytes / (1024 * 1024)).toFixed(2)) : 0;

  return {
    durationMs: afterProc.timestampMs - beforeProc.timestampMs,
    idleCpuPercent,
    idleRcharMbPerSec,
    rssMb,
    totalEventsDelta: Math.max(0, afterEvents.total - beforeEvents.total),
    spuriousEventsDelta: Math.max(0, afterEvents.spurious - beforeEvents.spurious),
  };
}

/**
 * Hydrate detail observations for failed sessions (where list() omits lastFailure
 * and only read() returns it) so local_catalog stores the initial lastFailure
 * before steady-state observer cycles run.
 */
function countHydratedFailedSessions(stateDir: string): number {
  const dbPath = join(stateDir, 'events.sqlite');
  if (!existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT session) AS c FROM events WHERE payload LIKE '%"type":"session.failed"%'`,
      )
      .get() as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

export async function primeFailedSessionDetails(
  baseUrl: string,
  token: string,
  sessionIds: readonly string[],
  batchSize = 10,
  stateDir?: string,
): Promise<{ primed: number; error5xx: number }> {
  const headers = { authorization: `Bearer ${token}` };
  let primed = 0;
  let error5xx = 0;
  for (let i = 0; i < sessionIds.length; i += batchSize) {
    const batch = sessionIds.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (sid) => {
        const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sid)}`, { headers });
        await res.arrayBuffer();
        return res.status;
      }),
    );
    for (const status of results) {
      if (status >= 500) error5xx += 1;
      else if (status >= 200 && status < 300) primed += 1;
    }
  }
  // Wait for every primed failed session to complete its one-time initial detail hydration
  // (which may wait up to one 4s observer cycle for late hints), bounded at 8s so an
  // infinite storm on unpatched code never blocks and is still caught in steady-state sampling.
  if (primed > 0) {
    if (stateDir) {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && countHydratedFailedSessions(stateDir) < primed) {
        await delay(250);
      }
      await delay(300);
    } else {
      await delay(1_500);
    }
  }
  return { primed, error5xx };
}

export interface WorldSnapshotProbeResult {
  status: number;
  ms: number;
  error: string | null;
  readCursorHit: boolean;
  readCursorDegraded: boolean;
  had5xx: boolean;
}

interface WorldSnapshotShape {
  error?: string;
  snapshot?: {
    totals?: {
      unreadLeads?: number;
    };
    buildings?: Array<{
      leadWorker?: { sessionId?: string; unread?: boolean };
      workers?: Array<{ sessionId?: string; unread?: boolean }>;
    }>;
  };
}

function findWorldSnapshotWorker(
  parsed: WorldSnapshotShape,
  targetSessionId: string,
): { sessionId?: string; unread?: boolean } | undefined {
  for (const building of parsed.snapshot?.buildings ?? []) {
    if (building.leadWorker?.sessionId === targetSessionId) return building.leadWorker;
    const match = building.workers?.find((w) => w.sessionId === targetSessionId);
    if (match) return match;
  }
  return undefined;
}

/**
 * Seed a fresh read cursor via POST /api/sessions/read-cursors for targetSessionId
 * (when provided), then fetch GET /api/plugins/world/snapshot and verify that the
 * snapshot actually reflects the read cursor rather than silently degrading on >500 sessions.
 */
export async function probeWorldSnapshotWithReadCursor(
  baseUrl: string,
  token: string,
  targetSessionId: string | undefined,
  readDaemonLogs: () => string,
): Promise<WorldSnapshotProbeResult> {
  const authHeaders = { authorization: `Bearer ${token}` };
  let had5xx = false;
  let beforeUnreadLeads: number | undefined;
  let preFoundUnread = false;

  if (targetSessionId) {
    const preRes = await fetch(`${baseUrl}/api/plugins/world/snapshot`, { headers: authHeaders });
    if (preRes.status >= 500) had5xx = true;
    if (preRes.ok) {
      try {
        const preParsed = JSON.parse(await preRes.text()) as WorldSnapshotShape;
        beforeUnreadLeads = preParsed.snapshot?.totals?.unreadLeads;
        const preWorker = findWorldSnapshotWorker(preParsed, targetSessionId);
        preFoundUnread = Boolean(preWorker && preWorker.unread === true);
      } catch {
        // Ignore pre-probe JSON parse failure; main probe below validates strictly.
      }
    } else {
      await preRes.arrayBuffer();
    }

    const cursorRes = await fetch(`${baseUrl}/api/sessions/read-cursors`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionIds: [targetSessionId],
        readAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
    if (cursorRes.status >= 500) had5xx = true;
    await cursorRes.arrayBuffer();
    // Wait past WorldEngine's 1,200ms snapshot cache TTL so the post-cursor fetch rebuilds
    // fresh read cursors rather than hitting the pre-probe cached snapshot.
    await delay(1_350);
  }

  const startedAt = performance.now();
  const res = await fetch(`${baseUrl}/api/plugins/world/snapshot`, { headers: authHeaders });
  const ms = Number((performance.now() - startedAt).toFixed(2));
  if (res.status >= 500) had5xx = true;

  const text = await res.text();
  let error: string | null = null;
  let readCursorHit = !targetSessionId;

  if (!res.ok) {
    error = text.slice(0, 240) || `HTTP ${res.status}`;
    readCursorHit = false;
  } else {
    try {
      const parsed = JSON.parse(text) as WorldSnapshotShape;
      if (parsed.error) {
        error = String(parsed.error);
        readCursorHit = false;
      } else if (targetSessionId) {
        const foundWorker = findWorldSnapshotWorker(parsed, targetSessionId);
        const afterUnreadLeads = parsed.snapshot?.totals?.unreadLeads;
        const unreadLeadDropped =
          beforeUnreadLeads !== undefined &&
          afterUnreadLeads !== undefined &&
          afterUnreadLeads < beforeUnreadLeads;
        // On a >WORLD_MAX_BUILDINGS map with 24+ unread matters, marking the lead read drops
        // its building priority (-380) so another unread building replaces it in the top 23.
        // Thus either the target stays rendered with unread!==true, OR it was unread before and
        // dropped out of the top-N unread slots, OR totals.unreadLeads decremented.
        readCursorHit = Boolean(
          (foundWorker && foundWorker.unread !== true) ||
          (preFoundUnread && !foundWorker) ||
          unreadLeadDropped,
        );
      }
    } catch (err) {
      error = `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`;
      readCursorHit = false;
    }
  }

  const readCursorDegraded = readDaemonLogs().includes('readSessionReadCursors degraded');
  if (readCursorDegraded) readCursorHit = false;
  return {
    status: res.status,
    ms,
    error,
    readCursorHit,
    readCursorDegraded,
    had5xx,
  };
}
