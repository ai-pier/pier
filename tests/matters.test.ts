import { MattersClient } from '../plugins/matters/src/index.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import {
  listPierSelectOptions,
  pickPierSelectOption,
  readPierSelectValue,
} from './helpers/pier-select.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  PierError,
  type ReplySettings,
  type Detail,
  type PermissionMode,
  formatMentionEnvelope,
  parseMentionEnvelope,
  type Activity,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
  type Session,
} from '../packages/core/src/index.ts';
import type { PierPluginServerHost } from '../packages/core/src/runtime.ts';
import {
  computeMatterSessionIndexStatus,
  matterLimits,
  resolveInheritedPermissionMode,
  type MatterContextSnapshot,
  formatMatterCallbackEnvelope,
  formatMatterEnvelope,
  parseMatterCallbackEnvelope,
  parseMatterEnvelope,
  type MatterMemoryEntry,
  type UpsertMatterMemoryInput,
} from '../plugins/matters/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  createMattersPlugin,
  DEFAULT_ROLE_PROMPTS,
  MattersStore,
  RecursiveDelegationEngine,
  dispatchTarget,
  type MatterMemoryStore,
} from '../plugins/matters/src/index.ts';

import {
  escalationReasonText,
  stripMarkdownInline,
  stripMarkdownMultiline,
} from '../plugins/matters/src/web/escalation-format.ts';
import { openMobileSessionList, openSessionMenu } from './helpers/mobile-nav.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

class InMemoryMatterMemoryStore implements MatterMemoryStore {
  private readonly rows = new Map<string, MatterMemoryEntry>();
  upserts = 0;

  list(matterId: string): MatterMemoryEntry[] {
    return [...this.rows.values()]
      .filter((r) => r.matterId === matterId)
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  countByMatter(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.rows.values()) {
      out[r.matterId] = (out[r.matterId] ?? 0) + 1;
    }
    return out;
  }

  upsert(matterId: string, input: UpsertMatterMemoryInput): MatterMemoryEntry {
    this.upserts++;
    const mapKey = `${matterId}:${input.key}`;
    const existing = this.rows.get(mapKey);
    const entry: MatterMemoryEntry = {
      id: existing?.id ?? randomUUID(),
      matterId,
      key: input.key,
      title: input.title,
      content: input.content,
      ...(input.updatedBy && { updatedBy: input.updatedBy }),
      updatedAt: new Date().toISOString(),
    };
    this.rows.set(mapKey, entry);
    return entry;
  }

  remove(matterId: string, key: string): boolean {
    return this.rows.delete(`${matterId}:${key}`);
  }
}

function createReactiveMockAdapter(cwd: string) {
  const sessions = new Map<
    string,
    NativeSession & { activity: Activity; messages: Message[]; received: string[] }
  >();
  const pendingTurns = new Map<string, string>();
  let observerCallback: ((hint: NativeChange) => void) | undefined;

  function addSession(
    title: string,
    options?: {
      nativeId?: string;
      activity?: Activity['state'];
      since?: string;
      updatedAt?: string;
      initialMessages?: Message[];
    },
  ) {
    const nativeId = options?.nativeId ?? randomUUID();
    const updatedAt = options?.updatedAt ?? new Date().toISOString();
    const record = {
      nativeId,
      cwd,
      title,
      updatedAt,
      activity: {
        state: options?.activity ?? ('idle' as const),
        ...(options?.since && { since: options.since }),
      },
      messages: [...(options?.initialMessages ?? [])],
      received: [] as string[],
    };
    sessions.set(nativeId, record);
    return record;
  }

  function setActivity(
    nativeId: string,
    state: Activity['state'],
    options?: { assistantReply?: string; turnId?: string },
  ) {
    const rec = sessions.get(nativeId);
    if (!rec) throw new Error(`Missing mock session ${nativeId}`);
    rec.activity = { state };
    rec.updatedAt = new Date().toISOString();
    if (options?.assistantReply) {
      rec.messages.push({
        id: `a-${randomUUID().slice(0, 8)}`,
        role: 'assistant',
        text: options.assistantReply,
        at: rec.updatedAt,
      });
    }
    const turnId =
      options?.turnId ?? pendingTurns.get(nativeId) ?? `turn-${randomUUID().slice(0, 8)}`;
    if (state === 'idle' || state === 'failed') pendingTurns.delete(nativeId);
    if (observerCallback) {
      if (state === 'running') {
        observerCallback({
          nativeId,
          scope: 'session',
          transition: { type: 'turn.started', turnId },
        });
      } else if (state === 'idle') {
        observerCallback({
          nativeId,
          scope: 'messages',
          transition: { type: 'turn.completed', turnId },
        });
      } else if (state === 'failed') {
        observerCallback({
          nativeId,
          scope: 'session',
          transition: { type: 'turn.failed', turnId },
        });
      } else {
        observerCallback({ nativeId, scope: 'session' });
      }
    }
  }

  const selections = new Map<string, ReplySettings>();
  const catalogSelections = new Map<string, ReplySettings>();
  const creations = new Map<string, ReplySettings | undefined>();
  const adapter: Adapter = {
    supportedWireApis: ['openai-responses'],
    permissionModes: async () => [{ id: 'review', label: 'Review', description: 'Review' }],
    createModels: async () => ({ models: [] }),
    replyModels: async (id) => ({ models: [], current: catalogSelections.get(id) }),
    agent: 'codex',
    supportsPierMcp: true,
    list: async () =>
      [...sessions.values()].map(({ messages: _m, received: _r, ...rest }) => ({ ...rest })),
    lookup: async (id) => {
      const rec = sessions.get(id);
      if (!rec) throw new Error('session not found');
      const { messages: _m, received: _r, ...rest } = rec;
      return { ...rest };
    },
    read: async (id) => {
      const rec = sessions.get(id);
      if (!rec) throw new Error('session not found');
      const { messages, received: _r, ...rest } = rec;
      return {
        session: { ...rest },
        replySelection: selections.get(id),
        canConfigureReply: catalogSelections.has(id),
        access: { mode: 'reply' },
        messages: [...messages],
      };
    },
    send: async (id, text) => {
      const rec = sessions.get(id);
      if (!rec) throw new Error('session not found');
      rec.received.push(text);
      rec.updatedAt = new Date().toISOString();
      rec.messages.push({
        id: `u-${randomUUID().slice(0, 8)}`,
        role: 'user',
        text,
        at: rec.updatedAt,
      });
      rec.activity = { state: 'running' };
      const turnId = `t-${randomUUID().slice(0, 8)}`;
      pendingTurns.set(id, turnId);
      observerCallback?.({
        nativeId: id,
        scope: 'session',
        transition: { type: 'turn.started', turnId },
      });
      return { nativeId: id, turnId };
    },
    create: async (dir, text, _images, settings) => {
      const nativeId = randomUUID();
      creations.set(nativeId, settings);
      const now = new Date().toISOString();
      const firstLine = parseMatterEnvelope(text).text.split('\n')[0] || 'New Session';
      sessions.set(nativeId, {
        nativeId,
        cwd: dir,
        title: firstLine.slice(0, 60),
        updatedAt: now,
        activity: { state: 'running' },
        messages: [{ id: `u-${randomUUID().slice(0, 8)}`, role: 'user', text, at: now }],
        received: [text],
      });
      return { nativeId, turnId: `t-${randomUUID().slice(0, 8)}` };
    },
    observe: async (onChange) => {
      observerCallback = onChange;
      return () => {
        observerCallback = undefined;
      };
    },
  };

  return { adapter, sessions, addSession, setActivity, selections, catalogSelections, creations };
}

test('Index freshness uses source time, with explicit work state and opaque revisions', () => {
  const input = {
    workState: 'active' as const,
    summary: 'Index',
    indexedSessionUpdatedAt: '2026-05-01T12:00:00+02:00',
  };
  const status = computeMatterSessionIndexStatus;
  assert.deepEqual(status({ ...input, summary: '  ' }), { indexStatus: 'unindexed', dirty: true });
  for (const workState of ['done', 'archived'] as const) {
    assert.equal(status({ workState }).dirty, false);
    assert.deepEqual(status({ ...input, workState, indexedSessionUpdatedAt: undefined }), {
      indexStatus: 'stale',
      dirty: true,
    });
  }
  for (const sessionUpdatedAt of [undefined, '2026-05-01T10:00:00Z', '2026-05-01T09:59:00Z']) {
    assert.deepEqual(status({ ...input, sessionUpdatedAt }), {
      indexStatus: 'fresh',
      dirty: false,
    });
  }
  assert.equal(status({ ...input, sessionUpdatedAt: '2026-05-01T10:00:01Z' }).indexStatus, 'stale');
  assert.equal(
    status({ ...input, sessionUpdatedAt: 'rev-9', indexedSessionUpdatedAt: 'rev-10' }).indexStatus,
    'stale',
  );
});

test('Old binding table migrates in place and a fresh store consumes the index directly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'matters.sqlite'));
  db.exec(
    "CREATE TABLE matter_sessions(session_id TEXT PRIMARY KEY,matter_id TEXT NOT NULL,role TEXT NOT NULL,context_mode TEXT NOT NULL,joined_at TEXT NOT NULL,updated_at TEXT NOT NULL); INSERT INTO matter_sessions VALUES('worker','root','member','organize','before','before')",
  );
  db.close();
  const store = new MattersStore(dir);
  const original = store.getBinding('worker')!;
  assert.equal(original.workState, 'active');
  assert.equal(original.joinedAt, 'before');
  assert.equal(original.contextMode, 'organize');
  const revision = store.revision;
  const updated = store.updateSessionIndex('worker', {
    summary: ' Ready ',
    tags: [' One  two ', 'one TWO', 'API'],
    indexedSessionUpdatedAt: 'v1',
    indexedBy: 'reviewer',
  });
  assert.deepEqual(updated.tags, ['One two', 'API']);
  assert.ok(store.revision > revision);
  const invalid = [
    { summary: 'x'.repeat(501) },
    { tags: ['x'.repeat(41)] },
    { tags: Array(9).fill('tag') },
    { workState: 'bad' as never },
  ];
  for (const input of invalid) assert.throws(() => store.updateSessionIndex('worker', input));
  store.recordSessionDigest('worker', 'D'.repeat(520));
  store.close();
  const second = new MattersStore(dir);
  try {
    const binding = second.updateSessionIndex('worker', { workState: 'done' });
    assert.equal(binding.summary, 'Ready');
    assert.equal(binding.indexedBy, 'reviewer');
    assert.equal(binding.indexedSessionUpdatedAt, 'v1');
    assert.equal(binding.lastDigest?.length, matterLimits.sessionDigestChars);
    assert.equal(
      second.updateSessionIndex('worker', { summary: '' }).indexedSessionUpdatedAt,
      undefined,
    );
    assert.equal(second.getBinding('worker')?.summary, undefined);
  } finally {
    second.close();
  }
});

test('SQLite upgrade preserves existing delegations, defaults new fields and fails closed on malformed settings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-v6-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const before = new MattersStore(dir);
  const matter = before.createMatter({ title: 'Before migration' });
  const task = before.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'lead',
    childSessionId: 'worker',
    goal: 'Finish',
  });
  before.close();
  const db = new DatabaseSync(join(dir, 'matters.sqlite'));
  db.exec(`ALTER TABLE matter_delegations DROP COLUMN dispatch_mode;
    ALTER TABLE matter_delegations DROP COLUMN worktree_managed;
    ALTER TABLE matter_delegations DROP COLUMN input_rev;
    INSERT INTO matter_settings (key,value) VALUES ('experimental_settings','{"enabled":true,"rolePrompts":false}')`);
  const upgraded = new MattersStore(dir);
  try {
    assert.equal(upgraded.getSettings().autoWorktreeEnabled, false);
    assert.equal(upgraded.requireDelegation(task.id).inputRev, 1);
    assert.deepEqual(
      {
        ...db
          .prepare('SELECT dispatch_mode,worktree_managed FROM matter_delegations WHERE id=?')
          .get(task.id),
      },
      { dispatch_mode: 'work', worktree_managed: 0 },
    );
    for (const table of ['project_roots', 'intakes', 'intake_roots', 'delegation_inputs']) {
      db.prepare('SELECT * FROM matter_' + table + ' LIMIT 0').all();
    }
  } finally {
    db.close();
    upgraded.close();
  }
});

test('Escalation card text strips inline Markdown from reason and lastSummary fallback', () => {
  const reason = '请拍板 **PPE 0.15.3** 原生样式：`pnpm test` 已全部通过';
  assert.equal(
    escalationReasonText(reason, undefined),
    '请拍板 PPE 0.15.3 原生样式：pnpm test 已全部通过',
  );
  // Same rules as the sidebar/drawer single-line cleaner.
  assert.equal(escalationReasonText(reason, undefined), stripMarkdownInline(reason));
  assert.equal(
    escalationReasonText(undefined, '已完成 [详情](https://example.com) ~~旧方案~~ __待定__'),
    '已完成 详情 旧方案 待定',
  );
  assert.equal(escalationReasonText('  ** ``  ', '**回退摘要**'), '回退摘要');
  assert.equal(escalationReasonText(null, '  '), '');
  assert.equal(
    stripMarkdownMultiline('**第一行**  说明\r\n\n\n\n2）`命令`\n3）收尾'),
    '第一行 说明\n\n2）命令\n3）收尾',
  );
});

test('Dispatch inherits device-local model settings only when compatible', () => {
  const lead = {
    session: { agent: 'codex', device: { id: 'remote' }, cwd: '/repo' },
    provider: 'gateway',
    replySelection: { model: 'alpha', effort: 'medium', permissionMode: 'review' },
  } as Detail;
  // Permission mode is owned by the daemon's shared creation chain (supervisor
  // session + matter resolver); dispatchTarget only carries model routing.
  assert.deepEqual(dispatchTarget({}, lead), {
    agent: 'codex',
    cwd: '/repo',
    deviceId: 'remote',
    settings: { provider: 'gateway', model: 'alpha', effort: 'medium' },
  });
  assert.deepEqual(dispatchTarget({ settings: { model: 'beta' } }, lead).settings, {
    provider: 'gateway',
    model: 'beta',
  });
  assert.deepEqual(dispatchTarget({ settings: { provider: 'native' } }, lead).settings, {
    provider: 'native',
  });
  assert.deepEqual(dispatchTarget({ deviceId: 'other', cwd: '/work' }, lead), {
    agent: 'codex',
    cwd: '/work',
    deviceId: 'other',
  });
  assert.deepEqual(
    dispatchTarget({ agent: 'claude', settings: { model: 'beta' } }, lead).settings,
    { model: 'beta' },
  );
});

test('Core Matter envelopes & callback parsing round-trip', () => {
  // 1. Matter envelope lossless round-trip alongside @mentions
  const withMentions = formatMentionEnvelope('请跟进 @API重构', [
    {
      sessionId: 'codex.s.api',
      title: 'API重构',
      agent: 'codex',
      deviceName: 'Center',
      hasSummary: false,
    },
  ]);
  const withMatter = formatMatterEnvelope(withMentions, {
    matterId: 'matter-1',
    matterTitle: 'Core Rewrite',
    ancestorTitles: ['AI Pier'],
    role: 'coordinator',
    memoryKeys: ['architecture', 'goals'],
    hasMcp: true,
  });
  assert.match(withMatter, /<pier-matter>/);
  assert.match(withMatter, /path=AI Pier \/ Core Rewrite/);
  assert.match(withMatter, /memory_keys=architecture, goals/);
  assert.match(withMatter, /默认委派子会话异步执行/);
  assert.match(withMatter, /互不依赖的多项任务直接并行派发，不串行干等/);
  assert.match(
    withMatter,
    /默认用 matter_dispatch 派发非阻塞子会话（先查重，仅复用健康且原通道可用的会话/,
  );
  assert.match(withMatter, /冲突感知与周知/);
  assert.match(withMatter, /沉淀背景记忆/);
  assert.match(withMatter, /matter_memory_upsert/);

  const cliHint = formatMatterEnvelope('', {
    matterId: 'root',
    matterTitle: 'Test',
    role: 'coordinator',
    hasMcp: false,
  });
  for (const hint of [cliHint, withMatter]) {
    assert.match(hint, /spawn_agent/);
    assert.match(hint, /默认继承/);
  }
  assert.match(withMatter, /matter_session_note/);
  assert.match(cliHint, /pier matter note/);
  assert.match(cliHint, /pier send --as-agent/);
  // Keep one-time coordinator hint strictly within original baseline (3c7c5c9a) length budgets:
  // hasMcp=true <= 742 chars, hasMcp=false <= 687 chars.
  const mcpBudgetSample = formatMatterEnvelope('', {
    matterId: 'm1',
    matterTitle: 'T',
    role: 'coordinator',
    hasMcp: true,
  });
  const cliBudgetSample = formatMatterEnvelope('', {
    matterId: 'm1',
    matterTitle: 'T',
    role: 'coordinator',
    hasMcp: false,
  });
  assert.ok(
    mcpBudgetSample.length <= 742,
    `MCP coordinator hint length ${mcpBudgetSample.length} exceeds 3c7c5c9a baseline 742`,
  );
  assert.ok(
    cliBudgetSample.length <= 687,
    `CLI coordinator hint length ${cliBudgetSample.length} exceeds 3c7c5c9a baseline 687`,
  );
  const step1 = parseMatterEnvelope(withMatter);
  assert.equal(step1.matter?.matterId, 'matter-1');
  assert.equal(step1.matter?.role, 'coordinator');
  assert.equal(step1.matter?.path, 'AI Pier / Core Rewrite');
  const step2 = parseMentionEnvelope(step1.text);
  assert.equal(step2.text, '请跟进 @API重构');
  assert.equal(step2.mentions.length, 1);

  // 2. Callback envelope round-trip
  const callbackText = formatMatterCallbackEnvelope([
    {
      delegationId: 'del-1',
      childSessionId: 'codex.s.w1',
      childTitle: 'Worker B1',
      matterId: 'm1',
      matterTitle: 'Sub Matter',
      goal: 'Implement auth tests',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 3,
      digest: 'All 12 auth tests passed.',
    },
    {
      delegationId: 'del-2',
      childSessionId: 'codex.s.w2',
      childTitle: 'Worker B2',
      matterId: 'm1',
      matterTitle: 'Sub Matter',
      goal: 'Update docs',
      status: 'reviewing',
      autoRounds: 1,
      maxAutoRounds: 3,
      digest: 'Docs updated.',
    },
  ]);
  const parsedCb = parseMatterCallbackEnvelope(callbackText);
  assert.equal(parsedCb.isCallback, true);
  assert.equal(parsedCb.items.length, 2);
  assert.equal(parsedCb.items[0].childSessionId, 'codex.s.w1');
  assert.equal(parsedCb.items[1].childSessionId, 'codex.s.w2');
});

