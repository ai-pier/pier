// Fast (<2s) heavy-scale workspace synthesizer for Release Confidence SLO benchmarks.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MattersStore, mattersDatabase } from '../../plugins/matters/src/store.ts';
import { buildAllOfficialPluginManifest } from './process-harness.ts';

export type ScalePreset = 'light' | 'heavy';

export interface ScaleSeedOptions {
  workDir: string;
  repoRoot: string;
  preset?: ScalePreset;
  sessionCount?: number;
  failedSessionCount?: number;
  longSessionCount?: number;
  longSessionMessages?: number;
  matterCount?: number;
  bindingCount?: number;
  delegationCount?: number;
  draftCount?: number;
  draftSizeBytes?: number;
  includeAllPlugins?: boolean;
}

export interface SeededDraftEntry {
  key: string;
  sessionId: string;
  value: string;
}

export interface ScaleSeedStats {
  elapsedMs: number;
  preset: ScalePreset;
  sessionCount: number;
  failedSessionCount: number;
  longSessionCount: number;
  matterCount: number;
  bindingCount: number;
  delegationCount: number;
  draftCount: number;
  draftSizeBytes: number;
}

export interface ScaleSeedResult {
  workDir: string;
  stateDir: string;
  homeDir: string;
  projectDir: string;
  runtimeConfig: string;
  runtimeSourceHash: string;
  targetLongSessionNativeId: string;
  targetLongSessionPublicId: string;
  sampleFailedSessionNativeId: string;
  failedSessionPublicIds: string[];
  matterIds: string[];
  drafts: SeededDraftEntry[];
  stats: ScaleSeedStats;
}

const PRESET_DEFAULTS: Record<
  ScalePreset,
  {
    sessionCount: number;
    failedSessionCount: number;
    longSessionCount: number;
    longSessionMessages: number;
    matterCount: number;
    bindingCount: number;
    delegationCount: number;
    draftCount: number;
    draftSizeBytes: number;
  }
> = {
  heavy: {
    sessionCount: 2000,
    failedSessionCount: 50,
    longSessionCount: 5,
    longSessionMessages: 80,
    matterCount: 30,
    bindingCount: 1000,
    delegationCount: 1000,
    draftCount: 50,
    draftSizeBytes: 10 * 1024,
  },
  light: {
    sessionCount: 200,
    failedSessionCount: 15,
    longSessionCount: 2,
    longSessionMessages: 40,
    matterCount: 8,
    bindingCount: 120,
    delegationCount: 120,
    draftCount: 50,
    draftSizeBytes: 10 * 1024,
  },
};

function computeRuntimeSourceHash(source: string): string {
  // Mirrors packages/core/src/service.ts source hash (sha256 hex slice 0..24)
  return createHash('sha256').update(source).digest('hex').slice(0, 24);
}

function buildPublicSessionId(agent: string, sourceHash: string, nativeId: string): string {
  return `${agent}.${sourceHash}.${nativeId}`;
}

