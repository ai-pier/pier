import type { PGlite } from '@electric-sql/pglite';
import type {
  Adapter,
  Approval,
  Detail,
  NativeSession,
  PendingQuestion,
  PierEvent,
  Session,
  SessionTurnFailure,
} from '../../../packages/core/src/index.ts';
import type {
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../../../apps/daemon/src/storage/postgres.ts';
import { createMattersPlugin } from '../../matters/src/index.ts';
import { createCaptainPlugin, type CaptainPluginOptions } from '../src/index.ts';

export const V2_TEST_SOURCE = 'codex.cccccccccccccccccccccccc';

export interface TriageFakeSession {
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; turnId: string }>;
  turns: Array<{ id: string; status: 'completed' | 'running' | 'failed' }>;
  activityState: Session['activity']['state'];
  approvals: Approval[];
  pendingQuestions: PendingQuestion[];
  lastFailure?: SessionTurnFailure;
}

export class TriageTestAdapter implements Adapter {
  readonly agent = 'codex' as const;
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, TriageFakeSession>();
  readonly sentTexts = new Map<string, string[]>();
  private seq = 0;

  addSession(title: string, cwd: string): TriageFakeSession {
    const id = `native-${++this.seq}`;
    const rec: TriageFakeSession = {
      id,
      title,
      cwd,
      updatedAt: new Date(Date.now() - 10_000 + this.seq * 100).toISOString(),
      messages: [],
      turns: [],
      activityState: 'idle',
      approvals: [],
      pendingQuestions: [],
    };
    this.sessions.set(id, rec);
    return rec;
  }

  sentFor(nativeId: string): string[] {
    return this.sentTexts.get(nativeId) ?? [];
  }

  completeTurn(nativeId: string, assistantText: string, turnId = `turn-${++this.seq}`): string {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.approvals = [];
    s.pendingQuestions = [];
    s.lastFailure = undefined;
    s.messages.push({ id: `a-${++this.seq}`, role: 'assistant', text: assistantText, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.activityState = 'idle';
    s.updatedAt = new Date().toISOString();
    return turnId;
  }

  failTurn(
    nativeId: string,
    assistantText: string,
    turnId = `turn-${++this.seq}`,
    lastFailure?: SessionTurnFailure,
  ): string {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.approvals = [];
    s.pendingQuestions = [];
    s.lastFailure = lastFailure;
    if (assistantText) {
      s.messages.push({ id: `a-${++this.seq}`, role: 'assistant', text: assistantText, turnId });
    }
    s.turns.push({ id: turnId, status: 'failed' });
    s.activityState = 'idle';
    s.updatedAt = new Date().toISOString();
    return turnId;
  }

  setWaitingApproval(nativeId: string, approval: Approval): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.activityState = 'waiting-approval';
    s.approvals = [approval];
    s.pendingQuestions = [];
    s.updatedAt = new Date().toISOString();
  }

  setWaitingInput(nativeId: string, pendingQuestion: PendingQuestion): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.activityState = 'waiting-input';
    s.approvals = [];
    s.pendingQuestions = [pendingQuestion];
    s.updatedAt = new Date().toISOString();
  }

  clearWaiting(nativeId: string): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.activityState = 'idle';
    s.approvals = [];
    s.pendingQuestions = [];
    s.updatedAt = new Date().toISOString();
  }

  async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()].map((s) => ({
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: { state: s.activityState },
    }));
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Not found ${nativeId}`);
    return {
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: { state: s.activityState },
    };
  }

  async read(nativeId: string): Promise<Detail> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Not found ${nativeId}`);
    return {
      session: {
        id: `${V2_TEST_SOURCE}.${s.id}`,
        agent: this.agent,
        nativeId: s.id,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        activity: { state: s.activityState },
      },
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: s.messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        turnId: m.turnId,
        at: s.updatedAt,
      })),
      turns: s.turns.map((t) => ({ id: t.id, status: t.status })),
      approvals: s.approvals,
      pendingQuestions: s.pendingQuestions,
      ...(s.lastFailure && { lastFailure: s.lastFailure }),
    };
  }

  async create(cwd: string, text: string) {
    const id = `created-${++this.seq}`;
    const turnId = `turn-${this.seq}`;
    const now = new Date().toISOString();
    this.sessions.set(id, {
      id,
      title: text.slice(0, 40),
      cwd,
      updatedAt: now,
      messages: [{ id: `u-${this.seq}`, role: 'user', text, turnId }],
      turns: [{ id: turnId, status: 'completed' }],
      activityState: 'idle',
      approvals: [],
      pendingQuestions: [],
    });
    this.sentTexts.set(id, [text]);
    return { nativeId: id, turnId };
  }

  async send(nativeId: string, text: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Not found ${nativeId}`);
    const turnId = `turn-${++this.seq}`;
    s.lastFailure = undefined;
    s.messages.push({ id: `u-${this.seq}`, role: 'user', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.updatedAt = new Date().toISOString();
    const list = this.sentTexts.get(nativeId) ?? [];
    list.push(text);
    this.sentTexts.set(nativeId, list);
    return { nativeId, turnId };
  }

  creationCapabilities() {
    return { pierMcp: true };
  }
}

export function createPgliteContext(
  pglite: PGlite,
  schema = 'public',
): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await pglite.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    async ping() {
      return true;
    },
    query: exec.query,
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) =>
        fn({
          async query<R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<R>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
  };
}

export async function startCaptainV2Hub(opts: {
  dir: string;
  adapter: TriageTestAdapter;
  pglite?: PGlite;
  policy?: HubAuthPolicy;
  captainOptions?: CaptainPluginOptions;
}) {
  const storage = opts.pglite
    ? createPostgresHubStorage({ stateDir: opts.dir, executor: opts.pglite })
    : undefined;
  if (storage) await storage.init();
  const journal = storage ? storage.journal : new SendJournal(opts.dir);
  const events = storage ? storage.events : new EventStore(opts.dir);
  const emittedEvents: PierEvent[] = [];

  const app = buildServer({
    service: new PierService([{ adapter: opts.adapter, source: V2_TEST_SOURCE }], () => true),
    journal,
    events,
    ...(storage && { storage }),
    ...(opts.policy && { policy: opts.policy }),
    plugins: [createMattersPlugin(), createCaptainPlugin(opts.captainOptions)],
    onEvent(ev) {
      emittedEvents.push(ev);
    },
  });
  await app.ready();
  return {
    app,
    journal,
    events,
    emittedEvents,
    adminHeaders: { authorization: `Bearer ${journal.token}` },
    async close() {
      await app.close();
      await storage?.close();
    },
  };
}

export async function waitForCondition<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== undefined) return result;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}