test(
  'Pluggable extension isolation: zero native pollution, plugins: [] disables Matters cleanly, and custom MatterMemoryStore works',
  { timeout: 30_000 },
  async (t) => {
    const dirDisabled = await mkdtemp(join(tmpdir(), 'pier-matters-off-'));
    const dirCustom = await mkdtemp(join(tmpdir(), 'pier-matters-mem-'));

    const mockOff = createReactiveMockAdapter(dirDisabled);
    const serviceOff = new PierService(
      [{ adapter: mockOff.adapter, source: dirDisabled }],
      () => true,
    );
    const journalOff = new SendJournal(dirDisabled);
    const daemonOff = buildServer({
      service: serviceOff,
      journal: journalOff,
      plugins: [],
    });
    const baseOff = await daemonOff.listen({ host: '127.0.0.1', port: 0 });
    const clientOff = new PierClient({ baseUrl: baseOff, token: journalOff.token });
    const clientOffApi = new MattersClient(clientOff);

    const customMemory = new InMemoryMatterMemoryStore();
    const mockCustom = createReactiveMockAdapter(dirCustom);
    const serviceCustom = new PierService(
      [{ adapter: mockCustom.adapter, source: dirCustom }],
      () => true,
    );
    const journalCustom = new SendJournal(dirCustom);
    const daemonCustom = buildServer({
      service: serviceCustom,
      journal: journalCustom,
      plugins: [createMattersPlugin({ memoryStore: customMemory, coalesceMs: 60 })],
    });
    const baseCustom = await daemonCustom.listen({ host: '127.0.0.1', port: 0 });
    const clientCustom = new PierClient({ baseUrl: baseCustom, token: journalCustom.token });
    const clientCustomApi = new MattersClient(clientCustom);

    t.after(async () => {
      await daemonOff.close();
      await daemonCustom.close();
      await rm(dirDisabled, { recursive: true, force: true });
      await rm(dirCustom, { recursive: true, force: true });
    });

    // 1. With plugins: [], /api/matters/workspace returns 404, native creation works identically
    await assert.rejects(
      () => clientOffApi.mattersWorkspace(),
      (err: unknown) => err instanceof PierClientError && err.status === 404,
    );
    const nativeCreated = await clientOff.create(
      'codex',
      dirDisabled,
      'Pure native prompt',
      randomUUID(),
    );
    assert.ok(nativeCreated.sessionId);
    const nativeRecord = [...mockOff.sessions.values()][0];
    assert.equal(nativeRecord.received[0], 'Pure native prompt');

    // 2. With Matters enabled: standalone & organize-only sessions receive ZERO injection
    const standalone = await clientCustom.create(
      'codex',
      dirCustom,
      'Standalone prompt stays untouched',
      randomUUID(),
    );
    const standaloneRec = mockCustom.sessions.get(standalone.nativeId)!;
    assert.equal(standaloneRec.received[0], 'Standalone prompt stays untouched');
    assert.ok(!standaloneRec.received[0].includes('<pier-matter>'));

    // 3. 3-level recursive tree + cycle guard + inherited memory via custom pluggable store
    const root = await clientCustomApi.createMatter({
      title: 'AI Pier',
      summary: 'Top-level project',
    });
    const sub = await clientCustomApi.createMatter({ title: 'Extensions', parentId: root.id });
    const leaf = await clientCustomApi.createMatter({ title: 'ACP Runtime', parentId: sub.id });

    await assert.rejects(
      () => clientCustomApi.updateMatter(root.id, { parentId: leaf.id }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'matter_cycle',
    );

    await clientCustomApi.upsertMatterMemory(root.id, {
      key: 'architecture',
      title: 'Core Principle',
      content: 'Zero pollution for native sessions.',
    });
    await clientCustomApi.upsertMatterMemory(sub.id, {
      key: 'extension-api',
      title: 'Plugin Hook',
      content: 'Extensions register routes and event listeners.',
    });
    await clientCustomApi.upsertMatterMemory(leaf.id, {
      key: 'acp-flags',
      title: 'ACP Flags',
      content: 'Use isolated full-access flag only when requested.',
    });
    assert.equal(customMemory.upserts, 3, 'custom pluggable MatterMemoryStore received all writes');

    const leafCtx = await clientCustomApi.getMatter(leaf.id);
    assert.deepEqual(
      leafCtx.ancestors.map((a) => a.title),
      ['AI Pier', 'Extensions'],
    );
    assert.deepEqual(
      leafCtx.memory.ancestors.map((g) => ({
        title: g.matterTitle,
        keys: g.entries.map((e) => e.key),
      })),
      [
        { title: 'AI Pier', keys: ['architecture'] },
        { title: 'Extensions', keys: ['extension-api'] },
      ],
    );
    assert.deepEqual(
      leafCtx.memory.own.map((e) => e.key),
      ['acp-flags'],
    );

    // 4. Organize-only session creation gets ZERO <pier-matter>; collaborate gets role instructions and memory keys
    const organizeCreated = await clientCustom.create(
      'codex',
      dirCustom,
      'Organize only prompt',
      randomUUID(),
      { pluginData: { matters: { matterId: sub.id, role: 'member' } } },
    );
    assert.equal(
      mockCustom.sessions.get(organizeCreated.nativeId)!.received[0],
      'Organize only prompt',
      'organize mode must not inject any prompt text',
    );

    const collabCreated = await clientCustom.create(
      'codex',
      dirCustom,
      'Collaborate lead prompt',
      randomUUID(),
      {
        pierMcp: 'read-write',
        pluginData: { matters: { matterId: leaf.id, role: 'coordinator' } },
      },
    );
    const collabDelivered = mockCustom.sessions.get(collabCreated.nativeId)!.received[0];
    assert.match(collabDelivered, /<pier-matter>/);
    assert.match(collabDelivered, /memory_keys=architecture, extension-api, acp-flags/);
    assert.ok(
      !collabDelivered.includes('Zero pollution for native sessions.'),
      'full memory content must stay pull-based via MCP, never dumped into prompt',
    );

    // 5. Deleting middle Matter promotes child Matter & frees member sessions to standalone
    await clientCustomApi.deleteMatter(sub.id);
    const leafAfter = await clientCustomApi.getMatter(leaf.id);
    assert.equal(leafAfter.matter.parentId, root.id, 'child matter auto-promoted to parent');
    const orgSessionCtx = await clientCustomApi.sessionMatterContext(organizeCreated.sessionId!);
    assert.equal(
      orgSessionCtx.bound,
      false,
      'deleted matter sessions cleanly revert to standalone',
    );

    // 6. Existing native session promoted to collaborate coordinator:
    //    - organize mode gets ZERO injection on send
    //    - switching to collaborate injects <pier-matter> ONCE on first reply
    //    - replaying the same requestId is idempotent (no 409 request_conflict)
    //    - subsequent reply with a new requestId gets ZERO duplicate injection
    //    - changing role re-triggers ONE fresh introduction
    const existingNative = await clientCustom.create(
      'codex',
      dirCustom,
      'Original standalone session',
      randomUUID(),
    );
    const existingId = existingNative.sessionId!;
    const existingRec = mockCustom.sessions.get(existingNative.nativeId)!;
    const waitExistingIdle = async () => {
      mockCustom.setActivity(existingNative.nativeId, 'idle');
      await waitFor(
        async () =>
          (await clientCustom.list()).sessions.find((s) => s.id === existingId)?.activity.state ===
          'idle',
      );
    };
    await waitExistingIdle();
    await clientCustomApi.assignSessionMatter(root.id, {
      sessionId: existingId,
      role: 'coordinator',
      contextMode: 'organize',
    });
    await clientCustom.send(existingId, 'Organize reply should stay pure', randomUUID());
    assert.equal(
      existingRec.received.at(-1),
      'Organize reply should stay pure',
      'organize mode must not inject <pier-matter> on replies',
    );
    await waitExistingIdle();

    await clientCustomApi.assignSessionMatter(root.id, {
      sessionId: existingId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    let rootDetail = await clientCustomApi.getMatter(root.id);
    assert.equal(
      rootDetail.members.find((m) => m.sessionId === existingId)?.roleIntroduced,
      false,
      'not yet introduced before next reply',
    );

    const introReqId = randomUUID();
    await clientCustom.send(existingId, '帮我统筹一下接下来的需求', introReqId);
    const firstCollabMsg = existingRec.received.at(-1)!;
    assert.match(firstCollabMsg, /<pier-matter>/);
    assert.match(firstCollabMsg, /role=coordinator/);
    assert.match(firstCollabMsg, /memory_keys=architecture/);
    assert.ok(firstCollabMsg.includes(DEFAULT_ROLE_PROMPTS.coordinator));
    assert.equal(parseMatterEnvelope(firstCollabMsg).text, '帮我统筹一下接下来的需求');

    rootDetail = await clientCustomApi.getMatter(root.id);
    assert.equal(
      rootDetail.members.find((m) => m.sessionId === existingId)?.roleIntroduced,
      true,
      'marked introduced once delivered',
    );

    const sendCountAfterIntro = existingRec.received.length;
    await clientCustom.send(existingId, '帮我统筹一下接下来的需求', introReqId);
    assert.equal(existingRec.received.length, sendCountAfterIntro);

    await waitExistingIdle();
    await clientCustom.send(existingId, '第二轮普通追问', randomUUID());
    assert.equal(
      existingRec.received.at(-1),
      '第二轮普通追问',
      'must not re-inject <pier-matter> on subsequent turns',
    );
    await waitExistingIdle();

    await clientCustomApi.assignSessionMatter(root.id, {
      sessionId: existingId,
      role: 'member',
      contextMode: 'collaborate',
    });
    await clientCustom.send(existingId, '现在切回执行成员', randomUUID());
    const afterRoleChange = existingRec.received.at(-1)!;
    assert.match(afterRoleChange, /<pier-matter>/);
    assert.match(afterRoleChange, /role=member/);
    assert.ok(afterRoleChange.includes(DEFAULT_ROLE_PROMPTS.work));
    assert.equal(parseMatterEnvelope(afterRoleChange).text, '现在切回执行成员');
  },
);

test(
  'Multi-coordinator 3-level recursive delegation: coalesced callbacks, middle-layer guard, DAG cycle check, waiting-approval, human takeover, circuit breaker & escalation',
  { timeout: 45_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-delegation-'));
    const mock = createReactiveMockAdapter(dir);
    const topRec = mock.addSession('Top Coordinator M', { activity: 'idle' });
    const midRec = mock.addSession('Mid Coordinator A', { activity: 'running' });
    const workerC = mock.addSession('Worker C (Takeover)', { activity: 'idle' });
    const workerD = mock.addSession('Worker D (Circuit Breaker)', { activity: 'idle' });

    const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
    const journal = new SendJournal(dir);
    const daemon = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 80 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl: base, token: journal.token });
    const clientApi = new MattersClient(client);

    t.after(async () => {
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    const listed = (await client.list()).sessions;
    const sid = (nativeId: string) => listed.find((s) => s.nativeId === nativeId)!.id;
    const topId = sid(topRec.nativeId);
    const midId = sid(midRec.nativeId);
    const workerCId = sid(workerC.nativeId);
    const workerDId = sid(workerD.nativeId);

    // Create Matter with TWO coordinators (multi-coordinator support)
    const matter = await clientApi.createMatter({ title: 'Release v1' });
    await clientApi.assignSessionMatter(matter.id, {
      sessionId: topId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await clientApi.assignSessionMatter(matter.id, {
      sessionId: midId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // Top M supervises Mid A
    const delMA = await clientApi.createDelegation({
      matterId: matter.id,
      supervisorSessionId: topId,
      childSessionId: midId,
      goal: 'Deliver backend & docs subsystems',
    });

    // Mid A dispatches Worker B1 and Worker B2 (non-blocking)
    const dispB1 = await clientApi.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: midId,
      agent: 'codex',
      cwd: dir,
      text: 'Build backend feature B1',
      goal: 'Implement B1',
      acceptanceCriteria: 'Unit tests pass',
      requestId: randomUUID(),
    });
    const dispB2 = await clientApi.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: midId,
      agent: 'codex',
      cwd: dir,
      text: 'Write docs B2',
      goal: 'Implement B2',
      requestId: randomUUID(),
    });
    const b1Id = dispB1.receipt.sessionId!;
    const b2Id = dispB2.receipt.sessionId!;
    const b1Native = dispB1.receipt.nativeId;
    const b2Native = dispB2.receipt.nativeId;
    assert.ok(dispB1.delegation && dispB2.delegation);

    const initial = (await clientApi.mattersWorkspace()).bindings.find(
      (b) => b.sessionId === b1Id,
    )!;
    assert.equal(initial.workState, 'active');
    assert.equal(initial.summary, 'Implement B1');
    assert.equal(initial.indexedBy, 'dispatch');
    assert.ok(initial.indexedSessionUpdatedAt);
    // 1. DAG cycle guard: direct & transitive cycles rejected with 409 delegation_cycle
    await assert.rejects(
      () =>
        clientApi.createDelegation({
          matterId: matter.id,
          supervisorSessionId: b1Id,
          childSessionId: topId,
          goal: 'Illegal upward cycle',
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'delegation_cycle',
    );
    await assert.rejects(
      () =>
        clientApi.createDelegation({
          matterId: matter.id,
          supervisorSessionId: midId,
          childSessionId: midId,
          goal: 'Illegal self cycle',
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'delegation_cycle',
    );

    // 2. Native waiting-approval transparency
    mock.setActivity(b1Native, 'waiting-approval');
    await waitFor(async () => {
      const ws = await clientApi.mattersWorkspace();
      return (
        ws.delegations.find((d) => d.id === dispB1.delegation!.id)?.status === 'waiting-approval'
      );
    });

    // 3. B1 & B2 finish while Mid A is STILL running -> queued & coalesced, Mid A NOT interrupted
    mock.setActivity(b1Native, 'running');
    mock.setActivity(b1Native, 'idle', { assistantReply: 'B1 completed with 100% pass.' });
    mock.setActivity(b2Native, 'idle', { assistantReply: 'B2 docs finished.' });

    await new Promise((r) => setTimeout(r, 250));
    assert.equal(midRec.received.length, 0, 'busy supervisor Mid A must NOT be interrupted');
    assert.equal(topRec.received.length, 0, 'top supervisor M must NOT be woken yet');

    // 4. Mid A becomes idle -> receives ONE coalesced callback with BOTH B1 & B2, while Top M stays quiet!
    mock.setActivity(midRec.nativeId, 'idle', { assistantReply: 'Finished user chat turn.' });
    await waitFor(() => midRec.received.length === 1);
    const parsedMidCb = parseMatterCallbackEnvelope(midRec.received[0]);
    assert.equal(parsedMidCb.isCallback, true);
    assert.equal(parsedMidCb.items.length, 2, 'B1 & B2 must be coalesced into ONE callback');
    assert.deepEqual(parsedMidCb.items.map((i) => i.childSessionId).sort(), [b1Id, b2Id].sort());

    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      topRec.received.length,
      0,
      'Top M must NOT be woken prematurely while Mid A still has open child delegations',
    );

    const afterCallback = (await clientApi.getMatter(matter.id)).members.find(
      (m) => m.sessionId === b1Id,
    )!;
    assert.ok(afterCallback.lastDigest?.includes('B1 completed'));
    assert.equal(afterCallback.indexedSessionUpdatedAt, initial.indexedSessionUpdatedAt);
    assert.equal(afterCallback.indexStatus, 'stale');
    assert.equal(afterCallback.dirty, true);
    // 5. Mid A accepts B1 & B2 (marks both completed) and completes its turn -> bubbles up and wakes Top M!
    await clientApi.updateDelegation(dispB1.delegation.id, {
      status: 'completed',
      lastSummary: 'Accepted',
    });
    const accepted = (await clientApi.getMatter(matter.id)).members.find(
      (m) => m.sessionId === b1Id,
    )!;
    assert.equal(accepted.workState, 'done');
    assert.equal(accepted.lastDigest, 'Accepted');
    assert.equal(accepted.indexStatus, 'stale');
    await clientApi.updateDelegation(dispB2.delegation.id, { status: 'completed' });
    mock.setActivity(midRec.nativeId, 'idle', {
      assistantReply: 'Verified B1 & B2; both subsystems are ready.',
    });

    await waitFor(() => topRec.received.length === 1);
    const parsedTopCb = parseMatterCallbackEnvelope(topRec.received[0]);
    assert.equal(parsedTopCb.isCallback, true);
    assert.equal(parsedTopCb.items.length, 1);
    assert.equal(parsedTopCb.items[0].childSessionId, midId);
    assert.equal(parsedTopCb.items[0].delegationId, delMA.id);
    assert.match(topRec.received[0], /Verified B1 & B2/);

    await clientApi.updateDelegation(delMA.id, { status: 'completed' });
    assert.equal(
      (await clientApi.getMatter(matter.id)).members.find((m) => m.sessionId === midId)?.workState,
      'active',
    );
    // 6. Agent and human messages keep the delegation active.
    const delMC = await clientApi.createDelegation({
      matterId: matter.id,
      supervisorSessionId: topId,
      childSessionId: workerCId,
      goal: 'Handle C',
    });
    const mcpSendRes = await client.callAgentTool('session_send', {
      sessionId: workerCId,
      text: 'Coordinator nudge via MCP',
      requestId: randomUUID(),
    });
    assert.ok(mcpSendRes);
    let wsAfterMcp = await clientApi.mattersWorkspace();
    assert.equal(
      wsAfterMcp.delegations.find((d) => d.id === delMC.id)?.status,
      'active',
      'MCP session_send must NOT trigger human takeover pause',
    );

    await execFileAsync(
      process.execPath,
      [cliEntry, 'send', workerCId, '--as-agent', '--text', 'Review next step'],
      { env: { ...process.env, PIER_PORT: new URL(base).port, PIER_STATE_DIR: dir } },
    );
    assert.equal(
      (await clientApi.mattersWorkspace()).delegations.find((d) => d.id === delMC.id)?.status,
      'active',
    );
    await client.send(workerCId, 'Human stepping in directly', randomUUID());
    await waitFor(
      async () =>
        (await clientApi.mattersWorkspace()).delegations.find((d) => d.id === delMC.id)
          ?.inputRev === 2,
    );
    assert.equal(
      (await clientApi.mattersWorkspace()).delegations.find((d) => d.id === delMC.id)?.status,
      'active',
    );
    const before = topRec.received.length;
    mock.setActivity(topRec.nativeId, 'idle');
    // Drain the two messages queued while workerC was still running the MCP turn:
    // first 'Review next step', then 'Human stepping in directly'.
    mock.setActivity(workerC.nativeId, 'idle');
    await waitFor(() => workerC.received.includes('Review next step'));
    mock.setActivity(workerC.nativeId, 'idle');
    await waitFor(() => workerC.received.includes('Human stepping in directly'));
    mock.setActivity(workerC.nativeId, 'idle', { assistantReply: 'Done with human turn.' });
    await waitFor(() => topRec.received.length === before + 1);
    assert.match(parseMatterCallbackEnvelope(topRec.received.at(-1)!).body, /Done with human turn/);
    await clientApi.updateDelegation(delMC.id, { status: 'completed' });
    await assert.rejects(() => clientApi.takeoverDelegation(delMC.id), { status: 409 });
    const topCountBefore = topRec.received.length;

    // 7. Circuit breaker (maxAutoRounds: 1) & explicit escalation
    const delMD = await clientApi.createDelegation({
      matterId: matter.id,
      supervisorSessionId: topId,
      childSessionId: workerDId,
      goal: 'Bounded retry task',
      maxAutoRounds: 1,
    });
    // Ensure Top M is idle so round 1 wakes Top M
    mock.setActivity(topRec.nativeId, 'idle');
    mock.setActivity(workerD.nativeId, 'running');
    mock.setActivity(workerD.nativeId, 'idle', { assistantReply: 'Attempt 1 output.' });
    await waitFor(() => topRec.received.length === topCountBefore + 1);

    // Round 2: Top M sends Worker D back to work during review, finishes its turn, and Worker D finishes -> hits maxAutoRounds (1/1) -> needs-human!
    mock.setActivity(workerD.nativeId, 'running');
    mock.setActivity(topRec.nativeId, 'idle');
    mock.setActivity(workerD.nativeId, 'idle', { assistantReply: 'Attempt 2 output.' });
    await waitFor(async () => {
      const ws = await clientApi.mattersWorkspace();
      return ws.delegations.find((d) => d.id === delMD.id)?.status === 'needs-human';
    });
    const tripped = (await clientApi.mattersWorkspace()).delegations.find(
      (d) => d.id === delMD.id,
    )!;
    assert.match(tripped.escalation?.reason ?? '', /熔断/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      topRec.received.length,
      topCountBefore + 1,
      'circuit-broken delegation must escalate to human without auto-waking supervisor',
    );

    // 8. Explicit escalation to human
    const escalated = await clientApi.escalateDelegation(delMA.id, {
      reason: '需要确认是否保留旧版 API 兼容',
      options: ['保留兼容层', '直接移除'],
      toHuman: true,
    });
    assert.equal(escalated.status, 'needs-human');
    assert.deepEqual(escalated.escalation?.options, ['保留兼容层', '直接移除']);
  },
);

test('Roster HTTP snapshots, scoped totals, ordered buckets and explicit re-indexing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-roster-'));
  const mock = createReactiveMockAdapter(dir);
  const names = [
    'active',
    'lead',
    'fresh',
    'stale',
    'done',
    'done stale',
    'archive',
    'waiting',
    'running',
  ];
  const records = names.map((name) =>
    mock.addSession(name, {
      activity: name === 'waiting' ? 'waiting-approval' : name === 'running' ? 'running' : 'idle',
    }),
  );
  records.forEach((record, i) => {
    record.updatedAt = new Date(Date.UTC(2025, 0, i + 1)).toISOString();
  });
  const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
  const journal = new SendJournal(dir);
  const daemon = buildServer({ service, journal, plugins: [createMattersPlugin()] });
  const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  });
  const client = new PierClient({ baseUrl: base, token: journal.token });
  const clientApi = new MattersClient(client);
  const root = await clientApi.createMatter({ title: 'Root' });
  const sub = await clientApi.createMatter({ title: 'Branch', parentId: root.id });
  const leaf = await clientApi.createMatter({ title: 'Leaf', parentId: sub.id });
  const ids = new Map((await client.list()).sessions.map((m) => [m.title, m.id]));
  const id = (name: string) => ids.get(name)!;
  for (const name of names) {
    const binding = await clientApi.assignSessionMatter(name === 'archive' ? leaf.id : root.id, {
      sessionId: id(name),
      role: name === 'lead' ? 'coordinator' : 'member',
    });
    assert.equal(binding.contextMode, name === 'lead' ? 'collaborate' : 'organize');
  }
  await assert.rejects(
    () =>
      clientApi.dispatchMatterSession({
        matterId: root.id,
        delegate: false,
        text: 'Task',
        goal: 'Goal',
        cwd: dir,
      }),
    (err: unknown) => err instanceof PierClientError && err.status === 400,
  );
  await assert.rejects(
    () =>
      clientApi.dispatchMatterSession({
        matterId: root.id,
        text: 'Task',
        goal: 'Goal',
        supervisorSessionId: 'missing',
      }),
    (err: unknown) => err instanceof PierClientError && err.status === 400,
  );
  const note = clientApi.updateMatterSessionIndex.bind(clientApi);
  assert.equal((await clientApi.getMatter(root.id)).rosterSummary.unindexed, 8);
  for (const input of [
    {},
    { tags: [' '] },
    { summary: 'a'.repeat(501) },
    { workState: 'other' as never },
  ]) {
    await assert.rejects(
      () => note(id('fresh'), input),
      (err: unknown) => err instanceof PierClientError && err.status === 400,
    );
  }
  const reviewed = await note(id('fresh'), {
    summary: 'Indexed',
    tags: [' Test  suite ', 'test SUITE'],
  });
  assert.equal(reviewed.indexStatus, 'fresh');
  assert.equal(reviewed.binding.indexedSessionUpdatedAt, records[2].updatedAt);
  assert.deepEqual(reviewed.binding.tags, ['Test suite']);
  for (const name of ['stale', 'done stale'])
    await note(id(name), {
      summary: 'In progress',
      indexedSessionUpdatedAt: '2024-01-01T00:00:00Z',
    });
  for (const name of ['done', 'done stale']) await note(id(name), { workState: 'done' });
  await note(id('archive'), { workState: 'archived' });
  const all = await clientApi.getMatter(root.id, { includeDescendants: true });
  assert.deepEqual(
    all.members.map((m) => m.title),
    ['running', 'waiting', 'stale', 'lead', 'active', 'fresh', 'done stale', 'done', 'archive'],
  );
  assert.deepEqual(all.rosterSummary, {
    total: 9,
    returned: 9,
    active: 6,
    dirty: 6,
    fresh: 1,
    stale: 2,
    unindexed: 6,
    done: 2,
    archived: 1,
    running: 2,
  });
  const filtered = await clientApi.getMatter(root.id, {
    query: 'STALE',
    onlyActive: true,
    includeDescendants: true,
  });
  assert.deepEqual(filtered.rosterSummary, { ...all.rosterSummary, returned: 1 });
  assert.equal(filtered.members[0].title, 'stale');
  assert.equal(filtered.filters?.query, 'STALE');
  for (const query of ['test SUITE', 'Indexed', id('fresh')])
    assert.equal((await clientApi.getMatter(root.id, { query })).members[0].sessionId, id('fresh'));
  assert.equal(
    (await clientApi.getMatter(root.id, { query: 'leaf', includeDescendants: true })).members[0]
      .matterId,
    leaf.id,
  );
  assert.equal((await clientApi.getMatter(root.id, { query: dir })).members.length, 8);
  mock.setActivity(records[2].nativeId, 'idle', { assistantReply: 'Update' });
  await waitFor(
    async () =>
      (await clientApi.getMatter(root.id, { query: 'Indexed' })).members[0].indexStatus === 'stale',
  );
  assert.equal((await note(id('fresh'), { tags: [] })).dirty, true);
  assert.equal((await note(id('fresh'), { summary: 'Updated' })).indexStatus, 'fresh');
  assert.equal((await note(id('fresh'), { summary: null })).indexStatus, 'unindexed');
  assert.equal(mock.sessions.get(records[2].nativeId)?.received.length, 0);
  const links = [];
  for (const name of ['lead', 'active'])
    links.push(
      await clientApi.createDelegation({
        matterId: root.id,
        supervisorSessionId: id(name),
        childSessionId: id('fresh'),
        goal: 'Check',
      }),
    );
  for (const [i, link] of links.entries()) {
    await clientApi.updateDelegation(link.id, { status: 'completed', lastSummary: 'Outcome' });
    const child = (await clientApi.getMatter(root.id, { query: 'Outcome' })).members[0];
    assert.equal(child.workState, i === 0 ? 'active' : 'done');
  }
});

test('Stdio MCP Matter tools & pier matter CLI end-to-end', { timeout: 45_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-mcp-cli-'));
  const mock = createReactiveMockAdapter(dir);
  const existing = mock.addSession('Existing thread', { activity: 'idle' });
  const leadRec = mock.addSession('CLI Lead Session', { activity: 'idle' });
  const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir, {});
  providers.registerExtension('test-gateway', {
    providers: [
      {
        id: 'gateway',
        label: 'Gateway',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        defaultModel: 'alpha',
        listModels: async () => [
          { id: 'alpha', name: 'Alpha', efforts: [{ id: 'medium', description: '' }] },
        ],
      },
    ],
  });
  const daemon = buildServer({
    service,
    journal,
    providers,
    plugins: [createMattersPlugin({ coalesceMs: 60 })],
  });
  const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
  const port = new URL(base).port;
  const env = { ...process.env, HOME: dir, PIER_STATE_DIR: dir, PIER_PORT: port };

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, 'mcp'],
    env: { PIER_STATE_DIR: dir, PIER_PORT: port },
    stderr: 'pipe',
  });
  const mcp = new Client({ name: 'matters-mcp-client', version: '1' });
  t.after(async () => {
    await mcp.close();
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  });
  await mcp.connect(transport);
  const tools = (await mcp.listTools()).tools;
  assert.equal(tools.length, 20);
  assert.deepEqual(
    tools
      .filter((tool) => tool.name.startsWith('matter'))
      .map((tool) => tool.name)
      .sort(),
    [
      'matter_assign',
      'matter_context',
      'matter_delegate',
      'matter_delegations',
      'matter_dispatch',
      'matter_escalate',
      'matter_memory_upsert',
      'matter_session_note',
      'matters_list',
    ],
  );
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
  const deferredMatterSearch = await call('pier_tools_search', { prefix: 'matter', limit: 50 });
  assert.equal(deferredMatterSearch.isError, undefined);
  const deferredMatterNames = (
    (deferredMatterSearch.structuredContent?.tools ?? []) as Array<{ name: string }>
  ).map((tool) => tool.name);
  assert.deepEqual(
    deferredMatterNames.sort(),
    [
      'matter_preset_list',
      'matter_preset_preview',
      'matter_preset_apply',
      'matter_preset_custom',
      'matter_templates',
      'matter_intake_candidates',
      'matter_route',
      'matter_update',
      'matter_unassign',
      'matter_handover',
      'matter_progress',
      'matter_distill_submit',
      'matter_context_pack_get',
      'matter_context_pack_set',
      'matter_native_groups_list',
      'matter_import_groups',
      'matter_learn_habits',
      'matter_directory_list',
      'matter_directory_register',
      'matter_directory_call',
      'matter_directory_calls',
      'matter_global_memory_list',
      'matter_global_memory_get',
      'matter_global_memory_upsert',
      'matter_global_memory_delete',
      'matter_bootstrap',
      'matter_create',
      'matter_memory_delete',
    ].sort(),
  );
  await execFileAsync(
    process.execPath,
    [cliEntry, 'plugin', 'add', fileURLToPath(new URL('../plugins/matters/', import.meta.url))],
    { env },
  );

  const listed = (await service.list()).sessions;
  const leadId = listed.find((s) => s.nativeId === leadRec.nativeId)!.id;

  // 1. MCP: matter_create -> matters_list -> matter_memory_upsert -> matter_dispatch -> matter_context -> matter_delegate -> matter_escalate -> matter_memory_delete
  const createdRoot = await call('matter_create', {
    title: 'MCP Root Matter',
    summary: 'Created via MCP',
  });
  assert.equal(createdRoot.isError, undefined);
  const rootId = createdRoot.structuredContent?.id as string;
  assert.ok(rootId);

  const createdSub = await call('matter_create', {
    title: 'MCP Sub Matter',
    parentId: rootId,
  });
  const subId = createdSub.structuredContent?.id as string;

  const listRes = await call('matters_list', { parentId: rootId });
  assert.equal((listRes.structuredContent?.matters as { id: string }[]).length, 1);

  await call('matter_memory_upsert', {
    matterId: rootId,
    key: 'rules',
    title: 'Rules',
    content: 'Always verify builds.',
  });

  const sessionId = listed.find((session) => session.nativeId === existing.nativeId)!.id;
  const assigned = await call('matter_assign', { matterId: rootId, sessionId });
  assert.equal(assigned.isError, undefined);
  assert.equal(assigned.structuredContent?.sessionId, sessionId);
  assert.equal(assigned.structuredContent?.role, 'member');
  assert.equal(mock.creations.size, 0);

  const selection = {
    provider: 'gateway',
    model: 'alpha',
    effort: 'medium',
    permissionMode: 'review',
  };
  mock.selections.set(leadRec.nativeId, selection);
  const dispatchRes = await call('matter_dispatch', {
    matterId: subId,
    supervisorSessionId: leadId,
    text: 'Verify MCP dispatch flow',
    goal: 'Verify dispatch',
    requestId: randomUUID(),
  });
  assert.equal(dispatchRes.isError, undefined);
  const childSessionId = (dispatchRes.structuredContent?.receipt as { sessionId: string })
    .sessionId;
  const delegationId = (dispatchRes.structuredContent?.delegation as { id: string }).id;
  assert.ok(childSessionId && delegationId);

  const createdNative = (dispatchRes.structuredContent?.receipt as { nativeId: string }).nativeId;
  assert.deepEqual(mock.creations.get(createdNative), selection);
  const leadContext = (
    await call('matter_context', { sessionId: leadId, query: leadId, onlyActive: true })
  ).structuredContent as unknown as MatterContextSnapshot;
  assert.equal(leadContext.members[0].indexStatus, 'unindexed');
  const mcpNote = await call('matter_session_note', {
    sessionId: leadId,
    summary: 'Lead overview',
    tags: ['Lead'],
  });
  assert.equal(mcpNote.structuredContent?.indexStatus, 'fresh');
  const scoped = (
    await call('matter_context', {
      matterId: rootId,
      query: 'overview',
      includeDescendants: true,
      onlyActive: true,
    })
  ).structuredContent as unknown as MatterContextSnapshot;
  assert.equal(scoped.rosterSummary.returned, 1);
  assert.equal(scoped.members[0].sessionId, leadId);
  const ctxRes = await call('matter_context', { sessionId: childSessionId });
  assert.equal(ctxRes.isError, undefined);
  const ctxData = ctxRes.structuredContent as {
    matter: { id: string };
    memory: { ancestors: Array<{ entries: Array<{ key: string }> }> };
  };
  assert.equal(ctxData.matter.id, subId);
  assert.equal(ctxData.memory.ancestors[0].entries[0].key, 'rules');

  const escRes = await call('matter_escalate', {
    delegationId,
    reason: 'Need confirmation on API shape',
    options: ['Option A', 'Option B'],
    toHuman: true,
  });
  assert.equal(escRes.isError, undefined);
  assert.equal(escRes.structuredContent?.status, 'needs-human');

  const closeRes = await call('matter_delegate', {
    delegationId,
    status: 'completed',
    lastSummary: 'Accepted via MCP',
  });
  assert.equal(closeRes.isError, undefined);
  assert.equal(closeRes.structuredContent?.status, 'completed');

  const delMemRes = await call('matter_memory_delete', { matterId: rootId, key: 'rules' });
  assert.equal(delMemRes.isError, undefined);

  // 2. CLI: pier matter list / create / memory set / assign / show
  const cliCreate = await execFileAsync(
    process.execPath,
    [cliEntry, 'matter', 'create', 'CLI Matter', '--parent', rootId],
    { env },
  );
  const cliMatter = JSON.parse(cliCreate.stdout) as { id: string; parentId: string };
  assert.equal(cliMatter.parentId, rootId);

  await execFileAsync(
    process.execPath,
    [
      cliEntry,
      'matter',
      'memory',
      cliMatter.id,
      '--set',
      'env',
      '--title',
      'Runtime',
      '--content',
      'Node 24 required',
    ],
    { env },
  );
  await execFileAsync(
    process.execPath,
    [cliEntry, 'matter', 'assign', cliMatter.id, leadId, '--role', 'coordinator'],
    { env },
  );
  const cliShow = await execFileAsync(
    process.execPath,
    [cliEntry, 'matter', 'show', cliMatter.id],
    { env },
  );
  const shown = JSON.parse(cliShow.stdout) as {
    members: Array<{ sessionId: string; role: string }>;
    memory: { own: Array<{ key: string }> };
  };
  assert.equal(shown.members[0].sessionId, leadId);
  assert.equal(shown.members[0].role, 'coordinator');
  assert.equal(shown.memory.own[0].key, 'env');

  const cli = async (...args: string[]) =>
    JSON.parse(
      (await execFileAsync(process.execPath, [cliEntry, 'matter', ...args], { env })).stdout,
    );
  assert.equal((await cli('settings')).autoWorktreeEnabled, false);
  const settings = await cli(
    'settings',
    '--auto-worktree',
    'on',
    '--auto-group',
    'off',
    '--set',
    '{"rolePrompts":{"plan":"Plan"}}',
  );
  assert.equal(settings.autoWorktreeEnabled, true);
  assert.equal(settings.autoGroupEnabled, false);
  assert.equal(settings.rolePrompts.plan, 'Plan');
  assert.equal((await cli('show', cliMatter.id)).members[0].contextMode, 'collaborate');

  // New matter defaults to matterLimits.defaultMaxAutoRounds (20), and `pier matter update` supports
  // `--max-auto-rounds <0..100>` alongside `--permission-mode` / `--clear-permission-mode`.
  assert.equal(
    (await cli('show', cliMatter.id)).matter.policy.defaultMaxAutoRounds,
    matterLimits.defaultMaxAutoRounds,
  );
  const updatedCli = await cli('update', cliMatter.id, '--permission-mode', 'read-only');
  assert.equal(updatedCli.policy.defaultPermissionMode, 'read-only');
  const clearedCli = await cli('update', cliMatter.id, '--clear-permission-mode');
  assert.equal(clearedCli.policy.defaultPermissionMode, undefined);
  const updatedRounds100 = await cli('update', cliMatter.id, '--max-auto-rounds', '100');
  assert.equal(updatedRounds100.policy.defaultMaxAutoRounds, 100);
  const updatedRounds20 = await cli('update', cliMatter.id, '--max-auto-rounds', '20');
  assert.equal(updatedRounds20.policy.defaultMaxAutoRounds, 20);
  for (const badRounds of ['101', '-1']) {
    await assert.rejects(() =>
      execFileAsync(
        process.execPath,
        [cliEntry, 'matter', 'update', cliMatter.id, `--max-auto-rounds=${badRounds}`],
        { env },
      ),
    );
  }
  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        [
          cliEntry,
          'matter',
          'update',
          cliMatter.id,
          '--permission-mode',
          'ask',
          '--clear-permission-mode',
        ],
        { env },
      ),
    (error: unknown) =>
      error instanceof Error &&
      /不能同时使用/.test(`${error.message} ${(error as { stderr?: string }).stderr ?? ''}`),
  );

  mock.selections.delete(leadRec.nativeId);
  mock.catalogSelections.set(leadRec.nativeId, selection);
  const child = await cli(
    'dispatch',
    cliMatter.id,
    '--supervisor',
    leadId,
    '--goal',
    'Check CLI',
    '--role',
    'coordinator',
    '--acceptance',
    'Verified',
    '--max-auto-rounds',
    '2',
  );
  assert.deepEqual(mock.creations.get(child.nativeId), selection);
  const childRec = mock.sessions.get(child.nativeId)!;
  assert.equal(childRec.cwd, dir);
  assert.ok(parseMatterEnvelope(childRec.received[0]).text === 'Check CLI');
  const cliCtx = await cli(
    'show',
    rootId,
    '--query',
    'Check CLI',
    '--only-active',
    '--descendants',
  );
  assert.equal(cliCtx.members[0].summary, 'Check CLI');
  assert.equal(cliCtx.members[0].role, 'coordinator');
  mock.setActivity(child.nativeId, 'waiting-approval');
  await waitFor(() =>
    leadRec.received.some((text) =>
      parseMatterCallbackEnvelope(text).items.some(
        (item) => item.childSessionId === child.sessionId && item.status === 'waiting-approval',
      ),
    ),
  );
  const approval = (await cli('show', cliMatter.id)).delegations.find(
    (d: { childSessionId: string }) => d.childSessionId === child.sessionId,
  );
  assert.equal(approval.status, 'waiting-approval');
  assert.equal(approval.autoRounds, 0);
  assert.equal(approval.pendingCallback, false);
  assert.equal((await cli('takeover', approval.id)).status, 'paused-by-human');
  assert.equal((await cli('resume', approval.id)).status, 'waiting-approval');
  const solo = await cli(
    'dispatch',
    cliMatter.id,
    '--no-delegate',
    '--agent',
    'codex',
    '--cwd',
    dir,
    '--goal',
    'Solo',
    '--text',
    'Work',
    '--mcp',
    'read',
  );
  assert.equal(mock.creations.get(solo.nativeId), undefined);
  assert.equal(
    (await cli('note', leadId, '--clear-summary', '--clear-tags')).indexStatus,
    'unindexed',
  );
  const cliNote = await cli(
    'note',
    leadId,
    '--summary',
    'Verified',
    '--tags',
    'one,two',
    '--state',
    'active',
  );
  assert.equal(cliNote.indexStatus, 'fresh');
  assert.deepEqual(cliNote.binding.tags, ['one', 'two']);
  // 3. CLI: pier --help advertises skill self-discovery & pier skill print / path / install work
  const helpOut = await execFileAsync(process.execPath, [cliEntry, '--help'], { env });
  assert.match(helpOut.stdout, /pier skill print/);
  assert.match(helpOut.stdout, /pier skill install/);

  const printedSkill = await execFileAsync(process.execPath, [cliEntry, 'skill', 'print'], {
    env,
  });
  assert.match(printedSkill.stdout, /^---\nname: ai-pier/m);
  assert.match(printedSkill.stdout, /pier-matters/);
  assert.match(printedSkill.stdout, /pier matter start\|list\|show\|create\|assign/);

  const fakeHome = await mkdtemp(join(tmpdir(), 'pier-skill-home-'));
  try {
    const installed = await execFileAsync(
      process.execPath,
      [cliEntry, 'skill', 'install', '--target', 'all'],
      { env: { ...env, HOME: fakeHome } },
    );
    const installOut = JSON.parse(installed.stdout) as {
      installed: string[];
      pluginSkills?: string[];
    };
    assert.equal(installOut.installed.length, 3);
    for (const dest of installOut.installed) {
      const body = await readFile(dest, 'utf8');
      assert.match(body, /name: ai-pier/);
    }
    const mattersSkillPaths = (installOut.pluginSkills ?? []).filter((p) =>
      p.endsWith('pier-matters/SKILL.md'),
    );
    assert.equal(mattersSkillPaths.length, 3);
    for (const dest of mattersSkillPaths) {
      const body = await readFile(dest, 'utf8');
      assert.match(body, /^---\nname: pier-matters/m);
      assert.match(body, /pier matter assign/);
    }
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test(
  'Matter dispatch adapts pierMcp for runtimes without dynamic MCP (e.g. desktop app adapters) while still rejecting explicit unsupported pierMcp',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-nomcp-'));
    const mock = createReactiveMockAdapter(dir);
    const desktopAdapter = { ...mock.adapter, agent: 'agy-app', supportsPierMcp: false };
    const leadRec = mock.addSession('Desktop Coordinator', { activity: 'idle' });
    mock.selections.set(leadRec.nativeId, { model: 'gemini-4-neon', effort: 'xhigh' });
    const service = new PierService(
      [{ adapter: desktopAdapter, source: dir, label: 'Agy App' }],
      () => true,
    );
    const journal = new SendJournal(dir);
    const daemon = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(base).port;
    const env = { ...process.env, HOME: dir, PIER_STATE_DIR: dir, PIER_PORT: port };
    t.after(async () => {
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    await execFileAsync(
      process.execPath,
      [cliEntry, 'plugin', 'add', fileURLToPath(new URL('../plugins/matters/', import.meta.url))],
      { env },
    );
    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const root = await matters.createMatter({ title: 'Desktop Matter' });
    const leadId = (await service.list()).sessions.find((s) => s.nativeId === leadRec.nativeId)!.id;
    await matters.assignSessionMatter(root.id, { sessionId: leadId, role: 'coordinator' });

    // 1. CLI `pier matter dispatch` omitting --mcp succeeds on agy-app, inherits model,
    //    and does NOT implicitly copy supervisor's high-cost xhigh effort.
    const cliOut = await execFileAsync(
      process.execPath,
      [
        cliEntry,
        'matter',
        'dispatch',
        root.id,
        '--supervisor',
        leadId,
        '--goal',
        'Run desktop task',
        '--text',
        'Execute desktop task cleanly',
      ],
      { env },
    );
    const cliReceipt = JSON.parse(cliOut.stdout) as { sessionId: string; nativeId: string };
    assert.ok(cliReceipt.sessionId.startsWith('agy-app.'));
    assert.deepEqual(mock.creations.get(cliReceipt.nativeId), {
      model: 'gemini-4-neon',
    });
    const createdRec = mock.sessions.get(cliReceipt.nativeId);
    assert.ok(createdRec);
    assert.match(createdRec.messages[0].text, new RegExp(`pier matter show ${root.id}`));

    // 2. Explicit pierMcp: 'read-write' on unsupported runtime still fails with 409 pier_mcp_unavailable
    await assert.rejects(
      matters.dispatchMatterSession({
        matterId: root.id,
        supervisorSessionId: leadId,
        goal: 'Should reject explicit MCP',
        text: 'Reject me',
        pierMcp: 'read-write',
        requestId: randomUUID(),
      }),
      { code: 'pier_mcp_unavailable', status: 409 },
    );

    // 3. Omitting --supervisor auto-binds the matter's sole coordinator and creates a delegation
    const autoOut = await execFileAsync(
      process.execPath,
      [
        cliEntry,
        'matter',
        'dispatch',
        root.id,
        '--goal',
        'Auto-bind sole coordinator',
        '--text',
        'Verify auto-delegation callback binding',
      ],
      { env },
    );
    const autoReceipt = JSON.parse(autoOut.stdout) as { sessionId: string };
    const autoDelegations = await matters.listDelegations({
      matterId: root.id,
      childSessionId: autoReceipt.sessionId,
    });
    assert.equal(autoDelegations.length, 1);
    assert.equal(autoDelegations[0].supervisorSessionId, leadId);

    // 4. --no-delegate explicitly opts out of auto-delegation
    const noDelOut = await execFileAsync(
      process.execPath,
      [
        cliEntry,
        'matter',
        'dispatch',
        root.id,
        '--no-delegate',
        '--agent',
        'agy-app',
        '--cwd',
        dir,
        '--goal',
        'Opt out of delegation',
        '--text',
        'Standalone collaborator task',
      ],
      { env },
    );
    const noDelReceipt = JSON.parse(noDelOut.stdout) as { sessionId: string };
    const noDelDelegations = await matters.listDelegations({
      matterId: root.id,
      childSessionId: noDelReceipt.sessionId,
    });
    assert.equal(noDelDelegations.length, 0);

    // 5. Multiple coordinators without supervisorSessionId reject with 400 ambiguous_supervisor
    await matters.assignSessionMatter(root.id, {
      sessionId: autoReceipt.sessionId,
      role: 'coordinator',
    });
    await assert.rejects(
      matters.dispatchMatterSession({
        matterId: root.id,
        goal: 'Ambiguous lead dispatch',
        text: 'Must specify supervisor',
        requestId: randomUUID(),
      }),
      { code: 'ambiguous_supervisor', status: 400 },
    );
  },
);

test(
  'Web UI Playwright E2E: side-by-side Matter tree + standalone sessions, MatterDrawer, and stripped <pier-matter> bubbles',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-web-'));
    const mock = createReactiveMockAdapter(dir);
    const standaloneRec = mock.addSession('Standalone Debug Session', {
      initialMessages: [{ id: 'm1', role: 'user', text: 'Just checking logs' }],
    });
    const rootLeadRec = mock.addSession('Root Architect Session', {
      initialMessages: [{ id: 'rm1', role: 'user', text: 'Own root architecture' }],
    });
    const subWorkerRec = mock.addSession('Same Matter Worker', {
      initialMessages: [{ id: 'sm1', role: 'user', text: 'Implement worker logic' }],
    });
    const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
    const journal = new SendJournal(dir);
    const daemon = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl: base, token: journal.token });
    const clientApi = new MattersClient(client);

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    // Seed Root Matter -> Sub Matter, shared memory, and collaborating sessions across the tree
    const root = await clientApi.createMatter({ title: 'AI Pier Dev', summary: 'Core workspace' });
    await clientApi.upsertMatterMemory(root.id, {
      key: 'design',
      title: 'Architecture Note',
      content: 'Keep native sessions clean.',
    });
    const sub = await clientApi.createMatter({ title: 'Matters Feature', parentId: root.id });
    const allSeeded = (await client.list()).sessions;
    const rootLeadId = allSeeded.find((s) => s.nativeId === rootLeadRec.nativeId)!.id;
    const subWorkerId = allSeeded.find((s) => s.nativeId === subWorkerRec.nativeId)!.id;
    await clientApi.assignSessionMatter(root.id, {
      sessionId: rootLeadId,
      role: 'coordinator',
      contextMode: 'organize',
    });
    await clientApi.assignSessionMatter(sub.id, {
      sessionId: subWorkerId,
      role: 'member',
      contextMode: 'organize',
    });
    const createdLead = await client.create(
      'codex',
      dir,
      'Lead this matters feature',
      randomUUID(),
      {
        pierMcp: 'read-write',
        pluginData: {
          matters: { matterId: sub.id, role: 'coordinator', contextMode: 'collaborate' },
        },
      },
    );
    assert.ok(createdLead.sessionId);
    await clientApi.createDelegation({
      matterId: sub.id,
      supervisorSessionId: createdLead.sessionId,
      childSessionId: subWorkerId,
      goal: 'Verify status badges',
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const loaded = new Set<string>();
    page.on('response', (res) => {
      if (res.ok()) loaded.add(new URL(res.url()).pathname);
    });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);

    // 1. Focused Matter workspace sits cleanly behind the sticky Scope Switcher Bar
    await page.waitForSelector('[data-testid="matter-tree"]');
    assert.ok(loaded.has('/api/plugins/matters/web/entry.js'));
    assert.ok(loaded.has('/api/plugins/matters/web/style.css'));
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    const sidebarText = await page.locator('aside.sidebar').textContent();
    assert.match(sidebarText ?? '', /AI Pier Dev/);
    assert.match(sidebarText ?? '', /Matters Feature/);
    assert.match(sidebarText ?? '', /主控/);
    // Scoped Matter focus suppresses standalone clutter until user switches to 独立 tab
    assert.doesNotMatch(sidebarText ?? '', /Standalone Debug Session/);
    await page.locator('.sidebar-plugin-pill.is-active').waitFor();
    // Visual layout regression guards: compact horizontal create button, host AgentLogo SVG
    const createBtnBox = await page.getByTestId('create-matter-btn').boundingBox();
    assert.ok(
      createBtnBox && createBtnBox.width >= createBtnBox.height && createBtnBox.height <= 34,
    );
    assert.ok(
      (await page
        .locator('[data-testid="matter-tree"] [data-testid="session-row"] .runtime-badge')
        .count()) > 0,
      'Matter tree session rows must reuse host AgentLogo (.runtime-badge) rendering',
    );
    // 1-click switch to Standalone scope reveals standalone session, then 1-click back to Matter
    await page.getByTestId('matter-scope-standalone').click();
    await page.locator('aside.sidebar').getByText('Standalone Debug Session').waitFor();
    await page.locator('aside.sidebar').getByText('独立会话').waitFor();
    await page.getByTestId('matter-picker-btn').click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${root.id}"]`).click();

    // 2. Open the collaborating coordinator session -> <pier-matter> XML is stripped from user bubble!
    await page.locator(`[data-session-id="${createdLead.sessionId}"]`).first().click();
    await page.waitForSelector('[data-testid="thread-matter-badge"]');
    await page
      .locator('[data-testid="transcript"]')
      .getByText('Lead this matters feature')
      .waitFor();
    const transcriptText = await page.locator('[data-testid="transcript"]').textContent();
    assert.match(transcriptText ?? '', /Lead this matters feature/);
    assert.ok(
      !(transcriptText ?? '').includes('<pier-matter>'),
      'raw <pier-matter> tag must never leak into the transcript UI',
    );

    // 3. @mention popover prioritizes same-Matter > same-Matter-tree > standalone
    await page.locator('[data-testid="compose-mention-btn"]').click();
    await page.waitForSelector('[data-testid="mention-popover"]');
    const optionIds = await page
      .locator('[data-testid="mention-option"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')));
    assert.equal(optionIds[0], subWorkerId, 'same-Matter session must rank first in @mention');
    assert.equal(optionIds[1], rootLeadId, 'same-Matter-tree ancestor session must rank second');
    await page.keyboard.press('Escape');

    // 4. Click Matter badge in ThreadHeader -> opens MatterDrawer with inherited ancestor memory
    await page.locator('[data-testid="thread-matter-badge"]').click();
    await page.waitForSelector('[data-testid="matter-drawer"]');
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    await pickPierSelectOption(page, page.getByLabel('默认权限'), 'full-access');
    await page.getByRole('button', { name: '保存修改' }).click();
    await page.locator('.matter-meta-pills').getByText('默认权限：完全访问').waitFor();
    assert.equal(
      (await clientApi.getMatter(sub.id)).matter.policy.defaultPermissionMode,
      'full-access',
    );
    await page.getByRole('tab', { name: /共享记忆/ }).click();
    const drawerText = await page.locator('[data-testid="matter-drawer"]').textContent();
    assert.match(drawerText ?? '', /继承自 AI Pier Dev/);
    assert.match(drawerText ?? '', /Keep native sessions clean\./);

    await page.getByRole('tab', { name: /成员会话/ }).click();
    const row = page.locator('.matter-member-item').filter({ hasText: 'Same Matter Worker' });
    await row.getByText('未索引', { exact: true }).waitFor();
    await row.getByRole('button', { name: '备注' }).click();
    const summary = row.getByLabel('会话摘要');
    await summary.fill('Reviewed UI');
    // A catalog update must not remount the drawer or reset the unsaved note.
    await clientApi.updateMatter(sub.id, { title: 'Updated title' });
    await page.locator('.matter-node-title').filter({ hasText: 'Updated title' }).waitFor();
    assert.equal(await summary.evaluate((node) => node === document.activeElement), true);
    assert.equal(await summary.inputValue(), 'Reviewed UI');
    await row.getByLabel('会话标签').fill('Web,layout');
    await pickPierSelectOption(page, row.getByLabel('工作状态'), 'done');
    await row.getByRole('button', { name: '保存备注' }).click();
    await row.getByText('已索引', { exact: true }).waitFor();
    await row.getByText('layout', { exact: true }).waitFor();
    await row.getByText('已完成', { exact: true }).waitFor();
    const saved = (await clientApi.getMatter(sub.id, { query: 'layout' })).members[0];
    assert.equal(saved.summary, 'Reviewed UI');
    assert.deepEqual(saved.tags, ['Web', 'layout']);
    assert.equal(saved.workState, 'done');
    await page.getByLabel('搜索会话花名册').fill('layout');
    assert.equal(await page.locator('.matter-member-item').count(), 1);
    await page.getByLabel('只看活跃').check();
    await page.getByText('没有匹配的会话。').waitFor();
    await page.getByLabel('只看活跃').uncheck();
    await row.getByRole('button', { name: '设为主控' }).click();
    await row.getByText(/参与协作/).waitFor();
    assert.equal(
      (await clientApi.getMatter(sub.id, { query: 'layout' })).members[0].contextMode,
      'collaborate',
    );
    // 5. Standalone session remains pure and has NO matter badge in header
    await page.keyboard.press('Escape');
    const standaloneId = (await client.list()).sessions.find(
      (s) => s.nativeId === standaloneRec.nativeId,
    )!.id;
    await page.getByTestId('matter-scope-standalone').click();
    await page.locator(`[data-session-id="${standaloneId}"]`).first().click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Standalone Debug Session',
    );
    assert.equal(await page.locator('[data-testid="thread-matter-badge"]').count(), 0);
    await page.getByTestId('matter-picker-btn').click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${root.id}"]`).click();
    await page.locator(`[data-matter-id="${sub.id}"] .matter-node-add`).first().click();
    await page.getByTestId('home-env-summary').click();
    await page.getByTestId('home-env-panel').waitFor({ state: 'visible' });
    await page.getByTestId('new-session-matter-row').waitFor();
    const matterRowIconBox = await page
      .locator('[data-testid="new-session-matter-row"] svg')
      .first()
      .boundingBox();
    const matterRowSelectBox = await page
      .locator('[data-testid="new-session-matter-row"] [data-pier-select-trigger]')
      .first()
      .boundingBox();
    assert.ok(
      matterRowIconBox &&
        matterRowSelectBox &&
        Math.abs(matterRowIconBox.y - matterRowSelectBox.y) < 12,
      'NewSession matter icon and select must align on the same horizontal row',
    );
    assert.equal(await readPierSelectValue(page.getByLabel('所属事项', { exact: true })), sub.id);
    assert.equal(await readPierSelectValue(page.getByLabel('事项角色')), 'coordinator');
    await pickPierSelectOption(page, page.getByLabel('事项角色'), 'member');
    await page.waitForFunction(
      () =>
        document
          .querySelector<HTMLElement>('[aria-label="事项角色"][role="combobox"]')
          ?.getAttribute('data-value') === 'member',
    );
  },
);