function generateScaleRuntimeModule(params: {
  sessionCount: number;
  failedSessionCount: number;
  longSessionCount: number;
  longSessionMessages: number;
  baseTimeMs: number;
}): string {
  return `// Auto-generated synthetic scale runtime for Release Confidence SLO benchmarks.
const SESSION_COUNT = ${params.sessionCount};
const FAILED_COUNT = ${params.failedSessionCount};
const LONG_COUNT = ${params.longSessionCount};
const LONG_MESSAGES = ${params.longSessionMessages};
const BASE_TIME_MS = ${params.baseTimeMs};

function buildFailureFor(index, updatedAt) {
  if (index < LONG_COUNT || index >= LONG_COUNT + FAILED_COUNT) return undefined;
  return {
    kind: 'quota_exhausted',
    code: 'QUOTA_EXHAUSTED',
    detail: 'Upstream model quota exhausted on previous turn',
    retryable: false,
    observedAt: updatedAt,
    agent: 'codex',
  };
}

function buildSessions(cwd) {
  const list = new Array(SESSION_COUNT);
  for (let i = 0; i < SESSION_COUNT; i++) {
    const nativeId = 'scale-ses-' + String(i).padStart(4, '0');
    const updatedAt = new Date(BASE_TIME_MS - i * 60_000).toISOString();
    const isFailed = i >= LONG_COUNT && i < LONG_COUNT + FAILED_COUNT;
    const isLong = i < LONG_COUNT;
    // Mirror real native adapters: list() reports idle summary WITHOUT lastFailure;
    // lastFailure is only hydrated on detail read().
    list[i] = {
      nativeId,
      title: isLong
        ? 'Heavy Scale Long Conversation #' + (i + 1)
        : isFailed
          ? 'Historical Quota Failure Session #' + (i + 1)
          : 'Scale Workspace Session #' + (i + 1),
      cwd,
      updatedAt,
      activity: { state: 'idle' },
    };
  }
  return list;
}

function buildMessagesFor(nativeId, index) {
  const count = index < LONG_COUNT ? LONG_MESSAGES : 4;
  const messages = new Array(count);
  const filler = 'Detailed engineering trace line for scale verification. '.repeat(6);
  for (let m = 0; m < count; m++) {
    const at = new Date(BASE_TIME_MS - (count - m) * 15_000).toISOString();
    const isUser = m % 2 === 0;
    messages[m] = {
      id: nativeId + '-m' + m,
      turnId: nativeId + '-t' + Math.floor(m / 2),
      role: isUser ? 'user' : 'assistant',
      text: isUser
        ? 'Turn ' + (m + 1) + ': Verify steady-state latency and composer responsiveness.'
        : 'Response ' + (m + 1) + ': ' + filler,
      at,
    };
  }
  return messages;
}

export default {
  protocolVersion: 1,
  id: 'codex',
  label: 'Scale Synthetic Codex',
  create({ options }) {
    const cwd = options.cwd;
    const sessions = buildSessions(cwd);
    const byId = new Map();
    const indexById = new Map();
    for (let i = 0; i < sessions.length; i++) {
      byId.set(sessions[i].nativeId, sessions[i]);
      indexById.set(sessions[i].nativeId, i);
    }
    const extraMessages = new Map();
    const notifiedOnce = new Set();
    let observerListener;
    return {
      source: cwd,
      adapter: {
        agent: 'codex',
        async observe(cb) {
          observerListener = cb;
          return () => {
            observerListener = undefined;
          };
        },
        async list() {
          return sessions;
        },
        async lookup(id) {
          const found = byId.get(id);
          if (!found) {
            const err = new Error('Session not found: ' + id);
            err.status = 404;
            throw err;
          }
          return found;
        },
        async read(id) {
          const found = byId.get(id);
          if (!found) {
            const err = new Error('Session not found: ' + id);
            err.status = 404;
            throw err;
          }
          const idx = indexById.get(id) ?? 0;
          const base = buildMessagesFor(id, idx);
          const extra = extraMessages.get(id) ?? [];
          const failure = buildFailureFor(idx, found.updatedAt);
          if (failure && !notifiedOnce.has(id)) {
            notifiedOnce.add(id);
            observerListener?.({ nativeId: id, scope: 'messages' });
          }
          return {
            session: failure ? { ...found, lastFailure: failure } : found,
            access: { mode: 'reply' },
            messages: base.concat(extra),
            ...(failure ? { lastFailure: failure } : {}),
          };
        },
        async send(id, text) {
          const found = byId.get(id);
          if (!found) {
            const err = new Error('Session not found: ' + id);
            err.status = 404;
            throw err;
          }
          const list = extraMessages.get(id) ?? [];
          const now = new Date().toISOString();
          list.push(
            { id: id + '-u-' + list.length, role: 'user', text, at: now },
            { id: id + '-a-' + list.length, role: 'assistant', text: 'Ack: ' + text, at: now },
          );
          extraMessages.set(id, list);
          found.updatedAt = now;
          return { nativeId: id, turnId: 'turn-' + list.length };
        },
      },
    };
  },
};
`;
}