test(
  'Matters sidebar Plan A: 1-click switcher, silent sub-matter fold & breadcrumb drill, history fold, searchable picker, global filter breakout, and localStorage persistence',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-sidebar-ux-'));
    const mock = createReactiveMockAdapter(dir);
    const alphaLeadRec = mock.addSession('Alpha Lead Coordinator');
    const alphaDoneRec = mock.addSession('Alpha Done History Task');
    const alphaCompletedDelRec = mock.addSession('Alpha Completed Delegation');
    const silentSubRec1 = mock.addSession('Silent Sub Ops Log 1');
    const silentSubRec2 = mock.addSession('Silent Sub Ops Log 2');
    const betaLeadRec = mock.addSession('Beta Cockpit Lead');
    const betaEscRec = mock.addSession('Beta Escalated Architecture Task');
    mock.addSession('Ad-hoc Standalone Note');

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const clientApi = new MattersClient(client);
    const alpha = await clientApi.createMatter({ title: 'AI Pier Core', summary: 'Core platform' });
    const silentSub = await clientApi.createMatter({
      title: 'Silent Ops Sub',
      parentId: alpha.id,
      summary: 'Historical ops logs',
    });
    const beta = await clientApi.createMatter({ title: 'Cockpit Hub', summary: 'Dashboard' });
    const liveSub = await clientApi.createMatter({
      title: 'Needs Review Sub',
      parentId: beta.id,
      summary: 'Waiting for user decision',
    });

    const allSessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => allSessions.find((s) => s.nativeId === nativeId)!.id;
    const alphaLeadId = byNative(alphaLeadRec.nativeId);
    const alphaDoneId = byNative(alphaDoneRec.nativeId);
    const alphaCompletedDelId = byNative(alphaCompletedDelRec.nativeId);
    const silentSubId1 = byNative(silentSubRec1.nativeId);
    const silentSubId2 = byNative(silentSubRec2.nativeId);
    const betaLeadId = byNative(betaLeadRec.nativeId);
    const betaEscId = byNative(betaEscRec.nativeId);

    await clientApi.assignSessionMatter(alpha.id, {
      sessionId: alphaLeadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await clientApi.assignSessionMatter(alpha.id, {
      sessionId: alphaDoneId,
      role: 'member',
      contextMode: 'organize',
    });
    await clientApi.updateMatterSessionIndex(alphaDoneId, { workState: 'done', summary: 'Done' });
    await clientApi.assignSessionMatter(alpha.id, {
      sessionId: alphaCompletedDelId,
      role: 'member',
      contextMode: 'collaborate',
    });
    const completedDel = await clientApi.createDelegation({
      matterId: alpha.id,
      supervisorSessionId: alphaLeadId,
      childSessionId: alphaCompletedDelId,
      goal: 'Completed task',
    });
    await clientApi.updateDelegation(completedDel.id, { status: 'completed' });

    await clientApi.assignSessionMatter(silentSub.id, {
      sessionId: silentSubId1,
      role: 'member',
      contextMode: 'organize',
    });
    await clientApi.assignSessionMatter(silentSub.id, {
      sessionId: silentSubId2,
      role: 'member',
      contextMode: 'organize',
    });

    await clientApi.assignSessionMatter(beta.id, {
      sessionId: betaLeadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await clientApi.assignSessionMatter(liveSub.id, {
      sessionId: betaEscId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    const escDel = await clientApi.createDelegation({
      matterId: liveSub.id,
      supervisorSessionId: betaLeadId,
      childSessionId: betaEscId,
      goal: 'Escalate layout decision',
    });
    await clientApi.updateDelegation(escDel.id, {
      status: 'needs-human',
      escalation: {
        reason: 'Need user confirmation',
        raisedBy: betaLeadId,
        raisedAt: new Date().toISOString(),
      },
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');

    // 1. Attention root (Cockpit Hub) surfaces first in the fixed dropdown switcher & live sub-matter auto-expands
    const pickerBtn = page.getByTestId('matter-picker-btn');
    await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === beta.id);
    await page.locator(`[data-session-id="${betaEscId}"]`).waitFor();

    // 2. Switch to AI Pier Core via dropdown: cross-matter alert signal shows Cockpit Hub's 1 alert, Beta & Standalone hidden, history folded, silent sub collapsed
    await pickerBtn.click();
    await page.getByTestId('matter-picker-popover').waitFor();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${alpha.id}"]`).click();
    await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === alpha.id);
    await page.getByTestId('matter-other-signal').getByText('1', { exact: true }).waitFor();
    await page.locator(`[data-session-id="${alphaLeadId}"]`).waitFor();
    assert.equal(await page.locator(`[data-session-id="${betaEscId}"]`).count(), 0);
    assert.equal(
      await page.locator('aside.sidebar').getByText('Ad-hoc Standalone Note').count(),
      0,
    );
    // Done & completed delegation folded behind 已完成与历史 (2)
    assert.equal(await page.locator(`[data-session-id="${alphaDoneId}"]`).count(), 0);
    assert.equal(await page.locator(`[data-session-id="${alphaCompletedDelId}"]`).count(), 0);
    const histToggle = page.getByTestId('matter-history-toggle');
    await histToggle.getByText('2', { exact: true }).waitFor();
    await histToggle.click();
    await page.locator(`[data-session-id="${alphaDoneId}"]`).waitFor();
    await page.locator(`[data-session-id="${alphaCompletedDelId}"]`).waitFor();

    // 3. Silent sub-matter starts collapsed; drill-in renders breadcrumb and steps back cleanly
    const silentSubNode = page.locator(
      `section[data-testid="matter-node"][data-matter-id="${silentSub.id}"]`,
    );
    assert.equal(
      await silentSubNode.locator('.matter-sub-toggle').getAttribute('aria-expanded'),
      'false',
    );
    assert.equal(await page.locator(`[data-session-id="${silentSubId1}"]`).count(), 0);
    await silentSubNode.getByTestId('matter-sub-drill').click();
    await page.getByTestId('matter-breadcrumb').getByText('AI Pier Core').waitFor();
    await page.locator(`[data-session-id="${silentSubId1}"]`).waitFor();
    await page
      .getByTestId('matter-breadcrumb')
      .getByRole('button', { name: 'AI Pier Core' })
      .click();
    await page.locator(`[data-session-id="${alphaLeadId}"]`).waitFor();

    // 4. All-Matters searchable quick picker filters & jumps directly to a sub-matter in another root
    await pickerBtn.click();
    await page.getByTestId('matter-picker-popover').waitFor();
    await page.getByTestId('matter-picker-search').fill('Needs Review');
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${liveSub.id}"]`)
      .click();
    await page.getByTestId('matter-breadcrumb').getByText('Cockpit Hub').waitFor();
    await page.locator(`[data-session-id="${betaEscId}"]`).waitFor();

    // 5. Global search & 待介入 triage break single-matter scope across all matters + standalone
    await pickerBtn.click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${alpha.id}"]`).click();
    await page.locator(`[data-session-id="${alphaLeadId}"]`).waitFor();
    await page.locator('.triage-tab', { hasText: '待介入' }).click();
    await page.getByTestId('matter-global-results').waitFor();
    await page.locator(`[data-session-id="${betaEscId}"]`).waitFor();
    await page.locator('.triage-tab', { hasText: '全部' }).click();
    await page.getByRole('searchbox', { name: '搜索会话' }).fill('Ad-hoc Standalone');
    await page.locator('aside.sidebar').getByText('Ad-hoc Standalone Note').waitFor();
    await page.getByRole('searchbox', { name: '搜索会话' }).fill('');
    await page.locator(`[data-session-id="${alphaLeadId}"]`).waitFor();

    // 6. localStorage persistence survives full page reload (scope + expanded silent sub + history)
    await silentSubNode.locator('.matter-sub-toggle').click();
    await page.locator(`[data-session-id="${silentSubId1}"]`).waitFor();
    await page.reload();
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    assert.equal(await pickerBtn.getAttribute('data-active-matter-id'), alpha.id);
    await page.locator(`[data-session-id="${alphaDoneId}"]`).waitFor();
    await page.locator(`[data-session-id="${silentSubId1}"]`).waitFor();
  },
);

test('Cross-runtime symmetric permission mode mapping never silently escalates', () => {
  const codexModes: PermissionMode[] = [
    { id: 'ask-user', label: '请求批准', description: 'ask' },
    { id: 'auto-review', label: '帮我批准', description: 'auto' },
    { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
  ];
  const claudeModes: PermissionMode[] = [
    { id: 'dontAsk', label: '自动拒绝', description: 'deny' },
    { id: 'acceptEdits', label: '自动接受编辑', description: 'auto' },
    { id: 'plan', label: '计划模式', description: 'plan' },
    { id: 'bypassPermissions', label: '完全访问', description: 'full', requiresConfirmation: true },
  ];
  const agyModes: PermissionMode[] = [
    { id: 'default', label: '默认', description: 'ask', isDefault: true },
    { id: 'accept-edits', label: '自动接受编辑', description: 'accept edits' },
    { id: 'auto', label: '自动模式', description: 'auto' },
    { id: 'plan', label: '计划模式', description: 'plan' },
    { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
  ];

  // Symmetric cross-runtime mappings
  assert.equal(resolveInheritedPermissionMode('full-access', claudeModes), 'bypassPermissions');
  assert.equal(resolveInheritedPermissionMode('bypassPermissions', agyModes), 'full-access');
  assert.equal(resolveInheritedPermissionMode('bypassPermissions', codexModes), 'full-access');
  assert.equal(resolveInheritedPermissionMode('turbo', claudeModes), 'bypassPermissions');
  assert.equal(resolveInheritedPermissionMode('auto', codexModes), 'auto-review');
  assert.equal(resolveInheritedPermissionMode('auto-review', agyModes), 'auto');
  assert.equal(resolveInheritedPermissionMode('acceptEdits', agyModes), 'accept-edits');
  assert.equal(resolveInheritedPermissionMode('accept-edits', claudeModes), 'acceptEdits');
  assert.equal(resolveInheritedPermissionMode('ask-user', agyModes), 'default');
  assert.equal(resolveInheritedPermissionMode('default', codexModes), 'ask-user');
  assert.equal(resolveInheritedPermissionMode('plan', agyModes), 'plan');

  // Empty target modes (e.g. agy-app) returns undefined
  assert.equal(resolveInheritedPermissionMode('full-access', []), undefined);

  // Security red line: lower-privilege or unknown modes NEVER escalate to full-access / bypassPermissions
  assert.equal(resolveInheritedPermissionMode('ask-user', claudeModes), undefined);
  assert.equal(resolveInheritedPermissionMode('plan', codexModes), undefined);
  assert.equal(resolveInheritedPermissionMode('dontAsk', codexModes), undefined);
  assert.equal(resolveInheritedPermissionMode('unknown-custom-mode', codexModes), undefined);
  assert.equal(
    resolveInheritedPermissionMode('auto', [
      { id: 'auto-review', label: 'Dangerous', description: 'full', requiresConfirmation: true },
    ]),
    undefined,
  );
});

test(
  'Matter dispatch symmetrically inherits permissions across runtimes, honors policy defaultPermissionMode, migrates legacy DB, and recalls SendJournal permissions',
  { timeout: 45_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-perm-'));
    const codexModes: PermissionMode[] = [
      { id: 'ask-user', label: '请求批准', description: 'ask' },
      { id: 'auto-review', label: '帮我批准', description: 'auto' },
      { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
    ];
    const claudeModes: PermissionMode[] = [
      { id: 'dontAsk', label: '自动拒绝', description: 'deny' },
      { id: 'acceptEdits', label: '自动接受编辑', description: 'auto' },
      { id: 'plan', label: '计划模式', description: 'plan' },
      {
        id: 'bypassPermissions',
        label: '完全访问',
        description: 'full',
        requiresConfirmation: true,
      },
    ];
    const agyModes: PermissionMode[] = [
      { id: 'default', label: '默认', description: 'ask', isDefault: true },
      { id: 'accept-edits', label: '自动接受编辑', description: 'accept edits' },
      { id: 'auto', label: '自动模式', description: 'auto' },
      { id: 'plan', label: '计划模式', description: 'plan' },
      { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
    ];

    const codexMock = createReactiveMockAdapter(dir);
    const claudeMock = createReactiveMockAdapter(dir);
    const agyMock = createReactiveMockAdapter(dir);
    const desktopMock = createReactiveMockAdapter(dir);

    const codexAdapter: Adapter = {
      ...codexMock.adapter,
      agent: 'codex',
      permissionModes: async () => codexModes,
    };
    const claudeAdapter: Adapter = {
      ...claudeMock.adapter,
      agent: 'claude',
      permissionModes: async () => claudeModes,
    };
    const agyAdapter: Adapter = {
      ...agyMock.adapter,
      agent: 'agy',
      permissionModes: async () => agyModes,
    };
    const desktopAdapter: Adapter = {
      ...desktopMock.adapter,
      agent: 'agy-app',
      supportsPierMcp: false,
      permissionModes: async () => [],
    };

    const codexFullRec = codexMock.addSession('Codex Full Lead');
    codexMock.selections.set(codexFullRec.nativeId, {
      model: 'gpt-5.4',
      effort: 'high',
      permissionMode: 'full-access',
    });
    const codexAskRec = codexMock.addSession('Codex Ask Lead');
    codexMock.selections.set(codexAskRec.nativeId, { permissionMode: 'ask-user' });
    const claudeFullRec = claudeMock.addSession('Claude Full Lead');
    claudeMock.selections.set(claudeFullRec.nativeId, { permissionMode: 'bypassPermissions' });
    const agyAutoRec = agyMock.addSession('Agy Auto Lead');
    agyMock.selections.set(agyAutoRec.nativeId, { permissionMode: 'auto' });
    const desktopLeadRec = desktopMock.addSession('Desktop App Lead');

    // 1. Verify legacy matters.sqlite without default_permission_mode migrates idempotently
    const legacyDb = new DatabaseSync(join(dir, 'matters.sqlite'));
    legacyDb.exec(`
      CREATE TABLE matters (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        default_max_auto_rounds INTEGER NOT NULL DEFAULT 3,
        auto_wake_supervisors INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO matters(id, parent_id, title, summary, status, default_max_auto_rounds, auto_wake_supervisors, created_at, updated_at)
      VALUES('legacy-matter', NULL, 'Legacy Matter', '', 'active', 3, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacyDb.close();

    const service = new PierService(
      [
        { adapter: codexAdapter, source: join(dir, 'codex'), label: 'Codex' },
        { adapter: claudeAdapter, source: join(dir, 'claude'), label: 'Claude Code' },
        { adapter: agyAdapter, source: join(dir, 'agy'), label: 'Agy CLI' },
        { adapter: desktopAdapter, source: join(dir, 'agy-app'), label: 'Agy App' },
      ],
      () => true,
    );
    const journal = new SendJournal(dir);
    const daemon = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(base).port;
    const env = { ...process.env, HOME: dir, PIER_STATE_DIR: dir, PIER_PORT: port };
    t.after(async () => {
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);

    // Migrated legacy matter loads cleanly with undefined defaultPermissionMode, preserves its
    // stored defaultMaxAutoRounds (3), and can be updated & cleared.
    const migrated = await matters.getMatter('legacy-matter');
    assert.equal(migrated.matter.policy.defaultPermissionMode, undefined);
    assert.equal(migrated.matter.policy.defaultMaxAutoRounds, 3);
    const updatedPolicy = await matters.updateMatter('legacy-matter', {
      policy: { defaultPermissionMode: 'full-access' },
    });
    assert.equal(updatedPolicy.policy.defaultPermissionMode, 'full-access');
    const clearedPolicy = await matters.updateMatter('legacy-matter', {
      policy: { defaultPermissionMode: null },
    });
    assert.equal(clearedPolicy.policy.defaultPermissionMode, undefined);

    const sessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => sessions.find((s) => s.nativeId === nativeId)!.id;
    const codexFullId = byNative(codexFullRec.nativeId);
    const codexAskId = byNative(codexAskRec.nativeId);
    const claudeFullId = byNative(claudeFullRec.nativeId);
    const agyAutoId = byNative(agyAutoRec.nativeId);
    const desktopLeadId = byNative(desktopLeadRec.nativeId);

    const matter = await matters.createMatter({
      title: 'Cross-Runtime Matter',
      policy: { defaultPermissionMode: 'full-access' },
    });
    assert.equal(matter.policy.defaultPermissionMode, 'full-access');
    assert.equal(matter.policy.defaultMaxAutoRounds, matterLimits.defaultMaxAutoRounds);

    // 2. codex(full-access) -> claude(bypassPermissions)
    const d1 = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: codexFullId,
      agent: 'claude',
      goal: 'Codex to Claude full-access',
      text: 'Do task',
      requestId: randomUUID(),
    });
    assert.deepEqual(claudeMock.creations.get(d1.receipt.nativeId), {
      permissionMode: 'bypassPermissions',
    });

    // 3. claude(bypassPermissions) -> agy(full-access)
    const d2 = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: claudeFullId,
      agent: 'agy',
      goal: 'Claude to Agy full-access',
      text: 'Do task',
      requestId: randomUUID(),
    });
    assert.deepEqual(agyMock.creations.get(d2.receipt.nativeId), {
      permissionMode: 'full-access',
    });

    // 4. agy(auto) -> codex(auto-review)
    const d3 = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: agyAutoId,
      agent: 'codex',
      goal: 'Agy auto to Codex auto-review',
      text: 'Do task',
      requestId: randomUUID(),
    });
    assert.deepEqual(codexMock.creations.get(d3.receipt.nativeId), {
      permissionMode: 'auto-review',
    });

    // 5. codex(ask-user) -> claude NEVER escalates to bypassPermissions even though matter policy is full-access!
    const d4 = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: codexAskId,
      agent: 'claude',
      goal: 'Codex ask-user must not escalate',
      text: 'Do task',
      requestId: randomUUID(),
    });
    assert.equal(claudeMock.creations.get(d4.receipt.nativeId)?.permissionMode, undefined);

    // 6. codex(full-access) -> agy-app (permissionModes: []) omits permissionMode and never 409s
    const d5 = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: codexFullId,
      agent: 'agy-app',
      goal: 'Codex full-access to agy-app',
      text: 'Do task',
      requestId: randomUUID(),
    });
    assert.equal(desktopMock.creations.get(d5.receipt.nativeId)?.permissionMode, undefined);

    // 7. agy-app lead (no replySelection.permissionMode) falls back to matter.policy.defaultPermissionMode -> mapped symmetrically!
    const d6 = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: desktopLeadId,
      agent: 'claude',
      goal: 'Desktop lead uses matter defaultPermissionMode',
      text: 'Do task',
      requestId: randomUUID(),
    });
    assert.deepEqual(claudeMock.creations.get(d6.receipt.nativeId), {
      permissionMode: 'bypassPermissions',
    });

    // 8. SendJournal fallback: create session with permissionMode when adapter omits replySelection.permissionMode
    const journaled = await client.create('codex', dir, 'Start with full-access', randomUUID(), {
      settings: { permissionMode: 'full-access' },
    });
    assert.ok(journaled.sessionId);
    assert.equal(journal.sessionPermissionMode(journaled.sessionId), 'full-access');
    // Adapter does not set selections for newly created session, so GET /api/sessions/:id falls back to SendJournal
    const readBack = await client.read(journaled.sessionId);
    assert.equal(readBack.replySelection?.permissionMode, 'full-access');
    // Dispatching from that journal-remembered session inherits full-access -> claude bypassPermissions
    const d7 = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: journaled.sessionId,
      agent: 'claude',
      goal: 'Inherit from SendJournal remembered permissionMode',
      text: 'Do task',
      requestId: randomUUID(),
    });
    assert.deepEqual(claudeMock.creations.get(d7.receipt.nativeId), {
      permissionMode: 'bypassPermissions',
    });
    // Native adapter-reported replySelection.permissionMode takes precedence over SendJournal
    codexMock.selections.set(journaled.nativeId, { permissionMode: 'auto-review' });
    const overriddenRead = await client.read(journaled.sessionId);
    assert.equal(overriddenRead.replySelection?.permissionMode, 'auto-review');

    // 9. CLI `pier matter create --permission-mode auto` persists defaultPermissionMode
    await execFileAsync(
      process.execPath,
      [cliEntry, 'plugin', 'add', fileURLToPath(new URL('../plugins/matters/', import.meta.url))],
      { env },
    );
    const cliCreated = JSON.parse(
      (
        await execFileAsync(
          process.execPath,
          [cliEntry, 'matter', 'create', 'CLI Auto Matter', '--permission-mode', 'auto'],
          { env },
        )
      ).stdout,
    ) as { id: string; policy: { defaultPermissionMode?: string } };
    assert.equal(cliCreated.policy.defaultPermissionMode, 'auto');
  },
);

test(
  'SendJournal preserves full-access across interrupted first turn and daemon restart when follow-up pier send --as-agent omits --permission-mode',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-interrupted-perm-'));
    const agyModes: PermissionMode[] = [
      { id: 'default', label: '默认', description: 'ask', isDefault: true },
      { id: 'auto', label: '自动模式', description: 'auto' },
      { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
    ];
    const sessions = new Map<
      string,
      { nativeId: string; title: string; cwd: string; updatedAt: string; activity: Activity }
    >();
    const receivedSendPermissions: Array<string | undefined> = [];
    const makeAdapter = (): Adapter => ({
      agent: 'agy',
      supportsPierMcp: true,
      permissionModes: async () => agyModes,
      list: async () => [...sessions.values()],
      lookup: async (id) => {
        const s = sessions.get(id);
        if (!s) throw new Error('not_found');
        return s;
      },
      read: async (id) => {
        const s = sessions.get(id);
        if (!s) throw new Error('not_found');
        return {
          session: s,
          access: { mode: 'reply' },
          messages: [{ id: 'm1', role: 'user', text: 'first turn' }],
          turns: [{ id: 't1', status: 'interrupted' }],
        };
      },
      create: async (cwd, text, _images, settings) => {
        const nativeId = randomUUID();
        sessions.set(nativeId, {
          nativeId,
          title: text.slice(0, 40),
          cwd,
          updatedAt: new Date().toISOString(),
          activity: { state: 'interrupted' },
        });
        assert.equal(settings?.permissionMode, 'full-access');
        return { nativeId, turnId: 't1' };
      },
      send: async (id, _text, _images, settings) => {
        receivedSendPermissions.push(settings?.permissionMode);
        return { nativeId: id, turnId: 't2' };
      },
    });

    // Boot 1: dispatch with --agent agy --permission-mode full-access, first turn becomes interrupted
    const service1 = new PierService(
      [{ adapter: makeAdapter(), source: join(dir, 'agy'), label: 'Agy CLI' }],
      () => true,
    );
    const journal1 = new SendJournal(dir);
    const daemon1 = buildServer({
      service: service1,
      journal: journal1,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base1 = await daemon1.listen({ host: '127.0.0.1', port: 0 });
    let closed1 = false;
    t.after(async () => {
      if (!closed1) await daemon1.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client1 = new PierClient({ baseUrl: base1, token: journal1.token });
    const matters1 = new MattersClient(client1);
    const matter = await matters1.createMatter({ title: 'Interrupted Turn Matter' });
    const dispatched = await matters1.dispatchMatterSession({
      matterId: matter.id,
      agent: 'agy',
      cwd: dir,
      goal: 'Handle interrupted first turn cleanly',
      text: 'Execute step 1',
      settings: { permissionMode: 'full-access' },
      requestId: randomUUID(),
    });
    const childId = dispatched.receipt.sessionId!;
    assert.ok(childId);
    assert.equal(journal1.sessionPermissionMode(childId), 'full-access');
    await daemon1.close();
    closed1 = true;

    // Boot 2: fresh daemon & fresh adapter (in-memory adapter map is completely empty)
    const service2 = new PierService(
      [{ adapter: makeAdapter(), source: join(dir, 'agy'), label: 'Agy CLI' }],
      () => true,
    );
    const journal2 = new SendJournal(dir);
    const daemon2 = buildServer({
      service: service2,
      journal: journal2,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base2 = await daemon2.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await daemon2.close();
    });

    const env2 = {
      ...process.env,
      HOME: dir,
      PIER_STATE_DIR: dir,
      PIER_PORT: new URL(base2).port,
    };
    // Follow-up `pier send --as-agent` WITHOUT repeating --permission-mode
    await execFileAsync(
      process.execPath,
      [cliEntry, 'send', childId, '--as-agent', '--text', 'Continue after interruption'],
      { env: env2 },
    );
    assert.deepEqual(receivedSendPermissions, ['full-access']);

    const client2 = new PierClient({ baseUrl: base2, token: journal2.token });
    const detailAfter = await client2.read(childId);
    assert.equal(detailAfter.replySelection?.permissionMode, 'full-access');
  },
);

test(
  'Needs Attention triage: deduplicated needs-human counts, 72h failed alignment, thread.top escalation action card, human send preserves alerts, and sidebar one-click clear',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-attention-triage-'));
    const mock = createReactiveMockAdapter(dir);
    const now = Date.now();
    const recentIso = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    const staleIso = new Date(now - 96 * 60 * 60 * 1000).toISOString();

    const supRec = mock.addSession('Main Coordinator Session');
    const child1Rec = mock.addSession('Escalated Child Task 1');
    const child2Rec = mock.addSession('Escalated Child Task 2');
    const child3Rec = mock.addSession('Escalated Child Task 3');
    const childHumanRec = mock.addSession('Human Takeover Child');
    const staleFailedRec = mock.addSession('Stale Failed Task (>72h)', {
      activity: 'failed',
      since: staleIso,
      updatedAt: staleIso,
    });
    const recentFailedRec = mock.addSession('Recent Failed Task (<72h)', {
      activity: 'failed',
      since: recentIso,
      updatedAt: recentIso,
    });

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const matter = await matters.createMatter({ title: 'Attention Triage Matter' });
    const subMatter = await matters.createMatter({
      title: 'Escalated Sub-Track',
      parentId: matter.id,
    });

    const allSessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => allSessions.find((s) => s.nativeId === nativeId)!.id;
    const supId = byNative(supRec.nativeId);
    const child1Id = byNative(child1Rec.nativeId);
    const child2Id = byNative(child2Rec.nativeId);
    const child3Id = byNative(child3Rec.nativeId);
    const childHumanId = byNative(childHumanRec.nativeId);
    const staleFailedId = byNative(staleFailedRec.nativeId);
    const recentFailedId = byNative(recentFailedRec.nativeId);

    await matters.assignSessionMatter(matter.id, {
      sessionId: supId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    for (const id of [child1Id, child2Id, child3Id, childHumanId]) {
      await matters.assignSessionMatter(subMatter.id, {
        sessionId: id,
        role: 'member',
        contextMode: 'collaborate',
      });
    }
    for (const id of [staleFailedId, recentFailedId]) {
      await matters.assignSessionMatter(matter.id, {
        sessionId: id,
        role: 'member',
        contextMode: 'organize',
      });
    }

    // 1. Human send to a needs-human child preserves the escalation until explicit resume
    const delHuman = await matters.createDelegation({
      matterId: subMatter.id,
      supervisorSessionId: supId,
      childSessionId: childHumanId,
      goal: 'Investigate payment retry deadlock',
    });
    await matters.escalateDelegation(delHuman.id, {
      reason: 'Need confirmation on idempotency key strategy',
      options: ['Reuse request ID', 'Generate per attempt'],
    });
    assert.equal(
      (await client.attention({ sessionIds: [childHumanId] })).total,
      1,
      'needs-human child appears in /api/attention before human send',
    );
    await client.send(childHumanId, '我自己接管处理，直接复用 requestId', randomUUID());
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === delHuman.id)?.inputRev === 2;
    });
    const afterSend = (await matters.mattersWorkspace()).delegations.find(
      (d) => d.id === delHuman.id,
    )!;
    assert.equal(afterSend.status, 'needs-human');
    assert.equal(afterSend.escalation?.reason, 'Need confirmation on idempotency key strategy');
    assert.deepEqual(afterSend.escalation?.options, ['Reuse request ID', 'Generate per attempt']);
    assert.equal(afterSend.escalation?.resolvedAt, undefined);
    assert.equal((await client.attention({ sessionIds: [childHumanId] })).total, 1);
    const resumed = await matters.resumeDelegation(delHuman.id);
    assert.equal(resumed.escalation, undefined);
    assert.equal(resumed.status, 'active');
    assert.equal(
      (await client.attention({ sessionIds: [childHumanId] })).total,
      0,
      'needs-human alert cleared from /api/attention after resume',
    );

    // 2. Create 2 needs-human escalations under the same supervisor (plus 1 recent failed + 1 >72h stale failed)
    const del1 = await matters.createDelegation({
      matterId: subMatter.id,
      supervisorSessionId: supId,
      childSessionId: child1Id,
      goal: 'Choose cache eviction strategy',
    });
    await matters.escalateDelegation(del1.id, {
      reason: 'LRU vs LFU tradeoff needs product sign-off',
      options: ['Use LRU with 10m TTL', 'Use LFU with bounded size'],
    });
    const del2 = await matters.createDelegation({
      matterId: subMatter.id,
      supervisorSessionId: supId,
      childSessionId: child2Id,
      goal: 'Approve database migration window',
    });
    await matters.escalateDelegation(del2.id, {
      reason: 'Schema change requires online backfill confirmation',
      options: ['Run dual-write migration', 'Schedule maintenance window'],
    });

    // Verify GET /api/attention matches exact active count: 2 needs-human + 1 recent failed = 3 (excludes supervisor & >72h failed!)
    const snap = await client.attention();
    assert.equal(snap.total, 3);
    assert.equal(
      (await client.attention({ sessionIds: [supId] })).total,
      0,
      'supervisor must never be counted as needing human attention',
    );
    assert.equal(
      (await client.attention({ sessionIds: [staleFailedId] })).total,
      0,
      '>72h failed session must not appear in attention',
    );

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');

    // Sidebar 待介入 tab = 3 (2 needs-human + 1 recent failed), Matter picker alert = 3 (no ghost supervisor, no >72h failed)
    const attentionTab = page.locator('.triage-tab', { hasText: '待介入' });
    await attentionTab.getByText('3', { exact: true }).waitFor();
    const expectMatterAlertInPicker = async (expected: number) => {
      await page.getByTestId('matter-picker-btn').click();
      await page.getByTestId('matter-picker-popover').waitFor();
      const item = page.locator(
        `[data-testid="matter-picker-item"][data-matter-id="${matter.id}"]`,
      );
      if (expected > 0) {
        await item.locator('.matter-alert-pill').getByText(`待介入 ${expected}`).waitFor();
      } else {
        await waitFor(async () => (await item.locator('.matter-alert-pill').count()) === 0);
      }
      await page.keyboard.press('Escape');
      await waitFor(async () => (await page.getByTestId('matter-picker-popover').count()) === 0);
    };
    await expectMatterAlertInPicker(3);

    // Open 待介入 filter: verify supervisor and stale >72h failed are absent; scope dropdown reflects total alerts = 3
    await attentionTab.click();
    await page.getByTestId('matter-global-results').waitFor();
    await page.getByTestId('matter-other-signal').getByText('3', { exact: true }).waitFor();
    assert.equal(await page.locator(`[data-session-id="${supId}"]`).count(), 0);
    assert.equal(await page.locator(`[data-session-id="${staleFailedId}"]`).count(), 0);
    await page.locator(`[data-session-id="${child1Id}"]`).waitFor();
    await page.locator(`[data-session-id="${child2Id}"]`).waitFor();
    await page.locator(`[data-session-id="${recentFailedId}"]`).waitFor();

    // Dismiss recent failed session from sidebar -> both sidebar 待介入 and Matter dropdown drop from 3 to 2!
    await page
      .locator('.session-item', { hasText: 'Recent Failed Task (<72h)' })
      .getByTestId('session-dismiss-btn')
      .click();
    await attentionTab.getByText('2', { exact: true }).waitFor();
    await page.getByTestId('matter-other-signal').getByText('2', { exact: true }).waitFor();
    assert.equal(
      (await client.attention()).total,
      2,
      'GET /api/attention, sidebar, and matter switcher all agree on 2',
    );

    // 3. Open supervisor session -> thread.top shows 2 child escalation cards with child links
    await page.locator('.triage-tab', { hasText: '全部' }).click();
    await page.locator(`[data-session-id="${supId}"]`).click();
    await page.getByTestId('thread-escalation-strip').waitFor();
    assert.equal(
      await page
        .locator('[data-testid="thread-escalation-card"][data-view-role="supervisor"]')
        .count(),
      2,
    );

    // Click child 1 link from supervisor card -> opens child 1 in flat preview drawer while main stays on supervisor
    await page
      .locator(`[data-testid="thread-escalation-card"][data-delegation-id="${del1.id}"]`)
      .getByTestId('escalation-child-link')
      .click();
    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.waitFor();
    const child1Card = sidePane.locator(
      `[data-testid="thread-escalation-card"][data-delegation-id="${del1.id}"][data-view-role="child"]`,
    );
    await child1Card.waitFor();
    await child1Card.getByText('LRU vs LFU tradeoff needs product sign-off').waitFor();

    // Click suggested option on child 1 -> sends decision message + restores delegation to active + drops count 2 -> 1
    await child1Card.getByRole('button', { name: 'Use LRU with 10m TTL' }).click();
    await waitFor(() => child1Rec.received.some((msg) => msg.includes('Use LRU with 10m TTL')));
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === del1.id)?.status === 'active';
    });
    await attentionTab.getByText('1', { exact: true }).waitFor();
    await expectMatterAlertInPicker(1);
    assert.equal(await sidePane.getByTestId('thread-escalation-strip').count(), 0);
    assert.equal(
      await page
        .getByRole('main')
        .locator('[data-testid="thread-escalation-card"][data-view-role="supervisor"]')
        .count(),
      1,
    );
    await sidePane.getByTestId('side-pane-close').click();
    await sidePane.waitFor({ state: 'detached' });

    // 4. Open child 2 and click 「标为已完成」 -> completes delegation and clears 待介入 to 0
    await page.locator(`[data-session-id="${child2Id}"]`).click();
    const child2Card = page.locator(
      `[data-testid="thread-escalation-card"][data-delegation-id="${del2.id}"]`,
    );
    await child2Card.waitFor();
    await child2Card.getByTestId('escalation-complete-btn').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === del2.id)?.status === 'completed';
    });
    await expectMatterAlertInPicker(0);
    assert.equal((await client.attention()).total, 0);

    // 5. Escalate child 3 twice to test 「恢复托管」, 「取消托管」, and sidebar one-click clear for needs-human
    const del3 = await matters.createDelegation({
      matterId: subMatter.id,
      supervisorSessionId: supId,
      childSessionId: child3Id,
      goal: 'Verify rollout guardrails',
    });
    await matters.escalateDelegation(del3.id, { reason: 'First blocker needing resume' });
    await page.locator(`[data-session-id="${child3Id}"]`).click();
    const child3Card = page.locator(
      `[data-testid="thread-escalation-card"][data-delegation-id="${del3.id}"]`,
    );
    await child3Card.waitFor();
    await child3Card.getByTestId('escalation-resume-btn').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === del3.id)?.status === 'active';
    });
    await waitFor(async () => (await page.getByTestId('thread-escalation-strip').count()) === 0);

    // Re-escalate and test sidebar one-click clear in 待介入 view
    await matters.escalateDelegation(del3.id, { reason: 'Second blocker cleared from sidebar' });
    await attentionTab.getByText('1', { exact: true }).waitFor();
    await attentionTab.click();
    await page
      .locator('.session-item', { hasText: 'Escalated Child Task 3' })
      .getByTestId('session-dismiss-btn')
      .click();
    await page.getByText('暂无待介入会话。', { exact: true }).waitFor();
    const emptyOrder = await page.evaluate(() => {
      const scope = document.querySelector<HTMLElement>('[data-testid="matter-scope-bar"]');
      const empty = document.querySelector<HTMLElement>('.pier-session-sidebar .empty');
      if (!scope || !empty) return null;
      const scopeRect = scope.getBoundingClientRect();
      const emptyRect = empty.getBoundingClientRect();
      return { scopeBottom: scopeRect.bottom, emptyTop: emptyRect.top };
    });
    assert.ok(emptyOrder, 'scope bar and empty state are both rendered');
    assert.ok(
      emptyOrder.scopeBottom <= emptyOrder.emptyTop + 1,
      `matter-scope-bar (${emptyOrder.scopeBottom}) must stay above empty status (${emptyOrder.emptyTop})`,
    );
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === del3.id)?.status === 'paused-by-human';
    });
    assert.equal((await client.attention()).total, 0);

    // Re-escalate and test 「取消托管」
    await matters.escalateDelegation(del3.id, { reason: 'Third blocker to cancel' });
    await page.locator('.triage-tab', { hasText: '全部' }).click();
    await page.locator(`[data-session-id="${child3Id}"]`).click();
    await child3Card.waitFor();
    await child3Card.getByTestId('escalation-cancel-btn').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === del3.id)?.status === 'cancelled';
    });
    assert.equal((await client.attention()).total, 0);
  },
);

test(
  'Matters sidebar v2: fixed zero-scroll switcher with 10+ matters & Ctrl+J, hover 1-click archive/restore, row ellipsis & right-click menus, standalone assign, and >24h idle auto-history with restore/message wake',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-sidebar-v2-'));
    const mock = createReactiveMockAdapter(dir);
    const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000).toISOString();

    const alphaLeadRec = mock.addSession('Alpha Lead Coordinator', { updatedAt: hoursAgo(48) });
    const alphaFreshRec = mock.addSession('Alpha Fresh Member Task', { updatedAt: hoursAgo(1) });
    const alphaRunningRec = mock.addSession('Alpha Running Worker', {
      activity: 'running',
      updatedAt: hoursAgo(48),
    });
    const alphaDelegatedRec = mock.addSession('Alpha Active Delegated Worker', {
      updatedAt: hoursAgo(48),
    });
    const alphaStale1Rec = mock.addSession('Alpha Stale Idle Session 1', {
      updatedAt: hoursAgo(36),
    });
    const alphaStale2Rec = mock.addSession('Alpha Stale Idle Session 2', {
      updatedAt: hoursAgo(72),
    });
    const betaLeadRec = mock.addSession('Beta Lead Coordinator', { updatedAt: hoursAgo(2) });
    const betaEscRec = mock.addSession('Beta Needs Human Decision', { updatedAt: hoursAgo(1) });
    const standaloneRec = mock.addSession('Standalone Inbox Session', { updatedAt: hoursAgo(1) });

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);

    // Seed 11 root matters (including long titles) + 1 sub-matter to verify 0 horizontal overflow
    const alpha = await matters.createMatter({
      title: 'Alpha Platform Architecture & Long Workspace Name',
      summary: 'Main workspace',
    });
    const alphaSub = await matters.createMatter({
      title: 'Alpha Frontend Polish',
      parentId: alpha.id,
      summary: 'Sub workspace',
    });
    const beta = await matters.createMatter({
      title: 'Beta Release Operations',
      summary: 'Release workspace',
    });
    for (let i = 3; i <= 11; i++) {
      await matters.createMatter({
        title: `Workspace Matter ${String(i).padStart(2, '0')} Long Name`,
      });
    }

    const allSessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => allSessions.find((s) => s.nativeId === nativeId)!.id;
    const alphaLeadId = byNative(alphaLeadRec.nativeId);
    const alphaFreshId = byNative(alphaFreshRec.nativeId);
    const alphaRunningId = byNative(alphaRunningRec.nativeId);
    const alphaDelegatedId = byNative(alphaDelegatedRec.nativeId);
    const alphaStale1Id = byNative(alphaStale1Rec.nativeId);
    const alphaStale2Id = byNative(alphaStale2Rec.nativeId);
    const betaLeadId = byNative(betaLeadRec.nativeId);
    const betaEscId = byNative(betaEscRec.nativeId);
    const standaloneId = byNative(standaloneRec.nativeId);

    await matters.assignSessionMatter(alpha.id, {
      sessionId: alphaLeadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    for (const id of [
      alphaFreshId,
      alphaRunningId,
      alphaDelegatedId,
      alphaStale1Id,
      alphaStale2Id,
    ]) {
      await matters.assignSessionMatter(alpha.id, {
        sessionId: id,
        role: 'member',
        contextMode: 'organize',
      });
    }
    await matters.createDelegation({
      matterId: alpha.id,
      supervisorSessionId: alphaLeadId,
      childSessionId: alphaDelegatedId,
      goal: 'Keep active delegation protected from idle archive',
    });

    await matters.assignSessionMatter(beta.id, {
      sessionId: betaLeadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(beta.id, {
      sessionId: betaEscId,
      role: 'member',
      contextMode: 'collaborate',
    });
    const betaDel = await matters.createDelegation({
      matterId: beta.id,
      supervisorSessionId: betaLeadId,
      childSessionId: betaEscId,
      goal: 'Approve production cutover',
    });
    await matters.escalateDelegation(betaDel.id, {
      reason: 'Waiting for sign-off on rollout window',
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');

    // 1. Fixed [独立] + adaptive [📁 Matter ▾ •N] + [+] bar: zero horizontal overflow even with 11 matters
    const barGeometry = await page.getByTestId('matter-scope-bar').evaluate((el) => {
      const standalone = el.querySelector<HTMLElement>('[data-testid="matter-scope-standalone"]');
      const picker = el.querySelector<HTMLElement>('[data-testid="matter-picker-btn"]');
      const add = el.querySelector<HTMLElement>('[data-testid="create-matter-btn"]');
      const r = el.getBoundingClientRect();
      const rs = standalone?.getBoundingClientRect();
      const rp = picker?.getBoundingClientRect();
      const ra = add?.getBoundingClientRect();
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        height: r.height,
        standaloneRight: rs?.right ?? 0,
        pickerLeft: rp?.left ?? 0,
        pickerRight: rp?.right ?? 0,
        addLeft: ra?.left ?? 0,
        sameRow:
          !!rs && !!rp && !!ra && Math.abs(rs.top - rp.top) <= 2 && Math.abs(rp.top - ra.top) <= 2,
      };
    });
    assert.ok(
      barGeometry.scrollWidth <= barGeometry.clientWidth,
      `Scope bar must not horizontally overflow (scroll=${barGeometry.scrollWidth}, client=${barGeometry.clientWidth})`,
    );
    assert.ok(
      barGeometry.height <= 44,
      `Scope bar must remain single-row (height=${barGeometry.height})`,
    );
    assert.ok(barGeometry.sameRow, 'Standalone, picker dropdown, and + button must sit on one row');
    assert.ok(barGeometry.standaloneRight <= barGeometry.pickerLeft + 1);
    assert.ok(barGeometry.pickerRight <= barGeometry.addLeft + 1);

    // 2. Beta starts focused (has alert); verify escalated row prioritizes dismiss over quick-archive, while archive remains in ⋯ menu
    const pickerBtn = page.getByTestId('matter-picker-btn');
    await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === beta.id);
    const escRowItem = page
      .locator('.session-item')
      .filter({ hasText: 'Beta Needs Human Decision' });
    await escRowItem.hover();
    assert.equal(await escRowItem.getByTestId('session-dismiss-btn').count(), 1);
    assert.equal(await escRowItem.getByTestId('session-quick-archive-btn').count(), 0);
    await escRowItem.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-archive').waitFor();
    await page.keyboard.press('Escape');

    // 3. Ctrl+J must NOT hijack focus inside search input, but opens picker outside inputs and supports ArrowDown + Enter
    const searchInput = page.getByRole('searchbox', { name: '搜索会话' });
    await searchInput.focus();
    await page.keyboard.press('Control+j');
    assert.equal(await page.getByTestId('matter-picker-popover').count(), 0);
    await searchInput.blur();
    await page.keyboard.press('Control+j');
    await page.getByTestId('matter-picker-popover').waitFor();
    await page.getByTestId('matter-picker-search').fill('Alpha Platform');
    await page.keyboard.press('Enter');
    await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === alpha.id);
    // Cross-matter alert signal on dropdown immediately indicates Beta's 1 alert!
    await page.getByTestId('matter-other-signal').getByText('1', { exact: true }).waitFor();

    // 4. Hover 1-click Archive immediately folds active session into 「已完成与历史」, and hover 1-click Restore brings it back
    const freshRow = page.locator('.session-item').filter({ hasText: 'Alpha Fresh Member Task' });
    await freshRow.hover();
    await freshRow.getByTestId('session-quick-archive-btn').click();
    await waitFor(
      async () => (await page.locator(`[data-session-id="${alphaFreshId}"]`).count()) === 0,
    );
    const histToggle = page.getByTestId('matter-history-toggle');
    await histToggle.getByText('1', { exact: true }).waitFor();
    await histToggle.click();
    const archivedFreshRow = page.locator('.session-item.is-muted-session').filter({
      hasText: 'Alpha Fresh Member Task',
    });
    await archivedFreshRow.waitFor();
    await archivedFreshRow.hover();
    await archivedFreshRow.getByTestId('session-quick-restore-btn').click();
    await waitFor(
      async () =>
        (await page
          .locator('.session-item.is-muted-session')
          .filter({ hasText: 'Alpha Fresh Member Task' })
          .count()) === 0,
    );
    await page.locator(`[data-session-id="${alphaFreshId}"]`).waitFor();

    // 5. ⋯ menu + Right-click context menu: toggle role, mark done, move to another matter, unassign to standalone
    await freshRow.hover();
    await freshRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-toggle-role').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.bindings.find((b) => b.sessionId === alphaFreshId)?.role === 'coordinator';
    });
    await freshRow.locator('.sidebar-plugin-pill', { hasText: '主控' }).waitFor();

    // Right-click menu to unset coordinator
    await page.locator(`[data-session-id="${alphaFreshId}"]`).click({ button: 'right' });
    await page.getByTestId('session-context-menu').waitFor();
    await page.getByTestId('session-menu-item-toggle-role').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.bindings.find((b) => b.sessionId === alphaFreshId)?.role === 'member';
    });

    // Mark done -> moves to Completed & History
    await page.locator(`[data-session-id="${alphaFreshId}"]`).click({ button: 'right' });
    await page.getByTestId('session-menu-item-mark-done').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.bindings.find((b) => b.sessionId === alphaFreshId)?.workState === 'done';
    });
    const doneFreshRow = page.locator('.session-item.is-muted-session').filter({
      hasText: 'Alpha Fresh Member Task',
    });
    await doneFreshRow.waitFor();

    // Move to Beta Release Operations via ⋯ submenu
    await doneFreshRow.hover();
    await doneFreshRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-move-matter').click();
    await page.getByTestId(`session-menu-item-matter-${beta.id}`).click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.bindings.find((b) => b.sessionId === alphaFreshId)?.matterId === beta.id;
    });

    // Switch to Beta, unassign that session back to Standalone via ⋯ menu
    await pickerBtn.click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${beta.id}"]`).click();
    await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === beta.id);
    await page.getByTestId('matter-history-toggle').click();
    const movedRow = page.locator('.session-item').filter({ hasText: 'Alpha Fresh Member Task' });
    await movedRow.hover();
    await movedRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-unassign').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return !ws.bindings.some((b) => b.sessionId === alphaFreshId);
    });

    // 6. Standalone view: fixed [独立] button + right-click「归入事项…」assigns standalone session to Alpha sub-matter
    await page.getByTestId('matter-scope-standalone').click();
    await page.locator(`[data-session-id="${standaloneId}"]`).waitFor();
    await page.locator(`[data-session-id="${alphaFreshId}"]`).waitFor();
    await page.locator(`[data-session-id="${standaloneId}"]`).click({ button: 'right' });
    await page.getByTestId('session-menu-item-assign-matter').click();
    await page.getByTestId(`session-menu-item-matter-${alphaSub.id}`).click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.bindings.find((b) => b.sessionId === standaloneId)?.matterId === alphaSub.id;
    });
    await waitFor(
      async () => (await page.locator(`[data-session-id="${standaloneId}"]`).count()) === 0,
    );

    // 7. >24h idle ordinary members auto-fold into 「已完成与历史」 (no manual Clean button);
    //    unarchived lead (10d idle), running, and active delegation stay in main list;
    //    clicking Restore or sending a new message immediately brings a folded member back.
    await pickerBtn.click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${alpha.id}"]`).click();
    await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === alpha.id);
    assert.equal(await page.getByTestId('matter-archive-idle-btn').count(), 0);

    // Age binding.updated_at for stale1 (36h), stale2 (72h), and lead (240h) to simulate >24h inactivity.
    const db = new DatabaseSync(join(dir, 'matters.sqlite'));
    db.prepare('UPDATE matter_sessions SET updated_at = ? WHERE session_id = ?').run(
      hoursAgo(36),
      alphaStale1Id,
    );
    db.prepare('UPDATE matter_sessions SET updated_at = ? WHERE session_id = ?').run(
      hoursAgo(72),
      alphaStale2Id,
    );
    db.prepare('UPDATE matter_sessions SET updated_at = ? WHERE session_id = ?').run(
      hoursAgo(240),
      alphaLeadId,
    );
    db.close();
    await matters.updateMatter(alpha.id, { summary: 'Main workspace (aged bindings)' });
    // Collapse history drawer (left expanded from step 4) before reload so we verify both folded & expanded states.
    await page.evaluate(() => {
      window.localStorage.removeItem('pier.matters.sidebar.historyExpanded.v1');
    });
    await page.reload();
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await pickerBtn.click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${alpha.id}"]`).click();
    await waitFor(async () => (await pickerBtn.getAttribute('data-active-matter-id')) === alpha.id);

    // Protected sessions stay in main list (including 10d-idle unarchived coordinator).
    await page.locator(`[data-session-id="${alphaLeadId}"]`).waitFor();
    await page.locator(`[data-session-id="${alphaRunningId}"]`).waitFor();
    await page.locator(`[data-session-id="${alphaDelegatedId}"]`).waitFor();
    // Both >24h idle ordinary members are auto-folded into 「已完成与历史」.
    assert.equal(await page.locator(`[data-session-id="${alphaStale1Id}"]`).count(), 0);
    assert.equal(await page.locator(`[data-session-id="${alphaStale2Id}"]`).count(), 0);
    assert.equal(await page.getByTestId('matter-archive-idle-btn').count(), 0);
    const autoHistToggle = page.getByTestId('matter-history-toggle');
    await autoHistToggle.getByText('2', { exact: true }).waitFor();

    // Expand 「已完成与历史」 and click Restore on stale1 -> returns immediately to main list (binding.updatedAt refreshed).
    await autoHistToggle.click();
    const stale1MutedRow = page.locator('.session-item.is-muted-session').filter({
      hasText: 'Alpha Stale Idle Session 1',
    });
    await stale1MutedRow.waitFor();
    await stale1MutedRow.hover();
    await stale1MutedRow.getByTestId('session-quick-restore-btn').click();
    await waitFor(
      async () =>
        (await page
          .locator('.session-item.is-muted-session')
          .filter({ hasText: 'Alpha Stale Idle Session 1' })
          .count()) === 0,
    );
    await page.locator(`[data-session-id="${alphaStale1Id}"]`).waitFor();
    await autoHistToggle.getByText('1', { exact: true }).waitFor();

    // Sending a new message to stale2 refreshes s.updatedAt -> automatically returns to main list.
    await client.send(alphaStale2Id, 'Resume stale member task', randomUUID());
    await waitFor(
      async () => (await page.locator(`[data-session-id="${alphaStale2Id}"]`).count()) === 1,
    );
    await waitFor(async () => (await page.getByTestId('matter-history-toggle').count()) === 0);

    // 8. Verify dark/light themes & narrow viewport (390px) have zero horizontal overflow on matter scope bar.
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
      }, theme);
      await page.setViewportSize({ width: 390, height: 844 });
      const narrowOverflow = await page.getByTestId('matter-scope-bar').evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      assert.ok(
        narrowOverflow.scrollWidth <= narrowOverflow.clientWidth + 1,
        `Scope bar must not overflow at 390px in ${theme} theme (${narrowOverflow.scrollWidth} > ${narrowOverflow.clientWidth})`,
      );
    }
  },
);

test(
  'Reviewing delegation lifecycle: CLI callback hints, auto-settle after supervisor review turn (with negative guards), and archive/done delegation sync in API & Web UI',
  { timeout: 90_000 },
  async (t) => {
    // 1. Callback envelope explicitly documents both MCP and CLI settlement / escalation commands
    const callbackPrompt = formatMatterCallbackEnvelope([
      {
        delegationId: 'del-123',
        childSessionId: 'codex.child-1',
        childTitle: 'Worker Child',
        matterId: 'matter-1',
        matterTitle: 'AI Pier',
        goal: 'Finish reviewing fix',
        status: 'reviewing',
        autoRounds: 1,
        maxAutoRounds: 3,
        digest: 'All checks passed',
      },
    ]);
    assert.match(callbackPrompt, /pier matter delegation <delegationId> --status completed/);
    assert.match(callbackPrompt, /pier matter memory/);
    assert.match(callbackPrompt, /pier matter escalate <delegationId> --reason/);

    // 2. Engine auto-settlement state machine + negative guards
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-review-settle-'));
    const mock = createReactiveMockAdapter(dir);
    const supRec = mock.addSession('Supervisor Coordinator', { activity: 'idle' });
    const autoSettleRec = mock.addSession('Auto Settle Child', { activity: 'idle' });
    const redispatchRec = mock.addSession('Redispatched Child', { activity: 'idle' });
    const escalateRec = mock.addSession('Escalated Child', { activity: 'idle' });
    const supFailRec = mock.addSession('Supervisor Fail Child', { activity: 'idle' });
    const approvalRec = mock.addSession('Waiting Approval Child', { activity: 'idle' });
    const manualReviewRec = mock.addSession('Manual Review Archive Child', { activity: 'idle' });
    const manualDoneRec = mock.addSession('Manual Review Done Child', { activity: 'idle' });
    const manualActiveRec = mock.addSession('Active Delegation Cancel Child', { activity: 'idle' });
    const noWakeSupRec = mock.addSession('No Wake Supervisor', { activity: 'idle' });
    const noWakeChildRec = mock.addSession('No Wake Child', { activity: 'idle' });

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const mainMatter = await matters.createMatter({
      title: 'Review Auto Settle Matter',
      policy: { autoWakeSupervisors: true },
    });
    const noWakeMatter = await matters.createMatter({
      title: 'Manual Review Only Matter',
      policy: { autoWakeSupervisors: false },
    });

    const allSessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => allSessions.find((s) => s.nativeId === nativeId)!.id;
    const supId = byNative(supRec.nativeId);
    const autoSettleId = byNative(autoSettleRec.nativeId);
    const redispatchId = byNative(redispatchRec.nativeId);
    const escalateId = byNative(escalateRec.nativeId);
    const supFailId = byNative(supFailRec.nativeId);
    const approvalId = byNative(approvalRec.nativeId);
    const manualReviewId = byNative(manualReviewRec.nativeId);
    const manualDoneId = byNative(manualDoneRec.nativeId);
    const manualActiveId = byNative(manualActiveRec.nativeId);
    const noWakeSupId = byNative(noWakeSupRec.nativeId);
    const noWakeChildId = byNative(noWakeChildRec.nativeId);

    // 2a. Positive case: child finishes -> reviewing -> callback delivered -> supervisor finishes review turn (idle) -> auto-settled to completed & child workState = done!
    const delAuto = await matters.createDelegation({
      matterId: mainMatter.id,
      supervisorSessionId: supId,
      childSessionId: autoSettleId,
      goal: 'Auto settle after supervisor reads callback',
    });
    mock.setActivity(autoSettleRec.nativeId, 'running');
    mock.setActivity(autoSettleRec.nativeId, 'idle', { assistantReply: 'Done and verified.' });
    await waitFor(() => supRec.received.length === 1);
    assert.equal(
      (await matters.mattersWorkspace()).delegations.find((d) => d.id === delAuto.id)?.status,
      'reviewing',
      'delegation stays reviewing while supervisor is still running its review turn',
    );
    // Supervisor completes its review turn without calling matter_delegate
    mock.setActivity(supRec.nativeId, 'idle', { assistantReply: 'Reviewed, moving forward.' });
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === delAuto.id)?.status === 'completed';
    });
    assert.equal(
      (await matters.mattersWorkspace()).bindings.find((b) => b.sessionId === autoSettleId)
        ?.workState,
      'done',
      'member child workState must automatically move from active to done on auto-settlement',
    );

    // 2b. Negative guard: supervisor re-dispatches child during review turn (child -> running -> active) -> supervisor idle MUST NOT auto-complete!
    const delRedispatch = await matters.createDelegation({
      matterId: mainMatter.id,
      supervisorSessionId: supId,
      childSessionId: redispatchId,
      goal: 'Iterate after feedback',
    });
    mock.setActivity(redispatchRec.nativeId, 'running');
    mock.setActivity(redispatchRec.nativeId, 'idle', { assistantReply: 'Draft 1.' });
    await waitFor(() => supRec.received.length === 2);
    // Supervisor re-dispatches child while still reviewing
    mock.setActivity(redispatchRec.nativeId, 'running');
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === delRedispatch.id)?.status === 'active';
    });
    mock.setActivity(supRec.nativeId, 'idle', { assistantReply: 'Asked child to fix edge case.' });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(
      (await matters.mattersWorkspace()).delegations.find((d) => d.id === delRedispatch.id)?.status,
      'active',
      're-dispatched active delegation must NOT be auto-completed when supervisor goes idle',
    );
    await matters.updateDelegation(delRedispatch.id, { status: 'completed' });
    mock.setActivity(redispatchRec.nativeId, 'idle');

    // 2c. Negative guard: supervisor escalates to needs-human during review turn -> supervisor idle MUST NOT auto-complete!
    const delEscalate = await matters.createDelegation({
      matterId: mainMatter.id,
      supervisorSessionId: supId,
      childSessionId: escalateId,
      goal: 'Needs product sign-off',
    });
    mock.setActivity(escalateRec.nativeId, 'running');
    mock.setActivity(escalateRec.nativeId, 'idle', { assistantReply: 'Blocked on decision.' });
    await waitFor(() => supRec.received.length === 3);
    await matters.escalateDelegation(delEscalate.id, { reason: 'Needs user choice' });
    mock.setActivity(supRec.nativeId, 'idle', { assistantReply: 'Escalated to user.' });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(
      (await matters.mattersWorkspace()).delegations.find((d) => d.id === delEscalate.id)?.status,
      'needs-human',
      'escalated delegation must NOT be auto-completed when supervisor goes idle',
    );
    await matters.updateDelegation(delEscalate.id, { status: 'cancelled' });

    // 2d. Negative guard: supervisor turn FAILS during review -> later idle MUST NOT auto-complete reviewing delegation!
    const delSupFail = await matters.createDelegation({
      matterId: mainMatter.id,
      supervisorSessionId: supId,
      childSessionId: supFailId,
      goal: 'Review interrupted by supervisor failure',
    });
    mock.setActivity(supFailRec.nativeId, 'running');
    mock.setActivity(supFailRec.nativeId, 'idle', { assistantReply: 'Child output ready.' });
    await waitFor(() => supRec.received.length === 4);
    mock.setActivity(supRec.nativeId, 'failed');
    await new Promise((r) => setTimeout(r, 240));
    mock.setActivity(supRec.nativeId, 'running');
    await new Promise((r) => setTimeout(r, 240));
    mock.setActivity(supRec.nativeId, 'idle');
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(
      (await matters.mattersWorkspace()).delegations.find((d) => d.id === delSupFail.id)?.status,
      'reviewing',
      'failed supervisor review turn must NOT auto-complete reviewing delegation',
    );
    await matters.updateDelegation(delSupFail.id, { status: 'cancelled' });

    // 2e. Negative guard: waiting-approval callback delivered -> supervisor idle MUST NOT auto-complete!
    const delApproval = await matters.createDelegation({
      matterId: mainMatter.id,
      supervisorSessionId: supId,
      childSessionId: approvalId,
      goal: 'Run command needing approval',
    });
    mock.setActivity(approvalRec.nativeId, 'waiting-approval');
    await waitFor(() => supRec.received.length === 5);
    mock.setActivity(supRec.nativeId, 'idle', { assistantReply: 'Notified user to approve.' });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(
      (await matters.mattersWorkspace()).delegations.find((d) => d.id === delApproval.id)?.status,
      'waiting-approval',
      'waiting-approval delegation must NEVER be auto-completed',
    );

    // 2f. Negative guard: autoWakeSupervisors=false (no callback delivered) -> supervisor idle MUST NOT auto-complete reviewing!
    const delNoWake = await matters.createDelegation({
      matterId: noWakeMatter.id,
      supervisorSessionId: noWakeSupId,
      childSessionId: noWakeChildId,
      goal: 'Manual review only',
    });
    mock.setActivity(noWakeChildRec.nativeId, 'running');
    mock.setActivity(noWakeChildRec.nativeId, 'idle', {
      assistantReply: 'Ready for manual check.',
    });
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === delNoWake.id)?.status === 'reviewing';
    });
    mock.setActivity(noWakeSupRec.nativeId, 'running');
    await new Promise((r) => setTimeout(r, 240));
    mock.setActivity(noWakeSupRec.nativeId, 'idle');
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(
      (await matters.mattersWorkspace()).delegations.find((d) => d.id === delNoWake.id)?.status,
      'reviewing',
      'reviewing delegation without delivered callback must remain reviewing',
    );

    // 3. Backend sync: PATCH workState=done on reviewing child synchronously completes reviewing delegation
    const delManualDone = await matters.createDelegation({
      matterId: noWakeMatter.id,
      supervisorSessionId: noWakeSupId,
      childSessionId: manualDoneId,
      goal: 'Done via API sync',
    });
    await matters.updateDelegation(delManualDone.id, { status: 'reviewing' });
    await matters.updateMatterSessionIndex(manualDoneId, { workState: 'done' });
    const wsAfterDone = await matters.mattersWorkspace();
    assert.equal(
      wsAfterDone.delegations.find((d) => d.id === delManualDone.id)?.status,
      'completed',
    );
    assert.equal(wsAfterDone.bindings.find((b) => b.sessionId === manualDoneId)?.workState, 'done');

    // 4. Web UI E2E: 1-click Archive on reviewing row + ⋯ menu explicit 「取消托管并归档」 on active/waiting-approval rows
    const delManualReview = await matters.createDelegation({
      matterId: noWakeMatter.id,
      supervisorSessionId: noWakeSupId,
      childSessionId: manualReviewId,
      goal: 'Stuck reviewing child to archive in UI',
    });
    await matters.updateDelegation(delManualReview.id, { status: 'reviewing' });

    const delManualActive = await matters.createDelegation({
      matterId: noWakeMatter.id,
      supervisorSessionId: noWakeSupId,
      childSessionId: manualActiveId,
      goal: 'Active delegation to cancel and archive',
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await page.getByTestId('matter-picker-btn').click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${noWakeMatter.id}"]`)
      .click();

    // Reviewing row shows [待验收], offers 「验收通过并归档」 via ⋯ and hover 1-click archive, and folds straight into 已完成与历史!
    const reviewRow = page
      .locator('.session-item')
      .filter({ hasText: 'Manual Review Archive Child' });
    await reviewRow.locator('.sidebar-plugin-pill', { hasText: '待验收' }).waitFor();
    await reviewRow.hover();
    await reviewRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-archive').getByText('验收通过并归档').waitFor();
    await page
      .getByTestId('session-menu-item-mark-done')
      .getByText('验收通过并标为已完成')
      .waitFor();
    await page.keyboard.press('Escape');

    await reviewRow.hover();
    await reviewRow.getByTestId('session-quick-archive-btn').click();
    await waitFor(
      async () => (await page.locator(`[data-session-id="${manualReviewId}"]`).count()) === 0,
    );
    const wsAfterReviewArchive = await matters.mattersWorkspace();
    assert.equal(
      wsAfterReviewArchive.delegations.find((d) => d.id === delManualReview.id)?.status,
      'completed',
      '1-click archive on reviewing child must complete reviewing delegation',
    );
    assert.equal(
      wsAfterReviewArchive.bindings.find((b) => b.sessionId === manualReviewId)?.workState,
      'archived',
    );

    // Active delegation row omits silent hover archive button, exposes 「取消托管并归档」 in ⋯ menu, cancels delegation & folds cleanly!
    const activeRow = page
      .locator('.session-item')
      .filter({ hasText: 'Active Delegation Cancel Child' });
    await activeRow.hover();
    assert.equal(await activeRow.getByTestId('session-quick-archive-btn').count(), 0);
    await activeRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-archive').getByText('取消托管并归档').waitFor();
    await page.getByTestId('session-menu-item-archive').click();
    await waitFor(
      async () => (await page.locator(`[data-session-id="${manualActiveId}"]`).count()) === 0,
    );
    const wsAfterActiveCancel = await matters.mattersWorkspace();
    assert.equal(
      wsAfterActiveCancel.delegations.find((d) => d.id === delManualActive.id)?.status,
      'cancelled',
    );
    assert.equal(
      wsAfterActiveCancel.bindings.find((b) => b.sessionId === manualActiveId)?.workState,
      'archived',
    );

    // Switch to mainMatter to verify waiting-approval row exposes 「取消托管并归档」 and NEVER exposes accept/mark-done
    await page.getByTestId('matter-picker-btn').click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${mainMatter.id}"]`)
      .click();
    const approvalRow = page.locator('.session-item').filter({ hasText: 'Waiting Approval Child' });
    await approvalRow.hover();
    assert.equal(await approvalRow.getByTestId('session-quick-archive-btn').count(), 0);
    await approvalRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-archive').getByText('取消托管并归档').waitFor();
    assert.equal(await page.getByTestId('session-menu-item-mark-done').count(), 0);
    await page.getByTestId('session-menu-item-archive').click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return (
        ws.delegations.find((d) => d.id === delApproval.id)?.status === 'cancelled' &&
        ws.bindings.find((b) => b.sessionId === approvalId)?.workState === 'archived'
      );
    });
  },
);