function seedMattersSqlite(params: {
  stateDir: string;
  matterCount: number;
  bindingCount: number;
  delegationCount: number;
  sessionPublicIds: readonly string[];
  baseTimeMs: number;
}): string[] {
  // Initialize authentic schema and migrations via MattersStore, then bulk insert inside one transaction.
  const store = new MattersStore(params.stateDir);
  store.close();

  const db = new DatabaseSync(join(params.stateDir, mattersDatabase));
  const matterIds: string[] = [];
  try {
    db.exec('PRAGMA synchronous = OFF; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');

    const insertMatter = db.prepare(
      `INSERT INTO matters (
        id, parent_id, title, summary, status, sort_order,
        default_max_auto_rounds, auto_wake_supervisors, created_at, updated_at
      ) VALUES (?, NULL, ?, ?, 'active', ?, 5, 0, ?, ?)`,
    );

    for (let m = 0; m < params.matterCount; m++) {
      const id = `matter-scale-${String(m).padStart(3, '0')}`;
      matterIds.push(id);
      const ts = new Date(params.baseTimeMs - m * 3600_000).toISOString();
      insertMatter.run(
        id,
        `Scale Matter #${m + 1}`,
        `Synthetic high-scale matter #${m + 1} for workspace SLO verification.`,
        m,
        ts,
        ts,
      );
    }

    const insertBinding = db.prepare(
      `INSERT INTO matter_sessions (
        session_id, matter_id, role, context_mode, work_state, joined_at, updated_at
      ) VALUES (?, ?, ?, 'collaborate', ?, ?, ?)`,
    );

    const maxBindings = Math.min(params.bindingCount, params.sessionPublicIds.length);
    const coordinatorByMatter = new Map<string, string>();
    for (let b = 0; b < maxBindings; b++) {
      const matterId = matterIds[b % matterIds.length]!;
      const sessionId = params.sessionPublicIds[b]!;
      const isCoordinator = !coordinatorByMatter.has(matterId);
      if (isCoordinator) coordinatorByMatter.set(matterId, sessionId);
      const role = isCoordinator ? 'coordinator' : 'member';
      const workState = isCoordinator ? 'active' : b % 3 === 0 ? 'done' : 'active';
      const ts = new Date(params.baseTimeMs - b * 30_000).toISOString();
      insertBinding.run(sessionId, matterId, role, workState, ts, ts);
    }

    const insertDelegation = db.prepare(
      `INSERT INTO matter_delegations (
        id, matter_id, supervisor_session_id, child_session_id,
        goal, acceptance_criteria, status, auto_rounds, max_auto_rounds,
        last_child_activity, last_summary, pending_callback, stall_timeout_ms,
        created_at, updated_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 5, 'idle', ?, 0, 0, ?, ?, ?)`,
    );

    const statuses = [
      'completed',
      'completed',
      'completed',
      'cancelled',
      'active',
      'reviewing',
    ] as const;
    for (let d = 0; d < params.delegationCount; d++) {
      const matterId = matterIds[d % matterIds.length]!;
      const supervisorId = coordinatorByMatter.get(matterId) ?? params.sessionPublicIds[0]!;
      const childIndex = (params.matterCount + d) % Math.max(1, params.sessionPublicIds.length);
      const childId = params.sessionPublicIds[childIndex]!;
      const status = statuses[d % statuses.length]!;
      const isTerminal = status === 'completed' || status === 'cancelled';
      const createdAt = new Date(params.baseTimeMs - (d + 10) * 60_000).toISOString();
      const updatedAt = new Date(params.baseTimeMs - d * 60_000).toISOString();
      insertDelegation.run(
        `del-scale-${String(d).padStart(4, '0')}`,
        matterId,
        supervisorId,
        childId,
        `Synthetic delegation #${d + 1} goal`,
        `Verify acceptance criteria #${d + 1}`,
        status,
        d % 3,
        isTerminal ? `Completed synthetic delegation #${d + 1}` : null,
        createdAt,
        updatedAt,
        isTerminal ? updatedAt : null,
      );
    }

    db.exec('COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  } finally {
    db.close();
  }
  return matterIds;
}

export function buildSeededDraftEntries(
  sessionPublicIds: readonly string[],
  draftCount: number,
  draftSizeBytes: number,
  nowMs: number,
): SeededDraftEntry[] {
  const chunk = 'Draft benchmark payload line for composer typing latency test. ';
  const repeats = Math.max(1, Math.ceil(draftSizeBytes / chunk.length));
  const payloadText = chunk.repeat(repeats).slice(0, draftSizeBytes);
  const count = Math.min(draftCount, sessionPublicIds.length);
  const entries: SeededDraftEntry[] = [];
  for (let i = 0; i < count; i++) {
    // Avoid pre-filling the target long session (index 0) so typing test starts from a clean composer.
    const sessionId = sessionPublicIds[(i + 1) % sessionPublicIds.length]!;
    entries.push({
      key: `ai-pier.draft.${sessionId}`,
      sessionId,
      value: JSON.stringify({
        text: `[draft-${i + 1}] ${payloadText}`,
        updatedAt: nowMs - i * 1_000,
      }),
    });
  }
  return entries;
}

export async function seedHeavyScaleWorkspace(options: ScaleSeedOptions): Promise<ScaleSeedResult> {
  const startedAt = Date.now();
  const preset: ScalePreset = options.preset ?? 'heavy';
  const defaults = PRESET_DEFAULTS[preset];

  const sessionCount = options.sessionCount ?? defaults.sessionCount;
  const failedSessionCount = Math.min(
    options.failedSessionCount ?? defaults.failedSessionCount,
    Math.max(0, sessionCount - 1),
  );
  const longSessionCount = Math.min(
    options.longSessionCount ?? defaults.longSessionCount,
    Math.max(1, sessionCount),
  );
  const longSessionMessages = options.longSessionMessages ?? defaults.longSessionMessages;
  const matterCount = options.matterCount ?? defaults.matterCount;
  const bindingCount = Math.min(options.bindingCount ?? defaults.bindingCount, sessionCount);
  const delegationCount = options.delegationCount ?? defaults.delegationCount;
  const draftCount = options.draftCount ?? defaults.draftCount;
  const draftSizeBytes = options.draftSizeBytes ?? defaults.draftSizeBytes;

  const stateDir = join(options.workDir, 'state');
  const homeDir = join(options.workDir, 'home');
  const projectDir = join(options.workDir, 'project');

  await Promise.all([
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(homeDir, { recursive: true }),
    mkdir(projectDir, { recursive: true }),
  ]);

  const baseTimeMs = Date.now() - 60_000;
  const runtimeFile = join(options.workDir, 'scale-runtime.mjs');
  const runtimeConfig = join(options.workDir, 'runtimes.json');

  const runtimeModuleSource = generateScaleRuntimeModule({
    sessionCount,
    failedSessionCount,
    longSessionCount,
    longSessionMessages,
    baseTimeMs,
  });

  const pluginsManifest =
    options.includeAllPlugins === false
      ? buildAllOfficialPluginManifest(options.repoRoot).filter((p) =>
          ['matters', 'world', 'usage', 'files', 'cron'].includes(p.id),
        )
      : buildAllOfficialPluginManifest(options.repoRoot);

  await Promise.all([
    writeFile(join(projectDir, 'README.md'), '# Release Confidence Synthetic Workspace\n', 'utf8'),
    writeFile(runtimeFile, runtimeModuleSource, 'utf8'),
    writeFile(
      runtimeConfig,
      JSON.stringify([{ module: runtimeFile, options: { cwd: projectDir } }], null, 2),
      'utf8',
    ),
    writeFile(join(stateDir, 'plugins.json'), JSON.stringify(pluginsManifest, null, 2), 'utf8'),
  ]);

  const runtimeSourceHash = computeRuntimeSourceHash(projectDir);
  const sessionPublicIds = Array.from({ length: sessionCount }, (_, i) =>
    buildPublicSessionId('codex', runtimeSourceHash, `scale-ses-${String(i).padStart(4, '0')}`),
  );

  const matterIds = seedMattersSqlite({
    stateDir,
    matterCount,
    bindingCount,
    delegationCount,
    sessionPublicIds,
    baseTimeMs,
  });

  const drafts = buildSeededDraftEntries(sessionPublicIds, draftCount, draftSizeBytes, baseTimeMs);
  const targetLongSessionNativeId = 'scale-ses-0000';
  const targetLongSessionPublicId = sessionPublicIds[0]!;
  const sampleFailedSessionNativeId = `scale-ses-${String(longSessionCount).padStart(4, '0')}`;
  const failedSessionPublicIds = sessionPublicIds.slice(
    longSessionCount,
    longSessionCount + failedSessionCount,
  );

  return {
    workDir: options.workDir,
    stateDir,
    homeDir,
    projectDir,
    runtimeConfig,
    runtimeSourceHash,
    targetLongSessionNativeId,
    targetLongSessionPublicId,
    sampleFailedSessionNativeId,
    failedSessionPublicIds,
    matterIds,
    drafts,
    stats: {
      elapsedMs: Date.now() - startedAt,
      preset,
      sessionCount,
      failedSessionCount,
      longSessionCount,
      matterCount,
      bindingCount,
      delegationCount,
      draftCount: drafts.length,
      draftSizeBytes,
    },
  };
}