test(
  'Matters error toast: transient query auto-recovery, hidden/abort suppression, sanitized bilingual action 500 toast, styling geometry, dismiss & auto-fade',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-error-toast-'));
    const mock = createReactiveMockAdapter(dir);
    const leadRec = mock.addSession('Toast Lead Coordinator');
    const task1Rec = mock.addSession('Toast Member Task 1');
    const task2Rec = mock.addSession('Toast Member Task 2');

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const rootMatter = await matters.createMatter({
      title: 'Toast Resilience Matter',
      summary: 'Verify toast error governance',
    });
    const allSessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => allSessions.find((s) => s.nativeId === nativeId)!.id;
    const leadId = byNative(leadRec.nativeId);
    const task1Id = byNative(task1Rec.nativeId);
    const task2Id = byNative(task2Rec.nativeId);

    await matters.assignSessionMatter(rootMatter.id, {
      sessionId: leadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    for (const id of [task1Id, task2Id]) {
      await matters.assignSessionMatter(rootMatter.id, {
        sessionId: id,
        role: 'member',
        contextMode: 'organize',
      });
    }

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });

    // 1. Initial /api/matters/workspace failure (no snapshot yet) shows query retry toast, then auto-clears once 200 OK arrives
    let workspaceMode: 'ok' | 'fail-once' | 'abort-once' | 'always-503' = 'fail-once';
    let workspaceCalls = 0;
    await page.route('**/api/matters/workspace**', async (route) => {
      workspaceCalls += 1;
      if (workspaceMode === 'fail-once') {
        workspaceMode = 'ok';
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'unavailable', message: 'Upstream restarting' } }),
        });
        return;
      }
      if (workspaceMode === 'abort-once') {
        workspaceMode = 'ok';
        await route.abort('aborted');
        return;
      }
      if (workspaceMode === 'always-503') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'unavailable', message: 'Backend maintenance window' },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    const toast = page.getByTestId('matter-error-toast');
    await toast.waitFor();
    assert.equal(await toast.getAttribute('data-error-source'), 'query');
    await page
      .getByTestId('matter-error-toast-title')
      .getByText('同步事项列表失败，正在重试')
      .waitFor();
    await page.getByTestId('matter-error-toast-detail').getByText('Upstream restarting').waitFor();

    // Auto-retry succeeds within ~2s -> workspace mounts and query error toast disappears automatically!
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await waitFor(async () => (await toast.count()) === 0, 8000);

    // 2. Once workspace snapshot exists, single AbortError or single transient 503 must NOT flash error toast
    workspaceMode = 'abort-once';
    const callsBeforeAbort = workspaceCalls;
    await matters.createMatter({ title: 'Trigger Refresh After Abort' });
    await waitFor(() => workspaceCalls >= callsBeforeAbort + 2, 8000);
    assert.equal(await toast.count(), 0, 'AbortError must not trigger error toast');

    workspaceMode = 'fail-once';
    const callsBeforeTransient = workspaceCalls;
    await matters.createMatter({ title: 'Trigger Single Transient 503' });
    await waitFor(() => workspaceCalls >= callsBeforeTransient + 2, 8000);
    assert.equal(
      await toast.count(),
      0,
      'Single transient background refresh failure with existing snapshot must not trigger toast',
    );

    // 3. Background failures while document.visibilityState === 'hidden' must be ignored and auto-recover on visible
    workspaceMode = 'always-503';
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
    });
    const callsBeforeHidden = workspaceCalls;
    await matters.createMatter({ title: 'Trigger Hidden Refresh' });
    await waitFor(() => workspaceCalls >= callsBeforeHidden + 1, 8000);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await toast.count(), 0, 'Errors while page is hidden must be suppressed');

    workspaceMode = 'ok';
    const callsBeforeVisible = workspaceCalls;
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => workspaceCalls >= callsBeforeVisible + 1, 8000);
    assert.equal(await toast.count(), 0);

    // 4. Consecutive background failures while visible -> shows query toast (preserving sidebar), then auto-clears on recovery
    workspaceMode = 'always-503';
    await matters.createMatter({ title: 'Trigger Consecutive 503s' });
    await toast.waitFor({ timeout: 8000 });
    assert.equal(await toast.getAttribute('data-error-source'), 'query');
    assert.equal(
      await page.getByTestId('matter-scope-bar').count(),
      1,
      'Existing workspace tree must remain rendered during transient sync failures',
    );
    workspaceMode = 'ok';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitFor(async () => (await toast.count()) === 0, 8000);

    // 5. Explicit write action 500: shows sanitized/truncated reason (<=120 chars), proper fixed pier styling, and dismisses on click
    let indexPatchMode: 'fail-secret' | 'fail-en-once' | 'ok' = 'fail-secret';
    await page.route('**/api/matters/sessions/*/index', async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.continue();
        return;
      }
      if (indexPatchMode === 'fail-secret') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'internal_error',
              message: `Bearer super-secret-tok-999 SQLITE_BUSY: ${'lock-detail '.repeat(20)}`,
            },
          }),
        });
        return;
      }
      if (indexPatchMode === 'fail-en-once') {
        indexPatchMode = 'ok';
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'internal_error', message: 'Simulated write rejection' },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByTestId('matter-picker-btn').click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${rootMatter.id}"]`)
      .click();
    const task1Row = page.locator('.session-item').filter({ hasText: 'Toast Member Task 1' });
    await task1Row.hover();
    await task1Row.getByTestId('session-quick-archive-btn').click();
    await toast.waitFor();
    assert.equal(await toast.getAttribute('data-error-source'), 'action');
    await page.getByTestId('matter-error-toast-title').getByText('更新会话状态失败').waitFor();
    const detailText = (await page.getByTestId('matter-error-toast-detail').textContent()) ?? '';
    assert.ok(detailText.includes('Bearer [redacted]'), 'Bearer tokens must be redacted');
    assert.ok(!detailText.includes('super-secret-tok-999'), 'Raw bearer token must never leak');
    assert.ok(detailText.includes('SQLITE_BUSY:'), 'Readable failure reason must be preserved');
    assert.ok(detailText.length <= 120, `Detail must be <= 120 chars, got ${detailText.length}`);
    assert.ok(detailText.endsWith('…'), 'Overlong reason must end with ellipsis');

    // Verify polished floating CSS geometry (position: fixed, rounded card, no naked native button, not stuck to left edge)
    const toastStyle = await toast.evaluate((el) => {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const btn = el.querySelector<HTMLButtonElement>('[data-testid="matter-error-toast-close"]');
      const btnCs = btn ? getComputedStyle(btn) : null;
      return {
        position: cs.position,
        borderRadius: Number.parseFloat(cs.borderRadius),
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        btnBg: btnCs?.backgroundColor ?? '',
        btnBorderWidth: btnCs ? Number.parseFloat(btnCs.borderTopWidth) : -1,
      };
    });
    assert.equal(toastStyle.position, 'fixed');
    assert.ok(toastStyle.borderRadius >= 8, 'Toast must have rounded corners');
    assert.ok(toastStyle.left >= 16, 'Toast must never stick to left edge');
    assert.ok(toastStyle.right <= toastStyle.viewportWidth - 12);
    assert.ok(toastStyle.bottom <= toastStyle.viewportHeight - 12);
    assert.equal(toastStyle.btnBg, 'rgba(0, 0, 0, 0)', 'Close button must not be native gray');

    // Click close -> immediately dismissed
    await page.getByTestId('matter-error-toast-close').click();
    await waitFor(async () => (await toast.count()) === 0);

    // 6. Bilingual English mode + next successful write immediately clears action error toast
    await page.evaluate(() => {
      document.documentElement.lang = 'en';
    });
    indexPatchMode = 'fail-en-once';
    await task1Row.hover();
    await task1Row.getByTestId('session-quick-archive-btn').click();
    await toast.waitFor();
    await page
      .getByTestId('matter-error-toast-title')
      .getByText('Failed to update session state')
      .waitFor();
    await page
      .getByTestId('matter-error-toast-detail')
      .getByText('Simulated write rejection')
      .waitFor();
    assert.equal(
      await page.getByTestId('matter-error-toast-close').getAttribute('aria-label'),
      'Dismiss',
    );

    // Retry archive (now 200 OK) -> clears action error toast immediately without clicking close
    await task1Row.hover();
    await task1Row.getByTestId('session-quick-archive-btn').click();
    await waitFor(async () => (await toast.count()) === 0);
    await waitFor(async () => (await page.locator(`[data-session-id="${task1Id}"]`).count()) === 0);

    // 7. Action error auto-dismisses after 8 seconds
    indexPatchMode = 'fail-en-once';
    const task2Row = page.locator('.session-item').filter({ hasText: 'Toast Member Task 2' });
    await task2Row.hover();
    await task2Row.getByTestId('session-quick-archive-btn').click();
    await toast.waitFor();
    await waitFor(async () => (await toast.count()) === 0, 11_000, 150);
  },
);

test(
  'Callback race resilience: post-digest supervisor busy check & transient send_in_progress 409 retry without false needs-human',
  { timeout: 45_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-callback-race-'));
    const mock = createReactiveMockAdapter(dir);
    const supRec = mock.addSession('Race Supervisor', { activity: 'idle' });

    let readHook: ((nativeId: string) => Promise<void>) | undefined;
    let sendHook: ((nativeId: string, text: string) => Promise<void>) | undefined;
    const baseRead = mock.adapter.read.bind(mock.adapter);
    const baseSend = mock.adapter.send.bind(mock.adapter);
    const instrumentedAdapter: Adapter = {
      ...mock.adapter,
      async read(nativeId, options) {
        if (readHook) await readHook(nativeId);
        return baseRead(nativeId, options);
      },
      async send(nativeId, text, images, settings, delivery) {
        if (sendHook) await sendHook(nativeId, text);
        return baseSend(nativeId, text, images, settings, delivery);
      },
    };

    const service = new PierService([{ adapter: instrumentedAdapter, source: dir }], () => true);
    const journal = new SendJournal(dir);
    const daemon = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 50 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);

    t.after(async () => {
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    const supId = (await client.list()).sessions.find((s) => s.nativeId === supRec.nativeId)!.id;
    const matter = await matters.createMatter({ title: 'Callback Race Matter' });
    await matters.assignSessionMatter(matter.id, {
      sessionId: supId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // 1. Human sends message to supervisor WHILE flushSupervisor is awaiting readDigestSafe ->
    //    must abort flush without consuming pendingCallback or escalating to needs-human, then deliver ONCE on idle.
    const dispA = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: supId,
      agent: 'codex',
      cwd: dir,
      text: 'Run task A',
      goal: 'Complete task A',
      requestId: randomUUID(),
    });
    const childANative = dispA.receipt.nativeId;
    const delAId = dispA.delegation!.id;

    let readStartedResolve!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      readStartedResolve = resolve;
    });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let interceptedRead = false;
    readHook = async (nativeId) => {
      if (nativeId === childANative && !interceptedRead) {
        interceptedRead = true;
        readStartedResolve();
        await readGate;
      }
    };

    mock.setActivity(childANative, 'idle', { assistantReply: 'Task A completed cleanly.' });
    await readStarted;

    // Human message starts a supervisor turn mid-digest read
    await client.send(supId, 'Human question during digest read', randomUUID());
    releaseRead();
    readHook = undefined;

    await new Promise((r) => setTimeout(r, 220));
    const midRaceDelA = (await matters.mattersWorkspace()).delegations.find(
      (d) => d.id === delAId,
    )!;
    assert.equal(midRaceDelA.status, 'reviewing', 'must never escalate to needs-human');
    assert.equal(midRaceDelA.pendingCallback, true, 'must keep pendingCallback queued');
    assert.equal(midRaceDelA.autoRounds, 1);
    assert.equal(supRec.received.length, 1, 'must not interrupt busy supervisor during human turn');

    // Supervisor finishes human turn -> callback delivered automatically and exactly once
    mock.setActivity(supRec.nativeId, 'idle', { assistantReply: 'Answered human question.' });
    await waitFor(() => supRec.received.length === 2);
    const parsedA = parseMatterCallbackEnvelope(supRec.received[1]);
    assert.equal(parsedA.isCallback, true);
    assert.equal(parsedA.items.length, 1);
    assert.equal(parsedA.items[0].delegationId, delAId);
    assert.match(supRec.received[1], /Task A completed cleanly/);

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(supRec.received.length, 2, 'callback must be delivered exactly once');
    const afterA = (await matters.mattersWorkspace()).delegations.find((d) => d.id === delAId)!;
    assert.equal(afterA.status, 'reviewing');
    assert.equal(afterA.pendingCallback, false);
    assert.equal(afterA.autoRounds, 1);
    await matters.updateDelegation(delAId, { status: 'completed' });
    mock.setActivity(supRec.nativeId, 'idle');
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === supId)?.activity.state === 'idle',
    );

    // 2. Concurrent send holds SendJournal lock so sendSystemMessage throws real PierError('send_in_progress', ..., 409) ->
    //    must NOT become needs-human, must restore pendingCallback=true without incrementing autoRounds,
    //    and must flush immediately once supervisor turns idle.
    const dispB = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: supId,
      agent: 'codex',
      cwd: dir,
      text: 'Run task B',
      goal: 'Complete task B',
      requestId: randomUUID(),
    });
    const childBNative = dispB.receipt.nativeId;
    const delBId = dispB.delegation!.id;

    let readBStartedResolve!: () => void;
    const readBStarted = new Promise<void>((resolve) => {
      readBStartedResolve = resolve;
    });
    let releaseReadB!: () => void;
    const readBGate = new Promise<void>((resolve) => {
      releaseReadB = resolve;
    });
    let interceptedReadB = false;
    readHook = async (nativeId) => {
      if (nativeId === childBNative && !interceptedReadB) {
        interceptedReadB = true;
        readBStartedResolve();
        await readBGate;
      }
    };

    let concurrentSendEnteredResolve!: () => void;
    const concurrentSendEntered = new Promise<void>((resolve) => {
      concurrentSendEnteredResolve = resolve;
    });
    let releaseConcurrentSend!: () => void;
    const concurrentSendGate = new Promise<void>((resolve) => {
      releaseConcurrentSend = resolve;
    });
    let interceptedConcurrentSend = false;
    sendHook = async (nativeId, text) => {
      if (
        nativeId === supRec.nativeId &&
        text === 'Concurrent agent send holding lock' &&
        !interceptedConcurrentSend
      ) {
        interceptedConcurrentSend = true;
        concurrentSendEnteredResolve();
        await concurrentSendGate;
      }
    };

    mock.setActivity(childBNative, 'idle', { assistantReply: 'Task B output ready.' });
    await readBStarted;

    // Acquire the real SendJournal session lock on supervisor via agent tool BEFORE turn.started is emitted
    const concurrentAgentSend = client.callAgentTool('session_send', {
      sessionId: supId,
      text: 'Concurrent agent send holding lock',
      requestId: randomUUID(),
    });
    await concurrentSendEntered;

    // Let flushSupervisor proceed past readDigestSafe and hit real 409 send_in_progress
    releaseReadB();
    readHook = undefined;

    await waitFor(async () => {
      const del = (await matters.mattersWorkspace()).delegations.find((d) => d.id === delBId);
      return Boolean(del?.lastSummary?.includes('Task B output ready') && del.pendingCallback);
    });
    const after409DelB = (await matters.mattersWorkspace()).delegations.find(
      (d) => d.id === delBId,
    )!;
    assert.equal(
      after409DelB.status,
      'reviewing',
      'transient 409 must not escalate to needs-human',
    );
    assert.equal(after409DelB.pendingCallback, true, 'transient 409 must restore pendingCallback');
    assert.equal(after409DelB.autoRounds, 1, 'transient 409 must not increment autoRounds');

    // Release the competing send and finish supervisor turn -> immediate callback delivery
    releaseConcurrentSend();
    sendHook = undefined;
    await concurrentAgentSend;
    assert.equal(supRec.received.length, 3);
    mock.setActivity(supRec.nativeId, 'idle', { assistantReply: 'Done handling concurrent send.' });

    await waitFor(() => supRec.received.length === 4);
    const parsedB = parseMatterCallbackEnvelope(supRec.received[3]);
    assert.equal(parsedB.isCallback, true);
    assert.equal(parsedB.items.length, 1);
    assert.equal(parsedB.items[0].delegationId, delBId);
    assert.match(supRec.received[3], /Task B output ready/);

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(supRec.received.length, 4, 'callback after 409 recovery must fire exactly once');
    const finalDelB = (await matters.mattersWorkspace()).delegations.find((d) => d.id === delBId)!;
    assert.equal(finalDelB.status, 'reviewing');
    assert.equal(finalDelB.pendingCallback, false);
    assert.equal(finalDelB.autoRounds, 1);

    // 3. Direct engine check: backoff timer auto-retries send_in_progress without an idle event,
    //    and degrades to needs-human only after consecutive transient failures exceed the retry cap.
    const unitDir = await mkdtemp(join(tmpdir(), 'pier-matters-engine-409-'));
    const unitStore = new MattersStore(unitDir);
    let sendCalls = 0;
    let failCount = 2;
    let unitReadHook: (() => Promise<void>) | undefined;
    const deliveredCallbacks: string[] = [];
    const escalatedIds: string[] = [];
    const now = new Date().toISOString();
    const fakeSessions: Session[] = [
      {
        id: 'sup-unit',
        nativeId: 'sup-unit',
        agent: 'codex',
        cwd: unitDir,
        title: 'Unit Supervisor',
        updatedAt: now,
        activity: { state: 'idle' },
      },
      {
        id: 'child-retry',
        nativeId: 'child-retry',
        agent: 'codex',
        cwd: unitDir,
        title: 'Retry Child',
        updatedAt: now,
        activity: { state: 'idle' },
      },
      {
        id: 'child-cap',
        nativeId: 'child-cap',
        agent: 'codex',
        cwd: unitDir,
        title: 'Cap Child',
        updatedAt: now,
        activity: { state: 'idle' },
      },
    ];
    const unitHost = {
      stateDir: unitDir,
      options: {},
      registerAgentTool() {},
      registerRoutes() {},
      getRequestPrincipal: () => undefined,
      authorizeResource: async () => true,
      registerAttentionProvider() {},
      emitPluginEvent(event: { type: string; resourceId?: string }) {
        if (event.type === 'delegation.escalated' && event.resourceId) {
          escalatedIds.push(event.resourceId);
        }
      },
      onEvent: () => () => {},
      onHumanSendLifecycle: () => () => {},
      onSessionCreated: () => () => {},
      registerCreatePromptContributor() {},
      registerSendPromptContributor() {},
      notifyWorkspaceChange() {},
      listSessions: async () => ({ sessions: fakeSessions, revision: 1 }),
      readSession: async (sessionId: string) => {
        if (unitReadHook) await unitReadHook();
        return {
          session: fakeSessions.find((s) => s.id === sessionId)!,
          access: { mode: 'reply' as const },
          messages: [
            { id: 'm1', role: 'assistant' as const, text: `Digest for ${sessionId}`, at: now },
          ],
        };
      },
      readSessionConfiguration: async (sessionId: string) => ({
        session: fakeSessions.find((s) => s.id === sessionId)!,
      }),
      creationCapabilities: () => ({ pierMcp: true }),
      permissionModes: () => [],
      sendSystemMessage: async (_sessionId: string, text: string, requestId: string) => {
        sendCalls += 1;
        if (sendCalls <= failCount) {
          throw new PierError('send_in_progress', '这段会话正在处理另一次操作', 409);
        }
        deliveredCallbacks.push(text);
        return { requestId, status: 'completed' as const, nativeId: 'sup-unit' };
      },
      createSession: async () => {
        throw new Error('unused');
      },
      log() {},
    } as unknown as PierPluginServerHost;

    const unitEngine = new RecursiveDelegationEngine(unitStore, unitHost, {
      coalesceMs: 10,
      transientRetryBaseMs: 25,
      transientRetryMaxMs: 50,
      transientRetryLimit: 3,
    });
    t.after(async () => {
      unitEngine.close();
      unitStore.close();
      await rm(unitDir, { recursive: true, force: true });
    });

    const unitMatter = unitStore.createMatter({ title: 'Unit Backoff Matter' });
    const delRetry = unitStore.createDelegation({
      matterId: unitMatter.id,
      supervisorSessionId: 'sup-unit',
      childSessionId: 'child-retry',
      goal: 'Recover via backoff retry',
    });
    unitStore.transitionDelegation(delRetry.id, {
      status: 'reviewing',
      autoRounds: 1,
      lastChildActivity: 'idle',
      pendingCallback: true,
    });

    // Pure event race during readDigestSafe: turn.started arrives mid-read -> abort without calling sendSystemMessage
    unitReadHook = async () => {
      unitEngine.handleEvent({
        cursor: 1,
        agent: 'codex',
        source: 'native',
        type: 'turn.started',
        sessionId: 'sup-unit',
        turnId: 't-mid-read',
        observedAt: new Date().toISOString(),
      });
    };
    await unitEngine.flushSupervisor('sup-unit');
    unitReadHook = undefined;
    assert.equal(sendCalls, 0, 'post-digest running check must abort before sendSystemMessage');
    assert.equal(unitStore.getDelegation(delRetry.id)?.status, 'reviewing');
    assert.equal(unitStore.getDelegation(delRetry.id)?.pendingCallback, true);

    // Supervisor returns idle -> triggers flush, hits 2 transient 409s, auto-recovers via backoff timer
    unitEngine.handleEvent({
      cursor: 2,
      agent: 'codex',
      source: 'native',
      type: 'turn.completed',
      sessionId: 'sup-unit',
      turnId: 't-mid-read',
      observedAt: new Date().toISOString(),
    });
    await waitFor(() => sendCalls >= 1);
    assert.equal(unitStore.getDelegation(delRetry.id)?.status, 'reviewing');

    await waitFor(() => deliveredCallbacks.length === 1);
    assert.equal(sendCalls, 3, '2 transient 409s + 1 successful retry');
    assert.equal(unitStore.getDelegation(delRetry.id)?.status, 'reviewing');
    assert.equal(unitStore.getDelegation(delRetry.id)?.autoRounds, 1);
    assert.equal(unitStore.getDelegation(delRetry.id)?.pendingCallback, false);
    assert.equal(escalatedIds.length, 0);

    // Exhaust retry limit (transientRetryLimit=3 -> 4th consecutive 409 escalates to needs-human)
    sendCalls = 0;
    failCount = 10;
    unitEngine.handleEvent({
      cursor: 3,
      agent: 'codex',
      source: 'native',
      type: 'turn.completed',
      sessionId: 'sup-unit',
      turnId: 't-idle',
      observedAt: new Date().toISOString(),
    });
    const delCap = unitStore.createDelegation({
      matterId: unitMatter.id,
      supervisorSessionId: 'sup-unit',
      childSessionId: 'child-cap',
      goal: 'Escalate after exceeding retry cap',
    });
    unitStore.transitionDelegation(delCap.id, {
      status: 'reviewing',
      autoRounds: 1,
      lastChildActivity: 'idle',
      pendingCallback: true,
    });
    await unitEngine.flushSupervisor('sup-unit');
    await waitFor(() => unitStore.getDelegation(delCap.id)?.status === 'needs-human');
    assert.equal(sendCalls, 4, '3 retries + 4th failure exceeds cap and escalates');
    assert.equal(unitStore.getDelegation(delCap.id)?.pendingCallback, false);
    assert.match(unitStore.getDelegation(delCap.id)?.escalation?.reason ?? '', /send_in_progress/);
    assert.ok(escalatedIds.includes(delCap.id));
  },
);

test(
  'Coordinator reply tracking: idempotent migration, coordinator-only lastReplyAt/lastReplyPreview with Markdown stripping, and member/tool-only exclusion',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-coord-reply-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    // 1. Legacy SQLite migration adds last_reply_at / last_reply_preview idempotently and enforces monotonic timestamps
    const migrateDir = join(dir, 'migrate');
    const legacyStore = new MattersStore(migrateDir);
    const legacyMatter = legacyStore.createMatter({ title: 'Legacy Reply Matter' });
    legacyStore.assignSession(legacyMatter.id, {
      sessionId: 'coord-legacy',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    assert.equal(
      legacyStore.recordSessionReply('coord-legacy', '2026-12-16T10:00:00.000Z', 'Initial summary'),
      true,
    );
    // Identical timestamp + preview is idempotent (no spurious revision bump)
    const revAfterFirst = legacyStore.revision;
    assert.equal(
      legacyStore.recordSessionReply('coord-legacy', '2026-12-16T10:00:00.000Z', 'Initial summary'),
      false,
    );
    assert.equal(legacyStore.revision, revAfterFirst);
    // Older timestamp must not regress newer reply
    assert.equal(
      legacyStore.recordSessionReply('coord-legacy', '2026-12-16T09:59:00.000Z', 'Stale summary'),
      false,
    );
    // Overlong preview truncates to matterLimits.replyPreviewChars
    assert.equal(
      legacyStore.recordSessionReply('coord-legacy', '2026-12-16T10:05:00.000Z', 'A'.repeat(160)),
      true,
    );
    legacyStore.close();

    const reopened = new MattersStore(migrateDir);
    try {
      const persisted = reopened.getBinding('coord-legacy');
      assert.equal(persisted?.lastReplyAt, '2026-12-16T10:05:00.000Z');
      assert.equal(persisted?.lastReplyPreview?.length, matterLimits.replyPreviewChars);
    } finally {
      reopened.close();
    }

    // 2. Runtime engine: only role === 'coordinator' records substantive user-facing assistant text
    const runtimeDir = join(dir, 'runtime');
    const mock = createReactiveMockAdapter(runtimeDir);
    const coordRec = mock.addSession('Platform Lead');
    const memberRec = mock.addSession('Background Worker');

    const journal = new SendJournal(runtimeDir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: runtimeDir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const matter = await matters.createMatter({ title: 'Reply Signal Matter' });
    const sessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => sessions.find((s) => s.nativeId === nativeId)!.id;
    const coordId = byNative(coordRec.nativeId);
    const memberId = byNative(memberRec.nativeId);

    await matters.assignSessionMatter(matter.id, {
      sessionId: coordId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matter.id, {
      sessionId: memberId,
      role: 'member',
      contextMode: 'collaborate',
    });

    // 2a. Member completion must NEVER write lastReplyAt on member or on coordinator
    mock.setActivity(memberRec.nativeId, 'running');
    mock.setActivity(memberRec.nativeId, 'idle', {
      assistantReply: 'Member background work completed.',
    });
    await new Promise((r) => setTimeout(r, 250));
    const wsAfterMember = await matters.mattersWorkspace();
    assert.equal(
      wsAfterMember.bindings.find((b) => b.sessionId === memberId)?.lastReplyAt,
      undefined,
      'member session must never record lastReplyAt',
    );
    assert.equal(
      wsAfterMember.bindings.find((b) => b.sessionId === coordId)?.lastReplyAt,
      undefined,
      'member completion must never mark coordinator lastReplyAt',
    );

    // 2b. Coordinator turn with ONLY tool calls or whitespace must NOT record lastReplyAt
    coordRec.messages.push(
      {
        id: 'u-tool-only',
        role: 'user',
        text: 'Inspect repo state',
        at: new Date().toISOString(),
        turnId: 'turn-tool-only',
      },
      {
        id: 't-tool-only',
        role: 'tool',
        text: 'git status clean',
        at: new Date().toISOString(),
        turnId: 'turn-tool-only',
        presentation: { kind: 'tool', name: 'run_command', status: 'completed' },
      },
    );
    mock.setActivity(coordRec.nativeId, 'running', { turnId: 'turn-tool-only' });
    mock.setActivity(coordRec.nativeId, 'idle', { turnId: 'turn-tool-only' });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      (await matters.mattersWorkspace()).bindings.find((b) => b.sessionId === coordId)?.lastReplyAt,
      undefined,
      'tool-only turn without user-facing assistant text must not set lastReplyAt',
    );

    // 2c. Coordinator substantive Markdown reply strips code blocks & syntax into clean <=100-char 1-line preview
    const richReply = [
      '## 交付完成',
      '',
      '本次已修复 **3 个边界问题** 并验证 [单测报告](https://example.com/report)：',
      '```ts',
      'const ignoredCodeBlock = "should_not_appear_in_preview";',
      '```',
      '关键字段 `last_reply_at` 已入库并同步到前端。',
    ].join('\n');
    mock.setActivity(coordRec.nativeId, 'running');
    mock.setActivity(coordRec.nativeId, 'idle', { assistantReply: richReply });
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return Boolean(ws.bindings.find((b) => b.sessionId === coordId)?.lastReplyAt);
    });
    const bindingAfterRich = (await matters.mattersWorkspace()).bindings.find(
      (b) => b.sessionId === coordId,
    )!;
    assert.ok(bindingAfterRich.lastReplyAt);
    assert.ok(bindingAfterRich.lastReplyPreview);
    assert.ok(!bindingAfterRich.lastReplyPreview.includes('\n'), 'preview must be single-line');
    assert.ok(
      !bindingAfterRich.lastReplyPreview.includes('should_not_appear_in_preview'),
      'fenced code blocks must be stripped',
    );
    assert.ok(
      !bindingAfterRich.lastReplyPreview.includes('##') &&
        !bindingAfterRich.lastReplyPreview.includes('**'),
      'markdown syntax must be stripped',
    );
    assert.ok(bindingAfterRich.lastReplyPreview.includes('交付完成'));
    assert.ok(bindingAfterRich.lastReplyPreview.includes('3 个边界问题'));
    assert.ok(bindingAfterRich.lastReplyPreview.includes('last_reply_at'));
    assert.ok(bindingAfterRich.lastReplyPreview.length <= matterLimits.replyPreviewChars);

    // 2d. Overlong coordinator reply truncates cleanly with ellipsis to <=100 chars
    const longReply =
      '这是一段很长的主控阶段汇报内容，用于验证超过一百字时的单行纯文本截断效果。'.repeat(5);
    await new Promise((r) => setTimeout(r, 20));
    mock.setActivity(coordRec.nativeId, 'running');
    mock.setActivity(coordRec.nativeId, 'idle', { assistantReply: longReply });
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return (
        ws.bindings.find((b) => b.sessionId === coordId)?.lastReplyPreview?.endsWith('…') === true
      );
    });
    const bindingAfterLong = (await matters.mattersWorkspace()).bindings.find(
      (b) => b.sessionId === coordId,
    )!;
    assert.ok(
      (bindingAfterLong.lastReplyPreview?.length ?? 0) <= matterLimits.replyPreviewChars,
      'truncated preview must not exceed 100 chars',
    );
  },
);

test(
  'Resuming paused-by-human or needs-human delegation for an already-idle child immediately triggers reviewing & supervisor callback',
  { timeout: 45_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-resume-idle-'));
    const mock = createReactiveMockAdapter(dir);
    const supRec = mock.addSession('Resume Supervisor', { activity: 'idle' });
    const neverRanRec = mock.addSession('Fresh Idle Child', { activity: 'idle' });
    const midRec = mock.addSession('Mid Coordinator Child', { activity: 'idle' });

    const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
    const journal = new SendJournal(dir);
    const daemon = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 50 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);

    t.after(async () => {
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    const sessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => sessions.find((s) => s.nativeId === nativeId)!.id;
    const supId = byNative(supRec.nativeId);
    const neverRanId = byNative(neverRanRec.nativeId);
    const midId = byNative(midRec.nativeId);

    const matter = await matters.createMatter({ title: 'Resume Idle Matter' });
    const noWakeMatter = await matters.createMatter({
      title: 'Resume No-Wake Matter',
      policy: { autoWakeSupervisors: false },
    });
    await matters.assignSessionMatter(matter.id, {
      sessionId: supId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // 1. paused-by-human -> child finishes while paused -> PATCH status=active immediately enters reviewing & wakes supervisor
    const dispPaused = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: supId,
      agent: 'codex',
      cwd: dir,
      text: 'Implement feature P',
      goal: 'Deliver feature P',
      requestId: randomUUID(),
    });
    const childPausedId = dispPaused.receipt.sessionId!;
    const childPausedNative = dispPaused.receipt.nativeId;
    const delPausedId = dispPaused.delegation!.id;

    // Only explicit takeover pauses automatic review.
    await assert.rejects(() => matters.resumeDelegation(delPausedId), { status: 409 });
    await matters.takeoverDelegation(delPausedId);
    mock.setActivity(childPausedNative, 'idle');
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childPausedId)?.activity.state ===
        'idle',
    );
    await client.send(childPausedId, 'Human tweak on feature P', randomUUID());
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childPausedId)?.activity.state ===
        'running',
    );
    assert.equal(
      (await matters.mattersWorkspace()).delegations.find((d) => d.id === delPausedId)?.status,
      'paused-by-human',
    );

    // Child completes its turn while paused -> remains paused-by-human, supervisor stays quiet
    mock.setActivity(childPausedNative, 'idle', {
      assistantReply: 'Feature P finished after human tweak.',
    });
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childPausedId)?.activity.state ===
        'idle',
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(supRec.received.length, 0, 'paused child must not wake supervisor');

    const resumedPaused = await matters.resumeDelegation(delPausedId);
    assert.equal(resumedPaused.status, 'reviewing');
    assert.equal(resumedPaused.autoRounds, 1);
    assert.equal(resumedPaused.pendingCallback, true);
    assert.equal(resumedPaused.lastChildActivity, 'idle');

    await waitFor(() => supRec.received.length === 1);
    const parsedPaused = parseMatterCallbackEnvelope(supRec.received[0]);
    assert.equal(parsedPaused.isCallback, true);
    assert.equal(parsedPaused.items[0].delegationId, delPausedId);
    assert.match(supRec.received[0], /Feature P finished after human tweak/);

    await matters.updateDelegation(delPausedId, { status: 'completed' });
    mock.setActivity(supRec.nativeId, 'idle');

    // 2. needs-human (circuit breaker after child idle) -> PATCH status=active immediately enters reviewing & wakes supervisor
    const dispNeeds = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: supId,
      agent: 'codex',
      cwd: dir,
      text: 'Implement feature N',
      goal: 'Deliver feature N',
      maxAutoRounds: 1,
      requestId: randomUUID(),
    });
    const childNeedsNative = dispNeeds.receipt.nativeId;
    const delNeedsId = dispNeeds.delegation!.id;

    // Round 1 completes -> wakes supervisor
    mock.setActivity(childNeedsNative, 'idle', { assistantReply: 'Feature N attempt 1.' });
    await waitFor(() => supRec.received.length === 2);
    // Round 2 runs and finishes -> hits maxAutoRounds (1/1) -> needs-human with lastChildActivity='idle'
    mock.setActivity(childNeedsNative, 'running');
    mock.setActivity(supRec.nativeId, 'idle');
    mock.setActivity(childNeedsNative, 'idle', {
      assistantReply: 'Feature N attempt 2 ready for review.',
    });
    await waitFor(
      async () =>
        (await matters.mattersWorkspace()).delegations.find((d) => d.id === delNeedsId)?.status ===
        'needs-human',
    );

    // User clicks 「恢复托管」 via PATCH status=active + resetAutoRounds=true
    const resumedNeeds = await matters.updateDelegation(delNeedsId, {
      status: 'active',
      resetAutoRounds: true,
      escalation: null,
    });
    assert.equal(resumedNeeds.status, 'reviewing');
    assert.equal(resumedNeeds.autoRounds, 1);
    assert.equal(resumedNeeds.pendingCallback, true);
    assert.equal(resumedNeeds.lastChildActivity, 'idle');

    await waitFor(() => supRec.received.length === 3);
    const parsedNeeds = parseMatterCallbackEnvelope(supRec.received[2]);
    assert.equal(parsedNeeds.isCallback, true);
    assert.equal(parsedNeeds.items[0].delegationId, delNeedsId);
    assert.match(supRec.received[2], /Feature N attempt 2 ready for review/);

    await matters.updateDelegation(delNeedsId, { status: 'completed' });
    mock.setActivity(supRec.nativeId, 'idle');

    // 3. Running child resumed from paused-by-human stays active until it naturally finishes
    const dispRunning = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: supId,
      agent: 'codex',
      cwd: dir,
      text: 'Implement feature R',
      goal: 'Deliver feature R',
      requestId: randomUUID(),
    });
    const childRunningId = dispRunning.receipt.sessionId!;
    const childRunningNative = dispRunning.receipt.nativeId;
    const delRunningId = dispRunning.delegation!.id;

    await matters.takeoverDelegation(delRunningId);
    mock.setActivity(childRunningNative, 'idle');
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childRunningId)?.activity.state ===
        'idle',
    );
    await client.send(childRunningId, 'Human guidance while running', randomUUID());
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childRunningId)?.activity.state ===
        'running',
    );
    const resumedRunning = await matters.updateDelegation(delRunningId, {
      status: 'active',
      resetAutoRounds: true,
    });
    assert.equal(resumedRunning.status, 'active');
    assert.equal(resumedRunning.lastChildActivity, 'running');
    assert.equal(resumedRunning.pendingCallback, false);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      supRec.received.length,
      3,
      'still-running child must not prematurely wake supervisor',
    );

    mock.setActivity(childRunningNative, 'idle', { assistantReply: 'Feature R completed later.' });
    await waitFor(() => supRec.received.length === 4);
    assert.match(supRec.received[3], /Feature R completed later/);
    await matters.updateDelegation(delRunningId, { status: 'completed' });
    mock.setActivity(supRec.nativeId, 'idle');

    // 4. autoWakeSupervisors=false -> resuming already-idle child transitions to reviewing with pendingCallback=false
    const dispNoWake = await matters.dispatchMatterSession({
      matterId: noWakeMatter.id,
      supervisorSessionId: supId,
      agent: 'codex',
      cwd: dir,
      text: 'Manual review task',
      goal: 'Deliver manual review task',
      requestId: randomUUID(),
    });
    const childNoWakeId = dispNoWake.receipt.sessionId!;
    const childNoWakeNative = dispNoWake.receipt.nativeId;
    const delNoWakeId = dispNoWake.delegation!.id;
    await matters.takeoverDelegation(delNoWakeId);
    mock.setActivity(childNoWakeNative, 'idle');
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childNoWakeId)?.activity.state ===
        'idle',
    );
    await client.send(childNoWakeId, 'Human pause on no-wake task', randomUUID());
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childNoWakeId)?.activity.state ===
        'running',
    );
    mock.setActivity(childNoWakeNative, 'idle', { assistantReply: 'No-wake task done.' });
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === childNoWakeId)?.activity.state ===
        'idle',
    );
    const resumedNoWake = await matters.updateDelegation(delNoWakeId, {
      status: 'active',
      resetAutoRounds: true,
    });
    assert.equal(resumedNoWake.status, 'reviewing');
    assert.equal(resumedNoWake.pendingCallback, false);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(supRec.received.length, 4, 'autoWakeSupervisors=false must not wake supervisor');

    // 5. Guardrails: freshly created never-run delegation & middle-layer coordinator with open child stay active
    const delNeverRan = await matters.createDelegation({
      matterId: matter.id,
      supervisorSessionId: supId,
      childSessionId: neverRanId,
      goal: 'Empty unstarted task',
    });
    await matters.escalateDelegation(delNeverRan.id, { reason: 'Escalated before starting' });
    const resumedNeverRan = await matters.updateDelegation(delNeverRan.id, {
      status: 'active',
      resetAutoRounds: true,
    });
    assert.equal(resumedNeverRan.status, 'active');
    assert.equal(resumedNeverRan.pendingCallback, false);

    const delMid = await matters.createDelegation({
      matterId: matter.id,
      supervisorSessionId: supId,
      childSessionId: midId,
      goal: 'Mid coordinator with open child',
    });
    mock.setActivity(midRec.nativeId, 'running');
    mock.setActivity(midRec.nativeId, 'idle', { assistantReply: 'Mid waiting on grandchild.' });
    await waitFor(() => supRec.received.length === 5);
    await matters.escalateDelegation(delMid.id, { reason: 'Mid needs check' });
    // Dispatch an open grandchild under mid before resuming mid
    await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: midId,
      agent: 'codex',
      cwd: dir,
      text: 'Grandchild work',
      goal: 'Finish grandchild',
      requestId: randomUUID(),
    });
    const resumedMid = await matters.updateDelegation(delMid.id, {
      status: 'active',
      resetAutoRounds: true,
    });
    assert.equal(resumedMid.status, 'active');
    assert.equal(resumedMid.pendingCallback, false);
  },
);

test(
  'Coordinators tab, unread blue dot baseline & clearing, narrow-screen single-row top bar, and per-scope last-opened session memory with coordinator fallback',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-coordinators-tab-'));
    const mock = createReactiveMockAdapter(dir);
    const t0 = '2026-12-16T08:00:00.000Z';
    const t1 = '2026-12-16T08:10:00.000Z';
    const t2 = '2026-12-16T08:20:00.000Z';
    const t3 = '2026-12-16T08:30:00.000Z';

    const coordARec = mock.addSession('Alpha Main Coordinator', { updatedAt: t2 });
    const memberARec = mock.addSession('Alpha Worker Subtask', { updatedAt: t1 });
    const archivedCoordRec = mock.addSession('Alpha Archived Lead', { updatedAt: t3 });
    const coordBOldRec = mock.addSession('Beta Older Coordinator', { updatedAt: t0 });
    const coordBRecentRec = mock.addSession('Beta Active Coordinator', { updatedAt: t3 });
    const memberBRec = mock.addSession('Beta Worker Task', { updatedAt: t1 });
    const memberCOldRec = mock.addSession('Sandbox Old Task', { updatedAt: t0 });
    const memberCRecentRec = mock.addSession('Sandbox Recent Task', { updatedAt: t2 });
    const archivedMatterCoordRec = mock.addSession('Archived Matter Lead', { updatedAt: t3 });
    const standaloneRec = mock.addSession('Standalone Ad-hoc Chat', { updatedAt: t1 });

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const matterA = await matters.createMatter({ title: 'AI Pier Core Platform Very Long Title' });
    const matterB = await matters.createMatter({ title: 'Release Ops' });
    const matterC = await matters.createMatter({ title: 'Member Only Sandbox' });
    const matterD = await matters.createMatter({ title: 'Empty Workspace' });
    const archivedMatter = await matters.createMatter({ title: 'Legacy Archived Matter' });

    const allSessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => allSessions.find((s) => s.nativeId === nativeId)!.id;
    const coordAId = byNative(coordARec.nativeId);
    const memberAId = byNative(memberARec.nativeId);
    const archivedCoordId = byNative(archivedCoordRec.nativeId);
    const coordBOldId = byNative(coordBOldRec.nativeId);
    const coordBRecentId = byNative(coordBRecentRec.nativeId);
    const memberBId = byNative(memberBRec.nativeId);
    const memberCOldId = byNative(memberCOldRec.nativeId);
    const memberCRecentId = byNative(memberCRecentRec.nativeId);
    const archivedMatterCoordId = byNative(archivedMatterCoordRec.nativeId);
    const standaloneId = byNative(standaloneRec.nativeId);

    await matters.assignSessionMatter(matterA.id, {
      sessionId: coordAId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterA.id, {
      sessionId: memberAId,
      role: 'member',
      contextMode: 'organize',
    });
    await matters.assignSessionMatter(matterA.id, {
      sessionId: archivedCoordId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.updateMatterSessionIndex(archivedCoordId, { workState: 'archived' });

    await matters.assignSessionMatter(matterB.id, {
      sessionId: coordBOldId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterB.id, {
      sessionId: coordBRecentId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterB.id, {
      sessionId: memberBId,
      role: 'member',
      contextMode: 'organize',
    });

    await matters.assignSessionMatter(matterC.id, {
      sessionId: memberCOldId,
      role: 'member',
      contextMode: 'organize',
    });
    await matters.assignSessionMatter(matterC.id, {
      sessionId: memberCRecentId,
      role: 'member',
      contextMode: 'organize',
    });

    await matters.assignSessionMatter(archivedMatter.id, {
      sessionId: archivedMatterCoordId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.updateMatter(archivedMatter.id, { status: 'archived' });

    // Pre-existing coordinator reply BEFORE first page load (must initialize read baseline with 0 false blue dots!)
    mock.setActivity(coordARec.nativeId, 'running');
    mock.setActivity(coordARec.nativeId, 'idle', {
      assistantReply: 'Historical baseline summary from before upgrade.',
    });
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return Boolean(ws.bindings.find((b) => b.sessionId === coordAId)?.lastReplyAt);
    });

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    // Bare test server runs without DeviceHub; satisfy /api/devices probe so consoleErrors stays strictly empty.
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');

    // 1. Baseline anti-false-positive: pre-existing coordinator reply must NOT light up blue dot on initial upgrade
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      await page.getByTestId('matter-coordinators-dot').count(),
      0,
      'Pre-existing coordinators must initialize read baseline without false blue dots',
    );

    // 2. Top bar single-row compact geometry on desktop (300px sidebar) and mobile (390x844)
    const assertSingleRowTopBar = async (label: string) => {
      const geom = await page.getByTestId('matter-scope-bar').evaluate((el) => {
        const standalone = el.querySelector<HTMLElement>('[data-testid="matter-scope-standalone"]');
        const coords = el.querySelector<HTMLElement>('[data-testid="matter-scope-coordinators"]');
        const picker = el.querySelector<HTMLElement>('[data-testid="matter-picker-btn"]');
        const add = el.querySelector<HTMLElement>('[data-testid="create-matter-btn"]');
        const r = el.getBoundingClientRect();
        const rs = standalone?.getBoundingClientRect();
        const rc = coords?.getBoundingClientRect();
        const rp = picker?.getBoundingClientRect();
        const ra = add?.getBoundingClientRect();
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          height: r.height,
          orderOk:
            !!rs &&
            !!rc &&
            !!rp &&
            !!ra &&
            rs.right <= rc.left + 1 &&
            rc.right <= rp.left + 1 &&
            rp.right <= ra.left + 1,
          sameRow:
            !!rs &&
            !!rc &&
            !!rp &&
            !!ra &&
            Math.abs(rs.top - rc.top) <= 2 &&
            Math.abs(rc.top - rp.top) <= 2 &&
            Math.abs(rp.top - ra.top) <= 2,
          noWrapText: !!rs && !!rc && rs.height <= 34 && rc.height <= 34,
        };
      });
      assert.ok(
        geom.scrollWidth <= geom.clientWidth,
        `${label}: scope bar overflow (${geom.scrollWidth} > ${geom.clientWidth})`,
      );
      assert.ok(geom.height <= 46, `${label}: scope bar height too tall (${geom.height})`);
      assert.ok(geom.sameRow && geom.orderOk && geom.noWrapText, `${label}: not single-row`);
    };
    await assertSingleRowTopBar('desktop-1440');

    // 3. Switch matter auto-memory & fallback:
    //    In Matter A select memberA1 -> switch to never-opened Matter B (lands on coordBRecent!) -> switch back to Matter A (restores memberA1!)
    const pickerBtn = page.getByTestId('matter-picker-btn');
    await pickerBtn.click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterA.id}"]`)
      .click();
    await page.locator(`[data-session-id="${memberAId}"]`).click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Alpha Worker Subtask',
    );

    // Switch A -> B (never opened before): right pane must automatically switch to coordBRecent (most recently active coordinator)
    await pickerBtn.click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterB.id}"]`)
      .click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Beta Active Coordinator',
    );

    // Switch B -> A: right pane must automatically restore Alpha Worker Subtask
    await pickerBtn.click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterA.id}"]`)
      .click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Alpha Worker Subtask',
    );

    // Switch A -> C (no coordinator): right pane falls back to most recent unarchived member (Sandbox Recent Task)
    await pickerBtn.click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterC.id}"]`)
      .click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Sandbox Recent Task',
    );

    // Switch C -> D (completely empty matter): keeps current thread cleanly without error
    await pickerBtn.click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterD.id}"]`)
      .click();
    await waitFor(
      async () => (await pickerBtn.getAttribute('data-active-matter-id')) === matterD.id,
    );
    assert.ok(
      (await page.locator('[data-testid="thread-title"]').textContent())?.includes(
        'Sandbox Recent Task',
      ),
    );

    // Return to Matter A (auto-restores Alpha Worker Subtask so coordBRecent is NOT currently selected)
    await pickerBtn.click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterA.id}"]`)
      .click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Alpha Worker Subtask',
    );

    // 4. Member completion must NOT light blue dot on「主控」button
    mock.setActivity(memberBRec.nativeId, 'running');
    mock.setActivity(memberBRec.nativeId, 'idle', {
      assistantReply: 'Worker finished quietly without alerting leads tab.',
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      await page.getByTestId('matter-coordinators-dot').count(),
      0,
      'Member reply must not trigger blue dot on coordinators button',
    );

    // 5. Coordinator running -> green dot; coordinator new reply -> blue dot -> click「主控」shows list & 1-line preview -> click row clears blue dot!
    mock.setActivity(coordBRecentRec.nativeId, 'running');
    await waitFor(
      async () =>
        (await page.getByTestId('matter-coordinators-dot').getAttribute('data-tone')) === 'live',
    );

    await new Promise((r) => setTimeout(r, 20));
    mock.setActivity(coordBRecentRec.nativeId, 'idle', {
      assistantReply: '**发布检查通过**：所有回归单测绿灯，可随时切流上线。',
    });
    await waitFor(
      async () =>
        (await page.getByTestId('matter-coordinators-dot').getAttribute('data-tone')) === 'unread',
    );

    // Open「主控」tab
    await page.getByTestId('matter-scope-coordinators').click();
    const coordList = page.getByTestId('matter-coordinators-list');
    await coordList.waitFor();

    // Inactive matter dropdown resets to neutral「事项 (N)」without stale matter title or active border
    await waitFor(async () => {
      const state = await pickerBtn.evaluate((el) => {
        const standalone = document.querySelector<HTMLElement>(
          '[data-testid="matter-scope-standalone"]',
        );
        return {
          activeMatterId: el.getAttribute('data-active-matter-id'),
          isActive: el.classList.contains('is-active'),
          label: el.querySelector('.matter-scope-dropdown-label')?.textContent?.trim() ?? '',
          borderColor: getComputedStyle(el).borderTopColor,
          standaloneBorderColor: standalone ? getComputedStyle(standalone).borderTopColor : '',
        };
      });
      return (
        state.activeMatterId === '' &&
        !state.isActive &&
        state.label === '事项 (4)' &&
        state.borderColor === state.standaloneBorderColor
      );
    });

    // Excluded items: archived coordinator, archived matter's coordinator, members, standalone
    assert.equal(await page.locator(`[data-session-id="${archivedCoordId}"]`).count(), 0);
    assert.equal(await page.locator(`[data-session-id="${archivedMatterCoordId}"]`).count(), 0);
    assert.equal(await page.locator(`[data-session-id="${memberAId}"]`).count(), 0);
    assert.equal(await page.locator(`[data-session-id="${standaloneId}"]`).count(), 0);

    // Coordinators are grouped by root Matter in stable fixed order (createdAt ASC):
    // Matter A stays first and Matter B stays second even when Matter B receives an unread reply!
    const coordGroups = coordList.getByTestId('matter-coord-group');
    assert.equal(await coordGroups.count(), 2, 'Expected 2 Matter groups in Leads tab');
    const firstGroup = coordGroups.nth(0);
    const secondGroup = coordGroups.nth(1);
    assert.equal(await firstGroup.getAttribute('data-matter-id'), matterA.id);
    assert.equal(await secondGroup.getAttribute('data-matter-id'), matterB.id);
    await secondGroup
      .getByTestId('matter-coord-group-header')
      .filter({ hasText: 'Release Ops' })
      .waitFor();

    const matterBCoordIdsInOrder = await secondGroup
      .locator('[data-testid="session-row"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-session-id')));
    assert.equal(
      matterBCoordIdsInOrder[0],
      coordBRecentId,
      'Unread coordinator must sort first inside its Matter group',
    );
    assert.equal(await coordList.locator('[data-testid="session-row"]').count(), 3);

    const unreadItem = secondGroup.locator('li.session-item[data-coord-unread="true"]');
    assert.equal(await unreadItem.count(), 1);
    await unreadItem
      .locator('.row-subtitle', { hasText: '发布检查通过：所有回归单测绿灯，可随时切流上线。' })
      .waitFor();

    // Collapsing and re-expanding a Matter group hides/restores its coordinators cleanly
    await secondGroup.getByTestId('matter-coord-group-header').click();
    assert.equal(await secondGroup.locator('[data-testid="session-row"]').count(), 0);
    await secondGroup.getByTestId('matter-coord-group-header').click();
    assert.equal(await secondGroup.locator('[data-testid="session-row"]').count(), 2);

    // Click unread coordinator -> switches right conversation, stays in「主控」tab, and immediately clears blue dot!
    await page.locator(`[data-session-id="${coordBRecentId}"]`).click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Beta Active Coordinator',
    );
    await waitFor(async () => (await page.getByTestId('matter-coordinators-dot').count()) === 0);
    assert.equal(await coordList.locator('li.session-item[data-coord-unread="true"]').count(), 0);
    assert.equal(
      await page.getByTestId('matter-scope-coordinators').getAttribute('aria-pressed'),
      'true',
      'Clicking a coordinator inside Leads tab must stay in Leads tab',
    );

    // 6. Hidden-tab viewing guard: active coordinator reply while tab is hidden lights blue dot, then clears on visibilitychange -> visible
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
    });
    await new Promise((r) => setTimeout(r, 20));
    mock.setActivity(coordBRecentRec.nativeId, 'running');
    mock.setActivity(coordBRecentRec.nativeId, 'idle', {
      assistantReply: '后台补充回复：已确认监控指标平稳。',
    });
    await waitFor(
      async () =>
        (await page.getByTestId('matter-coordinators-dot').getAttribute('data-tone')) === 'unread',
    );
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(async () => (await page.getByTestId('matter-coordinators-dot').count()) === 0);

    // 7. Remembered session archived -> switching back to Matter A falls back to Matter A's active coordinator
    const archivedWorkspaceSynced = page.waitForResponse(async (res) => {
      if (!res.url().includes('/api/matters/workspace') || res.status() !== 200) return false;
      const body = (await res.json()) as {
        bindings?: Array<{ sessionId: string; workState?: string }>;
      };
      return (
        body.bindings?.some((b) => b.sessionId === memberAId && b.workState === 'archived') ?? false
      );
    });
    await matters.updateMatterSessionIndex(memberAId, { workState: 'archived' });
    await archivedWorkspaceSynced;
    await pickerBtn.click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterA.id}"]`)
      .click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Alpha Main Coordinator',
    );
    await page.getByTestId('matter-scope-coordinators').click();
    await coordList.waitFor();

    // 8. Attention priority: waiting-approval coordinator turns dot orange and sorts first inside its Matter group (without jumping Matter group order)
    mock.setActivity(coordBOldRec.nativeId, 'waiting-approval');
    await waitFor(
      async () =>
        (await page.getByTestId('matter-coordinators-dot').getAttribute('data-tone')) === 'alert',
    );
    await waitFor(async () => {
      const firstIdInMatterB = await coordList
        .locator(`[data-testid="matter-coord-group"][data-matter-id="${matterB.id}"]`)
        .locator('[data-testid="session-row"]')
        .first()
        .getAttribute('data-session-id');
      return firstIdInMatterB === coordBOldId;
    });

    // 9. Mobile viewport (390x844) single-row top bar check (the session list is the mobile root)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await openMobileSessionList(page);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await assertSingleRowTopBar('mobile-390');

    // Persistence verified across reload (stays in __coordinators__ scope)
    assert.equal(
      await page.getByTestId('matter-scope-coordinators').getAttribute('aria-pressed'),
      'true',
    );

    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);

test(
  'Zero-friction Matters bootstrap: POST /api/matters/bootstrap, pier matter start CLI, MCP matter_bootstrap, rollback & validation',
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-bootstrap-'));
    const mock = createReactiveMockAdapter(dir);
    const desktopMock = createReactiveMockAdapter(dir);
    const desktopAdapter: Adapter = {
      ...desktopMock.adapter,
      agent: 'desktop-cli',
      supportsPierMcp: false,
    };
    const origCreate = mock.adapter.create!;
    let failNextCreate = false;
    const codexAdapter: Adapter = {
      ...mock.adapter,
      create: async (cwd, text, images, settings) => {
        if (failNextCreate) {
          failNextCreate = false;
          throw new PierError('create_failed', 'Simulated launch failure', 500);
        }
        return origCreate(cwd, text, images, settings);
      },
    };

    const existingA = mock.addSession('Standalone Discussion A', { activity: 'idle' });
    const existingB = mock.addSession('Standalone Discussion B', { activity: 'idle' });
    const existingC = mock.addSession('Standalone Discussion C', { activity: 'idle' });

    const service = new PierService(
      [
        { adapter: codexAdapter, source: dir, label: 'Codex' },
        { adapter: desktopAdapter, source: join(dir, 'desktop'), label: 'Desktop CLI' },
      ],
      () => true,
    );
    const journal = new SendJournal(dir);
    const daemon = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(base).port;
    const env = { ...process.env, HOME: dir, PIER_STATE_DIR: dir, PIER_PORT: port };

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'mcp'],
      env: { PIER_STATE_DIR: dir, PIER_PORT: port },
      stderr: 'pipe',
    });
    const mcp = new Client({ name: 'matters-bootstrap-mcp', version: '1' });
    t.after(async () => {
      await mcp.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });
    await mcp.connect(transport);
    await execFileAsync(
      process.execPath,
      [cliEntry, 'plugin', 'add', fileURLToPath(new URL('../plugins/matters/', import.meta.url))],
      { env },
    );

    const listed = (await client.list()).sessions;
    const byNative = (nativeId: string) => listed.find((s) => s.nativeId === nativeId)!.id;
    const sessionAId = byNative(existingA.nativeId);
    const sessionBId = byNative(existingB.nativeId);
    const sessionCId = byNative(existingC.nativeId);

    // 1. Mode A via HTTP: promote existing session in-place + seed default 'context' shared memory
    const modeA = await matters.bootstrapMatter({
      title: 'HTTP Mode A Matter',
      summary: 'Promoted in place',
      coordinatorSessionId: sessionAId,
      initialMemory: { content: 'Main repo path and design boundaries.' },
    });
    assert.equal(modeA.matter.title, 'HTTP Mode A Matter');
    assert.equal(modeA.coordinatorSessionId, sessionAId);
    assert.equal(modeA.binding?.role, 'coordinator');
    assert.equal(modeA.binding?.contextMode, 'collaborate');
    assert.equal(modeA.memory?.key, 'context');
    assert.equal(modeA.memory?.content, 'Main repo path and design boundaries.');

    // Next reply to promoted session gets one-time <pier-matter> with role=coordinator and memory_keys=context
    await client.send(sessionAId, '请帮我拆分首批子任务', randomUUID());
    const introMsg = existingA.received.at(-1)!;
    assert.match(introMsg, /<pier-matter>/);
    assert.match(introMsg, /role=coordinator/);
    assert.match(introMsg, /memory_keys=context/);
    mock.setActivity(existingA.nativeId, 'idle', { assistantReply: '已拆分首批子任务' });
    await waitFor(
      async () =>
        (await client.list()).sessions.find((s) => s.id === sessionAId)?.activity.state === 'idle',
    );
    await client.send(sessionAId, '第二轮正常跟进', randomUUID());
    assert.equal(existingA.received.at(-1), '第二轮正常跟进');

    // 2. Mode B via HTTP: create child Matter + seed memory + launch fresh coordinator with auto pierMcp & settings
    const modeB = await matters.bootstrapMatter({
      title: 'HTTP Mode B Launch',
      parentId: modeA.matter.id,
      prompt: 'Audit API latency and dispatch optimization tracks',
      agent: 'codex',
      cwd: dir,
      permissionMode: 'review',
      provider: 'gateway',
      initialMemory: { key: 'goals', title: 'Performance Goals', content: 'p95 < 120ms' },
      requestId: randomUUID(),
    });
    assert.equal(modeB.matter.parentId, modeA.matter.id);
    assert.ok(modeB.coordinatorSessionId);
    assert.equal(modeB.binding?.role, 'coordinator');
    assert.equal(modeB.binding?.contextMode, 'collaborate');
    assert.equal(modeB.memory?.key, 'goals');
    const modeBNative = modeB.receipt!.nativeId;
    assert.deepEqual(mock.creations.get(modeBNative), {
      provider: 'gateway',
      permissionMode: 'review',
    });
    const modeBTurn1 = mock.sessions.get(modeBNative)!.received[0];
    assert.match(modeBTurn1, /<pier-matter>/);
    assert.match(modeBTurn1, /role=coordinator/);
    assert.match(modeBTurn1, /memory_keys=context, goals/);

    // 3. Mode B on desktop runtime with supportsPierMcp=false succeeds cleanly without forcing pierMcp
    const modeBDesktop = await matters.bootstrapMatter({
      title: 'Desktop Runtime Matter',
      prompt: 'Coordinate desktop workflow',
      agent: 'desktop-cli',
      cwd: dir,
      requestId: randomUUID(),
    });
    assert.ok(modeBDesktop.coordinatorSessionId);
    assert.equal(modeBDesktop.binding?.role, 'coordinator');

    // 4. Empty mode (neither coordinatorSessionId nor prompt) creates matter + optional memory only
    const emptyRes = await matters.bootstrapMatter({
      title: 'Empty Shell Matter',
      initialMemory: { content: 'Initial notes only.' },
    });
    assert.equal(emptyRes.coordinatorSessionId, undefined);
    assert.equal(emptyRes.binding, undefined);
    assert.equal(emptyRes.memory?.key, 'context');

    // 5. Rollback safety: if createSession fails, the newly created Matter must be cleaned up (0 orphans)
    const countBeforeFail = (await matters.listMatters()).length;
    failNextCreate = true;
    await assert.rejects(
      () =>
        matters.bootstrapMatter({
          title: 'Should Roll Back',
          prompt: 'Trigger create failure',
          agent: 'codex',
          cwd: dir,
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 500,
    );
    assert.equal((await matters.listMatters()).length, countBeforeFail);

    // 6. Invalid input validation (zero orphan matters created)
    const invalidBodies: Array<{ body: Record<string, unknown>; status: number }> = [
      { body: { title: '   ' }, status: 400 },
      {
        body: {
          title: 'Mutual Exclusion',
          coordinatorSessionId: sessionBId,
          prompt: 'Both provided',
          cwd: dir,
        },
        status: 400,
      },
      { body: { title: 'Blank Prompt', prompt: '   ', cwd: dir }, status: 400 },
      { body: { title: 'Missing Cwd', prompt: 'Need cwd', agent: 'codex' }, status: 400 },
      {
        body: { title: 'Launch Opts Without Prompt', agent: 'codex', cwd: dir },
        status: 400,
      },
      {
        body: {
          title: 'Missing Session',
          coordinatorSessionId: 'codex.000000000000000000000000.nope',
        },
        status: 404,
      },
      {
        body: {
          title: 'Bad Memory Key',
          initialMemory: { key: 'INVALID KEY!', content: 'bad' },
        },
        status: 400,
      },
    ];
    for (const { body, status } of invalidBodies) {
      await assert.rejects(
        () => matters.bootstrapMatter(body as never),
        (err: unknown) => err instanceof PierClientError && err.status === status,
        `Expected status ${status} for invalid body ${JSON.stringify(body)}`,
      );
    }
    assert.equal(
      (await matters.listMatters()).length,
      countBeforeFail,
      'Invalid bootstrap requests must never leave orphan matters',
    );

    // 7. MCP matter_bootstrap: Mode A (in-place promote) + Mode B (fresh coordinator)
    const callMcp = async (name: string, args: Record<string, unknown>) =>
      CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
    const mcpPromote = await callMcp('matter_bootstrap', {
      title: 'MCP Bootstrapped Matter',
      coordinatorSessionId: sessionBId,
      initialMemory: { content: 'Seeded via MCP matter_bootstrap.' },
    });
    assert.equal(mcpPromote.isError, undefined);
    assert.equal(mcpPromote.structuredContent?.coordinatorSessionId, sessionBId);
    assert.equal(
      (mcpPromote.structuredContent?.binding as { role?: string } | undefined)?.role,
      'coordinator',
    );
    assert.equal(
      (mcpPromote.structuredContent?.memory as { key?: string } | undefined)?.key,
      'context',
    );

    const mcpLaunch = await callMcp('matter_bootstrap', {
      title: 'MCP Fresh Lead Matter',
      prompt: 'Launch fresh coordinator from MCP',
      cwd: dir,
      initialMemory: { key: 'scope', content: 'MCP launch scope' },
    });
    assert.equal(mcpLaunch.isError, undefined);
    assert.ok(mcpLaunch.structuredContent?.coordinatorSessionId);
    assert.equal(
      (mcpLaunch.structuredContent?.memory as { key?: string } | undefined)?.key,
      'scope',
    );

    // 8. CLI pier matter start: Mode A (--session + --memory), Mode B (--prompt + --memory-key), & conflict guard
    const cliPromote = await execFileAsync(
      process.execPath,
      [
        cliEntry,
        'matter',
        'start',
        'CLI Promoted Matter',
        '--summary',
        'Bootstrapped from CLI',
        '--session',
        sessionCId,
        '--memory',
        'Repo boundaries from CLI',
      ],
      { env },
    );
    const cliPromoteJson = JSON.parse(cliPromote.stdout) as {
      matter: { id: string; title: string };
      coordinatorSessionId: string;
      binding: { role: string; contextMode: string };
      memory: { key: string; content: string };
    };
    assert.equal(cliPromoteJson.matter.title, 'CLI Promoted Matter');
    assert.equal(cliPromoteJson.coordinatorSessionId, sessionCId);
    assert.equal(cliPromoteJson.binding.role, 'coordinator');
    assert.equal(cliPromoteJson.binding.contextMode, 'collaborate');
    assert.equal(cliPromoteJson.memory.key, 'context');

    const cliLaunch = await execFileAsync(
      process.execPath,
      [
        cliEntry,
        'matter',
        'start',
        'CLI Launched Matter',
        '--parent',
        cliPromoteJson.matter.id,
        '--prompt',
        'Plan and split CLI workstreams',
        '--agent',
        'codex',
        '--cwd',
        dir,
        '--permission-mode',
        'review',
        '--memory-key',
        'plan',
        '--memory',
        'Track 1 + Track 2',
      ],
      { env },
    );
    const cliLaunchJson = JSON.parse(cliLaunch.stdout) as {
      matter: { parentId: string };
      coordinatorSessionId: string;
      binding: { role: string; contextMode: string };
      memory: { key: string };
    };
    assert.equal(cliLaunchJson.matter.parentId, cliPromoteJson.matter.id);
    assert.ok(cliLaunchJson.coordinatorSessionId);
    assert.equal(cliLaunchJson.binding.role, 'coordinator');
    assert.equal(cliLaunchJson.memory.key, 'plan');

    // CLI invalid combinations rejected cleanly
    await assert.rejects(() =>
      execFileAsync(
        process.execPath,
        [
          cliEntry,
          'matter',
          'start',
          'Conflict',
          '--session',
          sessionCId,
          '--prompt',
          'Cannot combine both',
        ],
        { env },
      ),
    );
    await assert.rejects(() =>
      execFileAsync(
        process.execPath,
        [cliEntry, 'matter', 'start', 'Missing Memory', '--memory-key', 'context'],
        { env },
      ),
    );
  },
);

test(
  'Web UI zero-friction bootstrap & upgraded ThreadTopEscalations decision cards (1440px desktop + 390px mobile, light & dark)',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-bootstrap-ui-'));
    const mock = createReactiveMockAdapter(dir);
    const standalone1 = mock.addSession('Standalone Kickoff Chat', {
      updatedAt: '2026-12-16T09:10:00.000Z',
    });
    const standalone2 = mock.addSession('Ad-hoc Context Menu Chat', {
      updatedAt: '2026-12-16T09:05:00.000Z',
    });
    const escChild = mock.addSession('Release Gate Child Worker', {
      updatedAt: '2026-12-16T09:00:00.000Z',
    });
    const mdChild = mock.addSession('**Markdown Gate** `v2` Worker', {
      updatedAt: '2026-12-16T08:50:00.000Z',
    });

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const allSessions = (await client.list()).sessions;
    const byNative = (nativeId: string) => allSessions.find((s) => s.nativeId === nativeId)!.id;
    const standalone1Id = byNative(standalone1.nativeId);
    const standalone2Id = byNative(standalone2.nativeId);
    const escChildId = byNative(escChild.nativeId);
    const mdChildId = byNative(mdChild.nativeId);

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const assertNoHorizontalOverflow = async (label: string, selector = 'body') => {
      const metrics = await page.evaluate((sel) => {
        const doc = document.documentElement;
        const target = document.querySelector<HTMLElement>(sel);
        return {
          docOverflow: doc.scrollWidth - doc.clientWidth,
          elOverflow: target ? target.scrollWidth - target.clientWidth : 0,
        };
      }, selector);
      assert.ok(
        metrics.docOverflow <= 1,
        `${label}: document horizontal overflow (${metrics.docOverflow}px)`,
      );
      assert.ok(
        metrics.elOverflow <= 1,
        `${label}: ${selector} horizontal overflow (${metrics.elOverflow}px)`,
      );
    };

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector(`[data-session-id="${standalone1Id}"]`);

    // 1. Action B with ZERO existing matters: standalone ⋯ menu offers「以此会话为主控新建事项」
    const row1 = page.locator('.session-item', { hasText: 'Standalone Kickoff Chat' });
    await row1.hover();
    await row1.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-start-matter-coordinator').click();

    const promoteModal = page.getByTestId('matter-promote-modal');
    await promoteModal.waitFor();
    const promoteInput = promoteModal.getByTestId('matter-promote-title');
    assert.equal(await promoteInput.inputValue(), 'Standalone Kickoff Chat');
    await assertNoHorizontalOverflow(
      'promote-modal-desktop-light',
      '[data-testid="matter-promote-modal"]',
    );

    // Press Enter to complete 1-second in-place promotion & switch into the new Matter view!
    await promoteInput.press('Enter');
    await waitFor(async () => (await page.getByTestId('matter-promote-modal').count()) === 0);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await page
      .locator('[data-testid="matter-focus-head"]', { hasText: 'Standalone Kickoff Chat' })
      .waitFor();
    await page
      .locator('[data-testid="matter-tree"] .sidebar-plugin-pill', { hasText: '主控' })
      .waitFor();
    await page
      .locator('[data-testid="thread-matter-badge"]', { hasText: 'Standalone Kickoff Chat' })
      .waitFor();

    const wsAfterPromote1 = await matters.mattersWorkspace();
    const promotedBinding1 = wsAfterPromote1.bindings.find((b) => b.sessionId === standalone1Id);
    assert.equal(promotedBinding1?.role, 'coordinator');
    assert.equal(promotedBinding1?.contextMode, 'collaborate');

    // 2. Action B via right-click context menu on second standalone session (with custom renamed title)
    await page.getByTestId('matter-scope-standalone').click();
    const row2Btn = page.locator(`[data-session-id="${standalone2Id}"]`);
    await row2Btn.waitFor();
    await row2Btn.click({ button: 'right' });
    await page.getByTestId('session-menu-item-start-matter-coordinator').click();
    await promoteModal.waitFor();
    await promoteInput.fill('Context Menu Matter');
    await promoteModal.getByTestId('matter-promote-submit').click();
    await waitFor(async () => (await page.getByTestId('matter-promote-modal').count()) === 0);
    await page
      .locator('[data-testid="matter-focus-head"]', { hasText: 'Context Menu Matter' })
      .waitFor();

    // 3. Action A: New Matter drawer one-step Coordinator launch (auto-inherits current agent & cwd)
    await page.getByTestId('create-matter-btn').click();
    const drawer = page.getByTestId('matter-drawer');
    await drawer.waitFor();
    await drawer.getByTestId('matter-create-title').fill('One-Step Launch Matter');
    await drawer.getByTestId('matter-create-summary').fill('Launched directly from modal');
    assert.equal(await drawer.getByTestId('matter-bootstrap-env').count(), 0);
    assert.equal(await drawer.getByTestId('matter-bootstrap-prompt').count(), 0);
    assert.equal(await drawer.getByTestId('matter-create-advanced').getAttribute('open'), null);
    assert.match(
      (await drawer.getByTestId('matter-create-submit').textContent()) ?? '',
      /创建事项/,
    );

    await drawer.getByTestId('matter-bootstrap-launch-toggle').check();
    const promptBox = drawer.getByTestId('matter-bootstrap-prompt');
    await promptBox.fill('拆解三条并行线并立即开始推进验收');
    await drawer.getByTestId('matter-bootstrap-env').waitFor();
    assert.equal(await readPierSelectValue(drawer.getByTestId('matter-bootstrap-agent')), 'codex');
    assert.equal(await drawer.getByTestId('matter-bootstrap-cwd').inputValue(), dir);
    assert.match(
      (await drawer.getByTestId('matter-create-submit').textContent()) ?? '',
      /创建并启动主控/,
    );
    await assertNoHorizontalOverflow(
      'create-drawer-desktop-light',
      '[data-testid="matter-drawer"]',
    );

    // Press Enter in prompt box to bootstrap + focus new Matter & new Coordinator session!
    await promptBox.press('Enter');
    await waitFor(async () => (await page.getByTestId('matter-drawer').count()) === 0);
    await page
      .locator('[data-testid="matter-focus-head"]', { hasText: 'One-Step Launch Matter' })
      .waitFor();
    await page
      .locator('[data-testid="thread-matter-badge"]', { hasText: 'One-Step Launch Matter' })
      .waitFor();

    const wsAfterLaunch = await matters.mattersWorkspace();
    const launchedMatter = wsAfterLaunch.matters.find((m) => m.title === 'One-Step Launch Matter')!;
    const launchedBinding = wsAfterLaunch.bindings.find(
      (b) => b.matterId === launchedMatter.id && b.role === 'coordinator',
    )!;
    assert.ok(launchedBinding, 'Launched coordinator binding must exist');
    assert.equal(launchedBinding.contextMode, 'collaborate');
    const launchedSession = (await client.list()).sessions.find(
      (s) => s.id === launchedBinding.sessionId,
    )!;
    assert.match(mock.sessions.get(launchedSession.nativeId)!.received[0], /<pier-matter>/);
    // The mock adapter starts newly created sessions in `running` without steer/queue capabilities;
    // settle its initial bootstrap turn so subsequent escalation resolves target an idle supervisor.
    mock.setActivity(launchedSession.nativeId, 'idle');

    // 4. Upgraded ThreadTopEscalations: long multi-line reason with long URL + 3 Chinese decision options
    // Reason carries raw inline Markdown (bold + backticks) that thread.top must clean (U19).
    const longReason = [
      '本次发布前联调发现两个网关兼容差异，需要确认 **上线策略**：',
      '1）旧版客户端仍在请求 `/v1/legacy/sync` 接口，完整回放日志见 https://example.com/releases/v0.11/verification/long-report-path/gateway-compatibility-diff-summary-20261216.html',
      '2）移动端 390px 弱网环境下如果直接移除旧接口，存量客户端会出现 404 重试风暴；',
      '3）保留兼容路由 1 个小版本仅增加约 40 行适配代码，零核心耦合且可在下个窗口平滑下线；',
      '4）请从下方三个方案中选择拍板，确认后子会话将立即按选定方案完成收尾并补齐回归测试。',
    ].join('\n');
    const chineseOptions = [
      '方案一：保留旧版兼容路由一个版本，并补充灰度告警与迁移日志',
      '方案二：直接切换新协议接口，并在发布说明中标注强制升级要求',
      '方案三：暂缓本次切流，先补全压测基线与移动端弱网回放再拍板',
    ];
    await matters.assignSessionMatter(launchedMatter.id, {
      sessionId: escChildId,
      role: 'member',
      contextMode: 'collaborate',
    });
    const escDel = await matters.createDelegation({
      matterId: launchedMatter.id,
      supervisorSessionId: launchedBinding.sessionId,
      childSessionId: escChildId,
      goal: '确认网关兼容层切换策略并完成最终回归',
    });
    await matters.escalateDelegation(escDel.id, {
      reason: longReason,
      options: chineseOptions,
      toHuman: true,
    });

    const escCard = page.locator(
      `[data-testid="thread-escalation-card"][data-delegation-id="${escDel.id}"]`,
    );
    await escCard.waitFor();

    // Decision box heading & full-width cards with accessible names matching option text exactly
    await escCard.getByText('请选择处理方案', { exact: true }).waitFor();
    await escCard.getByText('点击选项直接拍板并恢复托管', { exact: true }).waitFor();
    for (const opt of chineseOptions) {
      await escCard.getByRole('button', { name: opt, exact: true }).waitFor();
    }

    // Visual hierarchy: with options present, 标为已完成 is demoted from .is-primary and「其他操作」is shown
    await escCard.getByText('其他操作', { exact: true }).waitFor();
    const completeBtnClass =
      (await escCard.getByTestId('escalation-complete-btn').getAttribute('class')) ?? '';
    assert.ok(
      !completeBtnClass.includes('is-primary'),
      'Mark Completed must not use .is-primary when decision options are present',
    );

    // Long reason is clamped by default & zero bottom clipping on desktop 1440px (light + dark)
    const reasonEl = escCard.getByTestId('escalation-reason');
    assert.match((await reasonEl.getAttribute('class')) ?? '', /\bis-clamped\b/);
    const reasonText = (await reasonEl.textContent()) ?? '';
    assert.doesNotMatch(reasonText, /\*\*|`/, 'thread.top reason must not leak raw Markdown');
    assert.match(reasonText, /需要确认 上线策略：\n1）旧版客户端仍在请求 \/v1\/legacy\/sync 接口/);
    // Collapse toggle exposes the distinct full label while expanded (not a duplicate bare「收起」)
    await escCard
      .getByTestId('escalation-collapse-btn')
      .getByText('收起卡片', { exact: true })
      .waitFor();
    const assertEscalationNotClipped = async (label: string, allowScroll = false) => {
      const strip = page.getByTestId('thread-escalation-strip');
      if (allowScroll) {
        await strip.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
      }
      const stripBox = await strip.boundingBox();
      const cancelBox = await escCard.getByTestId('escalation-cancel-btn').boundingBox();
      const lastOptBox = await escCard.getByTestId('escalation-option-btn').last().boundingBox();
      assert.ok(stripBox && cancelBox && lastOptBox, `${label}: missing bounding boxes`);
      const stripBottom = stripBox.y + stripBox.height;
      const lastOptBottom = lastOptBox.y + lastOptBox.height;
      const cancelBottom = cancelBox.y + cancelBox.height;
      assert.ok(
        lastOptBottom <= stripBottom + 1,
        `${label}: last option clipped (${lastOptBottom} > ${stripBottom})`,
      );
      assert.ok(
        cancelBottom <= stripBottom + 1,
        `${label}: footer actions clipped (${cancelBottom} > ${stripBottom})`,
      );
      if (allowScroll) {
        const composerBox = await page.locator('.composer').boundingBox();
        if (composerBox) {
          assert.ok(
            stripBottom <= composerBox.y + 1,
            `${label}: escalation strip overlaps composer (${stripBottom} > ${composerBox.y})`,
          );
        }
        await strip.evaluate((el) => {
          el.scrollTop = 0;
        });
      }
      await assertNoHorizontalOverflow(label, '[data-testid="thread-escalation-strip"]');
    };
    await assertEscalationNotClipped('escalation-desktop-1440-light');

    // Expand & collapse full reason toggle works, with a distinct「收起说明」label when open
    const reasonToggle = escCard.getByTestId('escalation-reason-toggle');
    await reasonToggle.click();
    assert.doesNotMatch((await reasonEl.getAttribute('class')) ?? '', /\bis-clamped\b/);
    await reasonToggle.getByText('收起说明', { exact: true }).waitFor();
    await reasonToggle.click();
    assert.match((await reasonEl.getAttribute('class')) ?? '', /\bis-clamped\b/);

    // Options card also carries the compact inline custom reply, coexisting with the option buttons
    const inlineCustomBox = escCard.getByTestId('escalation-custom-box');
    assert.equal(await inlineCustomBox.getAttribute('data-variant'), 'inline');
    await escCard.getByText('或填写自定义拍板意见', { exact: true }).waitFor();
    const inlineSubmit = escCard.getByTestId('escalation-custom-submit');
    assert.equal(await inlineSubmit.isDisabled(), true, 'empty custom reply must not submit');

    // Collapse & expand entire escalation card to 1-line compact bar works
    await escCard.getByTestId('escalation-collapse-btn').click();
    assert.equal(await escCard.getAttribute('data-collapsed'), 'true');
    const collapsedBox = await escCard.boundingBox();
    assert.ok(collapsedBox && collapsedBox.height <= 46, 'Collapsed bar must stay single-line');
    await escCard.getByText('3 个方案待选').waitFor();
    await escCard
      .getByTestId('escalation-collapse-btn')
      .getByText('展开', { exact: true })
      .waitFor();
    await escCard.getByTestId('escalation-collapse-btn').click();
    assert.equal(await escCard.getAttribute('data-collapsed'), 'false');

    // Dark theme desktop check + Mobile 390px light & dark checks (escalation + drawer + promote modal)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertEscalationNotClipped('escalation-desktop-1440-dark');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.app-frame[data-mobile-layer="detail"]').waitFor();
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await assertEscalationNotClipped('escalation-mobile-390-light', true);

    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertEscalationNotClipped('escalation-mobile-390-dark', true);

    // Mobile 390px thread-header matter menu popover must stay strictly within viewport (never clipped left/right)
    await openSessionMenu(page);
    await page.getByTestId('thread-matter-menu').click();
    const matterPopover = page.locator('[data-pier-header-density=sheet] details[open] > nav');
    await matterPopover.waitFor();
    const popoverBox = await matterPopover.boundingBox();
    assert.ok(popoverBox, 'Thread matter menu popover must render with valid bounding box');
    assert.ok(
      popoverBox.x >= 0 && popoverBox.x + popoverBox.width <= 390.5,
      `Thread matter menu popover clipped on 390px mobile: x=${popoverBox.x}, right=${popoverBox.x + popoverBox.width}`,
    );
    await page.getByTestId('thread-matter-menu').click();

    // Mobile 390px thread-header matter badge opens MatterDrawer cleanly within viewport
    await page.getByTestId('thread-matter-badge').click();
    await drawer.waitFor();
    await assertNoHorizontalOverflow(
      'thread-matter-drawer-mobile-390',
      '[data-testid="matter-drawer"]',
    );
    await drawer.getByRole('button', { name: '关闭' }).click();
    await waitFor(async () => (await drawer.count()) === 0);

    // Back to desktop and click Option B via accessible button name -> sends decision & resumes delegation
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

    // 5. Option-less needs-human card produced by a direct status transition (no escalation options):
    //    inline Markdown in the child title is cleaned, and a large primary custom reply is offered.
    await matters.assignSessionMatter(launchedMatter.id, {
      sessionId: mdChildId,
      role: 'member',
      contextMode: 'collaborate',
    });
    const bareDel = await matters.createDelegation({
      matterId: launchedMatter.id,
      supervisorSessionId: launchedBinding.sessionId,
      childSessionId: mdChildId,
      goal: '无结构化选项的自动轮次熔断升级',
    });
    await matters.updateDelegation(bareDel.id, {
      status: 'needs-human',
      lastSummary: 'auto rounds exhausted, no options recorded',
    });
    const bareCard = page.locator(
      `[data-testid="thread-escalation-card"][data-delegation-id="${bareDel.id}"]`,
    );
    await bareCard.waitFor();
    const childLink = bareCard.getByTestId('escalation-child-link');
    await childLink.getByText('Markdown Gate v2 Worker', { exact: true }).waitFor();
    const childLinkText = (await childLink.textContent()) ?? '';
    assert.ok(!childLinkText.includes('**'), `bold markers must be stripped: ${childLinkText}`);
    assert.ok(!childLinkText.includes('`'), `backticks must be stripped: ${childLinkText}`);
    const primaryBox = bareCard.getByTestId('escalation-custom-box');
    assert.equal(await primaryBox.getAttribute('data-variant'), 'primary');
    await bareCard.getByText('填写你的拍板意见', { exact: true }).waitFor();
    const primaryInput = bareCard.getByTestId('escalation-custom-input');
    const primarySubmit = bareCard.getByTestId('escalation-custom-submit');
    assert.equal(await primarySubmit.isDisabled(), true, 'blank primary reply must be disabled');
    await assertNoHorizontalOverflow(
      'bare-custom-1440-light',
      '[data-testid="thread-escalation-strip"]',
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(
      'bare-custom-390-light',
      '[data-testid="thread-escalation-strip"]',
    );
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertNoHorizontalOverflow(
      'bare-custom-390-dark',
      '[data-testid="thread-escalation-strip"]',
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    const bareCustomText = '先补回归测试，再恢复托管，不要跳过校验。';
    await primaryInput.fill(bareCustomText);
    await primarySubmit.click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === bareDel.id)?.status === 'active';
    });
    await waitFor(async () => (await bareCard.count()) === 0);
    // The card is rendered in the coordinator/supervisor thread, so the decision is delivered there.
    assert.ok(
      mock.sessions
        .get(launchedSession.nativeId)!
        .received.some((msg) => msg.includes(bareCustomText)),
      'custom decision must be delivered to the supervisor session from its card',
    );

    // 6. Options card inline custom reply is independently submittable alongside option buttons.
    mock.setActivity(launchedSession.nativeId, 'idle');
    const customOptDel = await matters.createDelegation({
      matterId: launchedMatter.id,
      supervisorSessionId: launchedBinding.sessionId,
      childSessionId: escChildId,
      goal: '选项卡片与自定义意见并存',
    });
    await matters.escalateDelegation(customOptDel.id, {
      reason: '请选择一个方案，或直接填写自定义决定。',
      options: ['方案甲：按默认路径', '方案乙：先做灰度'],
    });
    const customOptCard = page.locator(
      `[data-testid="thread-escalation-card"][data-delegation-id="${customOptDel.id}"]`,
    );
    await customOptCard.waitFor();
    const optCustomInput = customOptCard.getByTestId('escalation-custom-input');
    const optCustomSubmit = customOptCard.getByTestId('escalation-custom-submit');
    const optCustomText = '两个方案都不选，按我补充的第三条路径执行。';
    await optCustomInput.fill(optCustomText);
    await optCustomSubmit.click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === customOptDel.id)?.status === 'active';
    });
    await waitFor(async () => (await customOptCard.count()) === 0);
    assert.ok(
      mock.sessions
        .get(launchedSession.nativeId)!
        .received.some((msg) => msg.includes(optCustomText)),
      'inline custom decision must be delivered from the options card',
    );

    mock.setActivity(launchedSession.nativeId, 'idle');
    await escCard.getByRole('button', { name: chineseOptions[1], exact: true }).click();
    await waitFor(async () => {
      const ws = await matters.mattersWorkspace();
      return ws.delegations.find((d) => d.id === escDel.id)?.status === 'active';
    });
    await waitFor(async () => (await page.getByTestId('thread-escalation-strip').count()) === 0);

    // Mobile 390px zero-overflow check on New Matter Drawer (expanded bootstrap env) in light & dark
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await openMobileSessionList(page);
    await page.waitForSelector('[data-testid="create-matter-btn"]');
    await page.getByTestId('create-matter-btn').click();
    await drawer.waitFor();
    assert.equal(await drawer.getByTestId('matter-bootstrap-prompt').count(), 0);
    await drawer.getByTestId('matter-bootstrap-launch-toggle').check();
    await drawer.getByTestId('matter-bootstrap-prompt').fill('Mobile launch check');
    await drawer.getByTestId('matter-bootstrap-env').waitFor();
    await assertNoHorizontalOverflow(
      'create-drawer-mobile-390-light',
      '[data-testid="matter-drawer"]',
    );
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertNoHorizontalOverflow(
      'create-drawer-mobile-390-dark',
      '[data-testid="matter-drawer"]',
    );

    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);

test(
  'Retroactive promote: default-on delegation checkbox, group-only opt-out, quick-bind, multi-lead picker and 390/1440 light-dark',
  { timeout: 180_000 },
  async (t) => {
    const shotDir = '/tmp/matters-retro-ux-shots';
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-retro-promote-'));
    const mock = createReactiveMockAdapter(dir);
    const leadA = mock.addSession('Retro Lead Alpha');
    const leadB = mock.addSession('Retro Lead Beta');
    const leadC = mock.addSession('Retro Lead Gamma');
    const w1 = mock.addSession('Retro Worker Idle One');
    const w2 = mock.addSession('Retro Worker Idle Two');
    const w3 = mock.addSession('Retro Worker Running', { activity: 'running' });
    const w4 = mock.addSession('Retro Worker Approval', { activity: 'waiting-approval' });
    const w5 = mock.addSession('Retro Worker Five');
    const w6 = mock.addSession('Retro Worker Six Running', { activity: 'running' });
    const w7 = mock.addSession('Retro Worker Seven');
    const w8 = mock.addSession('Retro Worker Eight');
    const w9 = mock.addSession('Retro Worker Nine');

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const allSessions = (await client.list()).sessions;
    const idOf = new Map(allSessions.map((s) => [s.nativeId, s.id]));
    const sid = (nativeId: string) => idOf.get(nativeId)!;

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const assertNoHorizontalOverflow = async (label: string, selector: string) => {
      const metrics = await page.evaluate((sel) => {
        const doc = document.documentElement;
        const target = document.querySelector<HTMLElement>(sel);
        return {
          docOverflow: doc.scrollWidth - doc.clientWidth,
          elOverflow: target ? target.scrollWidth - target.clientWidth : 0,
        };
      }, selector);
      assert.ok(metrics.docOverflow <= 1, `${label}: doc overflow ${metrics.docOverflow}px`);
      assert.ok(metrics.elOverflow <= 1, `${label}: target overflow ${metrics.elOverflow}px`);
    };

    const openPromote = async (title: string) => {
      const row = page.locator('.session-item', { hasText: title }).first();
      await row.waitFor();
      await row.hover();
      await row.getByTestId('session-menu-btn').click();
      await page.getByTestId('session-menu-item-start-matter-coordinator').click();
      const modal = page.getByTestId('matter-promote-modal');
      await modal.waitFor();
      return modal;
    };

    // After a promote the sidebar is scoped to the new matter, which hides other
    // unbound leads. Reset to the standalone list before promoting another lead.
    const resetToStandalone = async () => {
      const standalone = page.getByTestId('matter-scope-standalone').first();
      await standalone.waitFor();
      await standalone.click();
    };

    const openDrawerMembers = async () => {
      await page.getByTestId('thread-matter-badge').first().waitFor();
      await page.getByTestId('thread-matter-badge').first().click();
      const drawer = page.getByTestId('matter-drawer');
      await drawer.waitFor();
      await drawer.getByRole('tab', { name: /成员会话/ }).click();
      return drawer;
    };

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector(`[data-session-id="${sid(leadA.nativeId)}"]`);

    // ---- Phase A: uncheck the default delegation checkbox -> group-only ----
    const modalA = await openPromote('Retro Lead Alpha');
    await modalA.getByTestId('matter-promote-title').fill('Group Guide Matter');
    const delegationCheckboxA = modalA.getByTestId('matter-promote-with-delegation-input');
    assert.equal(await delegationCheckboxA.isChecked(), true, 'delegation checkbox defaults on');
    await modalA
      .locator(
        '[data-testid="matter-promote-candidate"][data-session-id="' + sid(w1.nativeId) + '"]',
      )
      .click();
    await modalA
      .locator(
        '[data-testid="matter-promote-candidate"][data-session-id="' + sid(w2.nativeId) + '"]',
      )
      .click();
    await delegationCheckboxA.uncheck();
    await modalA.getByTestId('matter-promote-submit').click();
    await waitFor(async () => (await page.getByTestId('matter-promote-modal').count()) === 0);

    let ws = await matters.mattersWorkspace();
    const matterA = ws.matters.find((m) => m.title === 'Group Guide Matter')!;
    assert.ok(matterA, 'group matter created');
    assert.equal(
      ws.bindings.filter((b) => b.matterId === matterA.id && b.role === 'member').length,
      2,
    );
    assert.equal(ws.delegations.filter((d) => d.matterId === matterA.id).length, 0);

    // Add a running member out-of-band so bind-all covers an active session too.
    await matters.assignSessionMatter(matterA.id, {
      sessionId: sid(w3.nativeId),
      role: 'member',
      contextMode: 'organize',
    });

    // Empty-state guide with a single bind-all action to the unique coordinator.
    let drawer = await openDrawerMembers();
    const guide = drawer.getByTestId('matter-bind-guide');
    await guide.waitFor();
    const guideTitle = await guide.getByText(/个成员会话/).textContent();
    assert.match(guideTitle ?? '', /已有\s*4\s*个成员会话/);
    await assertNoHorizontalOverflow(
      'bind-guide-desktop-1440-light',
      '[data-testid="matter-drawer"]',
    );
    await page.screenshot({ path: `${shotDir}/members-guide-1440-light.png` });

    await drawer.getByTestId('matter-bind-all').click();
    await drawer.getByTestId('matter-bind-notice').waitFor();
    await waitFor(async () => (await drawer.getByTestId('matter-member-bound').count()) >= 3);
    ws = await matters.mattersWorkspace();
    const delA = ws.delegations.filter((d) => d.matterId === matterA.id);
    assert.equal(delA.length, 3);
    assert.ok(
      delA.every((d) => d.supervisorSessionId === sid(leadA.nativeId)),
      'unique lead auto-filled',
    );

    // Add an approval member, reopen drawer, bind it per row with the single action.
    await drawer.getByRole('button', { name: '关闭' }).click();
    await waitFor(async () => (await drawer.count()) === 0);
    await matters.assignSessionMatter(matterA.id, {
      sessionId: sid(w4.nativeId),
      role: 'member',
      contextMode: 'organize',
    });
    drawer = await openDrawerMembers();
    const w4Row = drawer.locator('li.matter-member-item', { hasText: 'Retro Worker Approval' });
    await w4Row.getByTestId('matter-member-bind').click();
    await w4Row.getByTestId('matter-member-bound').waitFor();
    ws = await matters.mattersWorkspace();
    const delW4 = ws.delegations.find(
      (d) => d.matterId === matterA.id && d.childSessionId === sid(w4.nativeId),
    );
    assert.ok(delW4, 'per-row bind creates a standard delegation');
    assert.equal(delW4?.supervisorSessionId, sid(leadA.nativeId));
    await drawer.getByRole('button', { name: '关闭' }).click();
    await waitFor(async () => (await drawer.count()) === 0);

    // ---- Phase B: default-on checkbox, search, responsive themes ----
    await resetToStandalone();
    const modalB = await openPromote('Retro Lead Beta');
    await modalB.getByTestId('matter-promote-title').fill('Default Delegation Matter');
    await modalB.getByTestId('matter-promote-search').fill('Six Running');
    await waitFor(async () => (await modalB.getByTestId('matter-promote-candidate').count()) === 1);
    await modalB.getByTestId('matter-promote-search').fill('');
    await modalB
      .locator(
        '[data-testid="matter-promote-candidate"][data-session-id="' + sid(w5.nativeId) + '"]',
      )
      .click();
    await modalB
      .locator(
        '[data-testid="matter-promote-candidate"][data-session-id="' + sid(w6.nativeId) + '"]',
      )
      .click();
    assert.equal(
      await modalB.getByTestId('matter-promote-with-delegation-input').isChecked(),
      true,
    );

    await assertNoHorizontalOverflow('promote-1440-light', '[data-testid="matter-promote-modal"]');
    await page.screenshot({ path: `${shotDir}/promote-1440-light.png` });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertNoHorizontalOverflow('promote-1440-dark', '[data-testid="matter-promote-modal"]');
    await page.screenshot({ path: `${shotDir}/promote-1440-dark.png` });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    const modalBox390 = await modalB.boundingBox();
    assert.ok(modalBox390 && modalBox390.x >= 0 && modalBox390.x + modalBox390.width <= 390.5);
    await assertNoHorizontalOverflow('promote-390-light', '[data-testid="matter-promote-modal"]');
    await page.screenshot({ path: `${shotDir}/promote-390-light.png` });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertNoHorizontalOverflow('promote-390-dark', '[data-testid="matter-promote-modal"]');
    await page.screenshot({ path: `${shotDir}/promote-390-dark.png` });

    await modalB.getByTestId('matter-promote-submit').click();
    await waitFor(async () => (await page.getByTestId('matter-promote-modal').count()) === 0);
    ws = await matters.mattersWorkspace();
    const matterB = ws.matters.find((m) => m.title === 'Default Delegation Matter')!;
    const delB = ws.delegations.filter((d) => d.matterId === matterB.id);
    assert.equal(delB.length, 2);
    assert.ok(delB.every((d) => d.supervisorSessionId === sid(leadB.nativeId)));

    await openSessionMenu(page);
    const context = page.locator('[data-pier-header-density=sheet]');
    await context.getByTestId('thread-matter-menu').locator('.matter-entry-label').waitFor();
    assert.equal(await page.locator('.thread-head .matter-entry-label').count(), 0);

    // Drawer members at 390 light + dark must not overflow.
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    drawer = await openDrawerMembers();
    await assertNoHorizontalOverflow('drawer-members-390-light', '[data-testid="matter-drawer"]');
    await page.screenshot({ path: `${shotDir}/members-390-light.png` });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertNoHorizontalOverflow('drawer-members-390-dark', '[data-testid="matter-drawer"]');
    await page.screenshot({ path: `${shotDir}/members-390-dark.png` });
    await drawer.getByRole('button', { name: '关闭' }).click();
    await waitFor(async () => (await drawer.count()) === 0);

    // ---- Multi-coordinator: per-row quick picker targets the chosen lead ----
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await matters.assignSessionMatter(matterB.id, {
      sessionId: sid(w5.nativeId),
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterB.id, {
      sessionId: sid(w7.nativeId),
      role: 'member',
      contextMode: 'organize',
    });
    drawer = await openDrawerMembers();
    const w7Row = drawer.locator('li.matter-member-item', { hasText: 'Retro Worker Seven' });
    const leadPicker = w7Row.getByTestId('matter-member-lead-picker');
    await leadPicker.waitFor();
    assert.equal((await listPierSelectOptions(page, leadPicker)).length, 2);
    await pickPierSelectOption(page, leadPicker, sid(w5.nativeId));
    await w7Row.getByTestId('matter-member-bind').click();
    await w7Row.getByTestId('matter-member-bound').waitFor();
    ws = await matters.mattersWorkspace();
    const delW7 = ws.delegations.find(
      (d) => d.matterId === matterB.id && d.childSessionId === sid(w7.nativeId),
    );
    assert.equal(delW7?.supervisorSessionId, sid(w5.nativeId), 'picker chooses the second lead');
    await drawer.getByRole('button', { name: '关闭' }).click();
    await waitFor(async () => (await drawer.count()) === 0);

    // ---- Phase C: group-only modal, then guide multi-lead picker -> bind-all ----
    await resetToStandalone();
    const modalC = await openPromote('Retro Lead Gamma');
    await modalC.getByTestId('matter-promote-title').fill('Guide Multi Lead Matter');
    await modalC
      .locator(
        '[data-testid="matter-promote-candidate"][data-session-id="' + sid(w8.nativeId) + '"]',
      )
      .click();
    await modalC
      .locator(
        '[data-testid="matter-promote-candidate"][data-session-id="' + sid(w9.nativeId) + '"]',
      )
      .click();
    await modalC.getByTestId('matter-promote-with-delegation-input').uncheck();
    await modalC.getByTestId('matter-promote-submit').click();
    await waitFor(async () => (await page.getByTestId('matter-promote-modal').count()) === 0);
    ws = await matters.mattersWorkspace();
    const matterC = ws.matters.find((m) => m.title === 'Guide Multi Lead Matter')!;
    assert.equal(ws.delegations.filter((d) => d.matterId === matterC.id).length, 0);

    await matters.assignSessionMatter(matterC.id, {
      sessionId: sid(w8.nativeId),
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    drawer = await openDrawerMembers();
    const guideC = drawer.getByTestId('matter-bind-guide');
    await guideC.waitFor();
    const guidePicker = guideC.getByTestId('matter-bind-all-lead-picker');
    await guidePicker.waitFor();
    await pickPierSelectOption(page, guidePicker, sid(w8.nativeId));
    await guideC.getByTestId('matter-bind-all').click();
    await drawer.getByTestId('matter-bind-notice').waitFor();
    await waitFor(async () => (await drawer.getByTestId('matter-member-bound').count()) >= 1);
    ws = await matters.mattersWorkspace();
    const delW9 = ws.delegations.find(
      (d) => d.matterId === matterC.id && d.childSessionId === sid(w9.nativeId),
    );
    assert.equal(delW9?.supervisorSessionId, sid(w8.nativeId), 'guide picker chooses lead');
    await page.screenshot({ path: `${shotDir}/guide-multi-lead-1440-light.png` });
    await drawer.getByRole('button', { name: '关闭' }).click();
    await waitFor(async () => (await drawer.count()) === 0);

    const headerLabel = page.locator('.matter-entry-label').first();
    await headerLabel.waitFor({ state: 'visible' });
    assert.equal((await headerLabel.textContent())?.trim(), '事项');

    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);

test(
  'MatterDrawer shared memory and overview wrap long content without horizontal overflow (desktop & 390px, light & dark)',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-drawer-overflow-'));
    const mock = createReactiveMockAdapter(dir);
    const lead = mock.addSession('Drawer Overflow Coordinator');

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin({ coalesceMs: 60 })],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const allSessions = (await client.list()).sessions;
    const leadId = allSessions.find((s) => s.nativeId === lead.nativeId)!.id;

    const parent = await matters.createMatter({
      title: 'Parent Platform Repo With Long Guardrails',
      summary:
        'Shared architecture guardrails and https://example.com/very/long/unbroken/specification/path/that/must/wrap/inside/the/overview/card',
    });
    await matters.upsertMatterMemory(parent.id, {
      key: 'inherited-very-long-architecture-guardrails-key',
      title: '继承自上级事项的超长红线约定',
      content: [
        '## 上级红线',
        '- **路径约束**：严禁改动 `apps/ad-govern/src/router/menu.ts`、`packages/ai-chat-panel/src/internal/very-long-unbroken-module-name/index.tsx` 以及全局导航配置。',
        '- **链接**：https://internal.example.invalid/docs/very-long-unbroken-segment-without-spaces-for-wrap-verification-0123456789abcdef',
      ].join('\n'),
    });

    const child = await matters.createMatter({
      parentId: parent.id,
      title: '3Q策略工作台',
      summary: '策略工作台联调与口径沉淀',
    });
    const boundRoot = join(dir, 'very-long-workspace-directory-name-for-ellipsis-truncation-check');
    await mkdir(boundRoot, { recursive: true });
    await matters.addProjectRoot(child.id, boundRoot);
    await matters.upsertMatterMemory(child.id, {
      key: 'decisions-and-guardrails',
      title: '已拍板的产品口径与开发红线',
      content: [
        '## 硬性红线（不得触碰）',
        '- **不动导航与现有入口**：不改 `apps/ad-govern/src/router/menu.ts`、`apps/ad-govern/src/router/routes.ts`、`apps/ad-govern/src/pages/workbench/entry.tsx`。',
        '- **不动公共对话面板**：零改动 `packages/ai-chat-panel`。',
        '- **权限与数据边界**：确认前零草稿表、零 TOS 上传；BFF 不接入 `pi_runtime`/`internal-debug-endpoint-with-very-long-unbroken-token`。',
        '- **数据格式约定**：所有 `i64` 在 BFF 与前端之间按 `string` 传输；比率保留两位小数且展示完整说明，不允许横向裁切溢出。',
      ].join('\n'),
    });
    await matters.assignSessionMatter(child.id, {
      sessionId: leadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.route('**/api/devices', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-hub', name: 'Test', role: 'hub', devices: [] }),
      }),
    );
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const assertDrawerContained = async (label: string) => {
      const report = await page.evaluate(() => {
        const doc = document.documentElement;
        const drawer = document.querySelector<HTMLElement>('[data-testid="matter-drawer"]');
        if (!drawer) return { missing: true as const };
        const drawerRect = drawer.getBoundingClientRect();
        const checkedSelectors = [
          '[data-testid="matter-drawer"]',
          '.matter-drawer-body',
          '.matter-card',
          '.matter-memory-item',
          '.matter-memory-head',
          '.matter-memory-content',
          '.matter-roots-item',
        ];
        const violations: string[] = [];
        for (const sel of checkedSelectors) {
          for (const el of drawer.querySelectorAll<HTMLElement>(sel)) {
            const scrollDiff = el.scrollWidth - el.clientWidth;
            if (scrollDiff > 1) {
              violations.push(`${sel} scrollWidth overflow ${Math.round(scrollDiff)}px`);
            }
            const rect = el.getBoundingClientRect();
            if (rect.right > drawerRect.right + 1) {
              violations.push(
                `${sel} bleeds past drawer right by ${Math.round(rect.right - drawerRect.right)}px`,
              );
            }
          }
        }
        for (const pre of drawer.querySelectorAll<HTMLElement>('.matter-memory-content')) {
          const item = pre.closest<HTMLElement>('.matter-memory-item');
          const style = getComputedStyle(pre);
          if (style.whiteSpace !== 'pre-wrap') {
            violations.push(`memory pre white-space=${style.whiteSpace}`);
          }
          if (item) {
            const itemRect = item.getBoundingClientRect();
            const preRect = pre.getBoundingClientRect();
            if (preRect.right > itemRect.right + 1) {
              violations.push(
                `memory pre bleeds past item by ${Math.round(preRect.right - itemRect.right)}px`,
              );
            }
          }
        }
        return {
          missing: false as const,
          docOverflow: doc.scrollWidth - doc.clientWidth,
          violations,
        };
      });
      assert.equal(report.missing, false, `${label}: matter-drawer missing`);
      assert.ok(report.docOverflow <= 1, `${label}: doc overflow ${report.docOverflow}px`);
      assert.deepEqual(report.violations, [], `${label}: ${report.violations.join('; ')}`);
    };

    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await page.getByTestId('matter-picker-btn').click();
    await page.locator(`[data-testid="matter-picker-item"][data-matter-id="${child.id}"]`).click();
    await page.locator(`[data-session-id="${leadId}"]`).first().click();
    await page.getByTestId('thread-matter-badge').first().click();
    const drawer = page.getByTestId('matter-drawer');
    await drawer.waitFor();
    await drawer.getByTestId('matter-roots-section').waitFor();

    await assertDrawerContained('overview-1440-light');

    await drawer.getByRole('tab', { name: /共享记忆/ }).click();
    await drawer.locator('.matter-memory-content').first().waitFor();
    assert.equal(await drawer.locator('.matter-memory-content').count(), 2);
    assert.equal(await drawer.locator('.matter-memory-key').count(), 2);
    assert.equal(await drawer.locator('.matter-memory-ops').count(), 1);

    const shotDir = process.env.MATTERS_OVERFLOW_SHOT_DIR;
    await assertDrawerContained('memory-1440-light');
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/memory-1440-light.png` });
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertDrawerContained('memory-1440-dark');
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/memory-1440-dark.png` });
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await assertDrawerContained('memory-390-light');
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/memory-390-light.png` });
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertDrawerContained('memory-390-dark');

    await drawer.getByRole('tab', { name: /概览与托管/ }).click();
    await drawer.getByTestId('matter-roots-section').waitFor();
    await assertDrawerContained('overview-390-dark');

    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  },
);

test(
  'Track 98 R1 E2E: cancelled+failed member has zero ghost alert in /api/attention and global Attention tab, search view shows Restore menu on folded members, and 24h reactive clock auto-folds without reload',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-track98-r1-e2e-'));
    const mock = createReactiveMockAdapter(dir);
    const nowIso = new Date().toISOString();
    const soonExpiringIso = new Date(Date.now() - (24 * 60 * 60 * 1000 - 2500)).toISOString();

    const leadRec = mock.addSession('R1 Lead Coordinator', { updatedAt: nowIso });
    const cancelledFailedRec = mock.addSession('Cancelled Ghost Failed Member', {
      activity: 'failed',
      since: nowIso,
      updatedAt: nowIso,
    });
    const activeFailedRec = mock.addSession('Active Live Failed Member', {
      activity: 'failed',
      since: nowIso,
      updatedAt: nowIso,
    });
    const approvalRec = mock.addSession('Done Waiting Approval Member', {
      activity: 'waiting-approval',
      since: nowIso,
      updatedAt: nowIso,
    });
    const expiringRec = mock.addSession('Soon Expiring 24h Member', {
      activity: 'idle',
      updatedAt: soonExpiringIso,
    });

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const allSessions = (await client.list()).sessions;
    const byNative = (nid: string) => allSessions.find((s) => s.nativeId === nid)!.id;

    const leadId = byNative(leadRec.nativeId);
    const cancelledFailedId = byNative(cancelledFailedRec.nativeId);
    const activeFailedId = byNative(activeFailedRec.nativeId);
    const approvalId = byNative(approvalRec.nativeId);
    const expiringId = byNative(expiringRec.nativeId);

    const matter = await matters.createMatter({ title: 'Track 98 R1 Workspace' });
    await matters.assignSessionMatter(matter.id, {
      sessionId: leadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    for (const id of [cancelledFailedId, activeFailedId, approvalId, expiringId]) {
      await matters.assignSessionMatter(matter.id, {
        sessionId: id,
        role: 'member',
        contextMode: 'collaborate',
      });
    }

    const cancelDel = await matters.createDelegation({
      matterId: matter.id,
      supervisorSessionId: leadId,
      childSessionId: cancelledFailedId,
      goal: 'Cancelled task with failed native turn',
    });
    await matters.updateDelegation(cancelDel.id, { status: 'cancelled' });
    await matters.updateMatterSessionIndex(approvalId, { workState: 'done' });

    // Age expiring member's binding updated_at to ~2.5s before the 24h fold threshold.
    const db = new DatabaseSync(join(dir, 'matters.sqlite'));
    db.prepare('UPDATE matter_sessions SET updated_at = ? WHERE session_id = ?').run(
      soonExpiringIso,
      expiringId,
    );
    db.close();
    await matters.updateMatter(matter.id, { summary: 'Prepared R1 clock test' });

    // 1. Daemon GET /api/attention must suppress cancelled+failed while keeping active failed & waiting-approval.
    const attn = await client.attention();
    assert.equal(attn.total, 2);
    assert.equal(
      attn.items.some((item) => item.sessionId === cancelledFailedId),
      false,
    );
    assert.equal(
      attn.items.some((item) => item.sessionId === activeFailedId),
      true,
    );
    assert.equal(
      attn.items.some((item) => item.sessionId === approvalId),
      true,
    );

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    const pickerBtn = page.getByTestId('matter-picker-btn');
    await waitFor(
      async () => (await pickerBtn.getAttribute('data-active-matter-id')) === matter.id,
    );

    // 2. Expiring member starts visible in main list, then auto-folds into Completed & History
    //    within ~3s via the reactive 24h clock without reloading or clicking!
    await page.locator(`[data-session-id="${expiringId}"]`).waitFor();
    const histToggle = page.getByTestId('matter-history-toggle');
    await histToggle.getByText('1', { exact: true }).waitFor();
    await waitFor(
      async () => (await page.locator(`[data-session-id="${expiringId}"]`).count()) === 0,
      6_000,
    );
    await histToggle.getByText('2', { exact: true }).waitFor();

    // 3. Global Attention triage tab must show exactly 2 alerts (excluding cancelled+failed ghost).
    const attentionTab = page.locator('.triage-tab', { hasText: '待介入' });
    await attentionTab.getByText('2', { exact: true }).waitFor();
    await attentionTab.click();
    await page.locator(`[data-session-id="${activeFailedId}"]`).waitFor();
    await page.locator(`[data-session-id="${approvalId}"]`).waitFor();
    assert.equal(await page.locator(`[data-session-id="${cancelledFailedId}"]`).count(), 0);

    // 4. Search view on folded history member must derive muted state & show 「恢复活跃」 menu item.
    await page.locator('.triage-tab', { hasText: '全部' }).click();
    const searchInput = page.getByRole('searchbox', { name: '搜索会话' });
    await searchInput.fill('Cancelled Ghost Failed');
    const searchRow = page
      .locator('.matter-global-results .session-item.is-muted-session')
      .filter({ hasText: 'Cancelled Ghost Failed Member' });
    await searchRow.waitFor();
    await searchRow.hover();
    await searchRow.getByTestId('session-menu-btn').click();
    await page.getByTestId('session-menu-item-restore').waitFor();
    assert.equal(await page.getByTestId('session-menu-item-mark-done').count(), 0);
    assert.equal(await page.getByTestId('session-menu-item-archive').count(), 0);
  },
);

test(
  'Track 98 R2 E2E: cross-matter newer delegation never masks current matter cancelled+failed state (zero alerts across /api/attention, global Attention tab, desktop rail dot, and 390px mobile badge)',
  { timeout: 90_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-track98-r2-cross-matter-'));
    const mock = createReactiveMockAdapter(dir);
    const nowIso = new Date().toISOString();

    const leadRec = mock.addSession('R2 Cross-Matter Lead', { updatedAt: nowIso });
    const crossMemberRec = mock.addSession('R2 Cross-Matter Cancelled Failed Member', {
      activity: 'failed',
      since: nowIso,
      updatedAt: nowIso,
    });

    const journal = new SendJournal(dir);
    const service = new PierService(
      [{ adapter: mock.adapter, source: dir, label: 'Codex' }],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      webRoot: webDistDir,
      plugins: [createMattersPlugin()],
    });
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    const client = new PierClient({ baseUrl: base, token: journal.token });
    const matters = new MattersClient(client);
    const listed = (await client.list()).sessions;
    const byNative = (nid: string) => listed.find((s) => s.nativeId === nid)!.id;

    const leadId = byNative(leadRec.nativeId);
    const crossMemberId = byNative(crossMemberRec.nativeId);

    const matterA = await matters.createMatter({ title: 'R2 Previous Matter A' });
    const matterB = await matters.createMatter({ title: 'R2 Current Matter B' });
    await matters.assignSessionMatter(matterA.id, {
      sessionId: leadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(matterB.id, {
      sessionId: crossMemberId,
      role: 'member',
      contextMode: 'collaborate',
    });

    // Create a cancelled delegation in Matter B (at T0) and a NEWER completed delegation in Matter A (at T0 + 10m),
    // and force Matter B's binding work_state='active' with binding.updated_at earlier than B's cancellation
    // so the UI MUST resolve Matter B's cancelled delegation rather than being masked by Matter A's newer row.
    const delB = await matters.createDelegation({
      matterId: matterB.id,
      supervisorSessionId: leadId,
      childSessionId: crossMemberId,
      goal: 'Matter B cancelled task',
    });
    await matters.updateDelegation(delB.id, { status: 'cancelled' });
    const delA = await matters.createDelegation({
      matterId: matterA.id,
      supervisorSessionId: leadId,
      childSessionId: crossMemberId,
      goal: 'Matter A newer historical task',
    });
    await matters.updateDelegation(delA.id, { status: 'completed' });

    const tBind = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const tCancelB = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const tCompleteA = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const db = new DatabaseSync(join(dir, 'matters.sqlite'));
    db.prepare(
      "UPDATE matter_sessions SET work_state = 'active', updated_at = ? WHERE session_id = ? AND matter_id = ?",
    ).run(tBind, crossMemberId, matterB.id);
    db.prepare('UPDATE matter_delegations SET updated_at = ?, completed_at = ? WHERE id = ?').run(
      tCancelB,
      tCancelB,
      delB.id,
    );
    db.prepare('UPDATE matter_delegations SET updated_at = ?, completed_at = ? WHERE id = ?').run(
      tCompleteA,
      tCompleteA,
      delA.id,
    );
    db.close();
    await matters.updateMatter(matterB.id, { summary: 'Trigger workspace revision after DB seed' });

    // 1. Daemon GET /api/attention must be 0.
    const attn = await client.attention();
    assert.equal(attn.total, 0);

    // 2. Desktop Web UI: zero global Attention tab badge, zero desktop rail attention dot, folded in Matter B history.
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
    await page.waitForSelector('[data-testid="matter-scope-bar"]');
    await page.getByTestId('matter-picker-btn').click();
    await page
      .locator(`[data-testid="matter-picker-item"][data-matter-id="${matterB.id}"]`)
      .click();
    await waitFor(
      async () =>
        (await page.getByTestId('matter-picker-btn').getAttribute('data-active-matter-id')) ===
        matterB.id,
    );

    // Member is folded in Matter B Completed & History, with zero alert badge anywhere on desktop.
    await page.getByTestId('matter-history-toggle').getByText('1', { exact: true }).waitFor();
    assert.equal(await page.locator(`[data-session-id="${crossMemberId}"]`).count(), 0);
    assert.equal(await page.locator('.triage-tab', { hasText: '待介入' }).count(), 0);
    assert.equal(await page.locator('.rail-dot.is-alert, .triage-dot.is-alert').count(), 0);

    // 3. Mobile 390px viewport: zero alert badge on MobileTabBar.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    assert.equal(
      await page
        .locator(
          '[aria-label*="待处理"], [aria-label*="need attention"], .mobile-tab-badge.is-alert',
        )
        .count(),
      0,
    );
  },
);
