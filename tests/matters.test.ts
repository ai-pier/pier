import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  formatMatterCallbackEnvelope,
  formatMatterEnvelope,
  formatMentionEnvelope,
  parseMatterCallbackEnvelope,
  parseMatterEnvelope,
  parseMentionEnvelope,
  type Activity,
  type Adapter,
  type MatterMemoryEntry,
  type Message,
  type NativeChange,
  type NativeSession,
  type UpsertMatterMemoryInput,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  createMattersExtension,
  type MatterMemoryStore,
} from '../apps/daemon/src/extensions/matters/index.ts';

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
  let observerCallback: ((hint: NativeChange) => void) | undefined;

  function addSession(
    title: string,
    options?: { nativeId?: string; activity?: Activity['state']; initialMessages?: Message[] },
  ) {
    const nativeId = options?.nativeId ?? randomUUID();
    const record = {
      nativeId,
      cwd,
      title,
      updatedAt: new Date().toISOString(),
      activity: { state: options?.activity ?? ('idle' as const) },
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
    const turnId = options?.turnId ?? `turn-${randomUUID().slice(0, 8)}`;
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

  const adapter: Adapter = {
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
      observerCallback?.({
        nativeId: id,
        scope: 'session',
        transition: { type: 'turn.started', turnId: `t-${randomUUID().slice(0, 8)}` },
      });
      return { nativeId: id };
    },
    create: async (dir, text) => {
      const nativeId = randomUUID();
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

  return { adapter, sessions, addSession, setActivity };
}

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
  assert.match(withMatter, /查重与派发/);
  assert.match(withMatter, /冲突感知与周知/);
  assert.match(withMatter, /沉淀背景记忆/);
  assert.match(withMatter, /matter_memory_upsert/);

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
  'Pluggable extension isolation: zero native pollution, extensions: [] disables Matters cleanly, and custom MatterMemoryStore works',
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
      extensions: [],
    });
    const baseOff = await daemonOff.listen({ host: '127.0.0.1', port: 0 });
    const clientOff = new PierClient({ baseUrl: baseOff, token: journalOff.token });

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
      extensions: [createMattersExtension({ memoryStore: customMemory, coalesceMs: 60 })],
    });
    const baseCustom = await daemonCustom.listen({ host: '127.0.0.1', port: 0 });
    const clientCustom = new PierClient({ baseUrl: baseCustom, token: journalCustom.token });

    t.after(async () => {
      await daemonOff.close();
      await daemonCustom.close();
      await rm(dirDisabled, { recursive: true, force: true });
      await rm(dirCustom, { recursive: true, force: true });
    });

    // 1. With extensions: [], /api/matters/workspace returns 404, native creation works identically
    await assert.rejects(
      () => clientOff.mattersWorkspace(),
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
    const root = await clientCustom.createMatter({
      title: 'AI Pier',
      summary: 'Top-level project',
    });
    const sub = await clientCustom.createMatter({ title: 'Extensions', parentId: root.id });
    const leaf = await clientCustom.createMatter({ title: 'ACP Runtime', parentId: sub.id });

    await assert.rejects(
      () => clientCustom.updateMatter(root.id, { parentId: leaf.id }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 409 && err.code === 'matter_cycle',
    );

    await clientCustom.upsertMatterMemory(root.id, {
      key: 'architecture',
      title: 'Core Principle',
      content: 'Zero pollution for native sessions.',
    });
    await clientCustom.upsertMatterMemory(sub.id, {
      key: 'extension-api',
      title: 'Plugin Hook',
      content: 'Extensions register routes and event listeners.',
    });
    await clientCustom.upsertMatterMemory(leaf.id, {
      key: 'acp-flags',
      title: 'ACP Flags',
      content: 'Use isolated full-access flag only when requested.',
    });
    assert.equal(customMemory.upserts, 3, 'custom pluggable MatterMemoryStore received all writes');

    const leafCtx = await clientCustom.getMatter(leaf.id);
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

    // 4. Organize-only session creation gets ZERO <pier-matter>; collaborate gets compact pointer ONLY
    const organizeCreated = await clientCustom.create(
      'codex',
      dirCustom,
      'Organize only prompt',
      randomUUID(),
      { matterContext: { matterId: sub.id, role: 'member', contextMode: 'organize' } },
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
        matterContext: { matterId: leaf.id, role: 'coordinator', contextMode: 'collaborate' },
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
    await clientCustom.deleteMatter(sub.id);
    const leafAfter = await clientCustom.getMatter(leaf.id);
    assert.equal(leafAfter.matter.parentId, root.id, 'child matter auto-promoted to parent');
    const orgSessionCtx = await clientCustom.sessionMatterContext(organizeCreated.sessionId!);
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
    await clientCustom.assignSessionMatter(root.id, {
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

    await clientCustom.assignSessionMatter(root.id, {
      sessionId: existingId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    let rootDetail = await clientCustom.getMatter(root.id);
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
    assert.match(firstCollabMsg, /主控会话/);
    assert.equal(parseMatterEnvelope(firstCollabMsg).text, '帮我统筹一下接下来的需求');

    rootDetail = await clientCustom.getMatter(root.id);
    assert.equal(
      rootDetail.members.find((m) => m.sessionId === existingId)?.roleIntroduced,
      true,
      'marked introduced once delivered',
    );

    const sendCountAfterIntro = existingRec.received.length;
    await clientCustom.send(existingId, '帮我统筹一下接下来的需求', introReqId);
    assert.equal(existingRec.received.length, sendCountAfterIntro);

    await clientCustom.send(existingId, '第二轮普通追问', randomUUID());
    assert.equal(
      existingRec.received.at(-1),
      '第二轮普通追问',
      'must not re-inject <pier-matter> on subsequent turns',
    );

    await clientCustom.assignSessionMatter(root.id, {
      sessionId: existingId,
      role: 'member',
      contextMode: 'collaborate',
    });
    await clientCustom.send(existingId, '现在切回执行成员', randomUUID());
    const afterRoleChange = existingRec.received.at(-1)!;
    assert.match(afterRoleChange, /<pier-matter>/);
    assert.match(afterRoleChange, /role=member/);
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
      extensions: [createMattersExtension({ coalesceMs: 80 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl: base, token: journal.token });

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
    const matter = await client.createMatter({ title: 'Release v1' });
    await client.assignSessionMatter(matter.id, {
      sessionId: topId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await client.assignSessionMatter(matter.id, {
      sessionId: midId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // Top M supervises Mid A
    const delMA = await client.createDelegation({
      matterId: matter.id,
      supervisorSessionId: topId,
      childSessionId: midId,
      goal: 'Deliver backend & docs subsystems',
    });

    // Mid A dispatches Worker B1 and Worker B2 (non-blocking)
    const dispB1 = await client.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: midId,
      agent: 'codex',
      cwd: dir,
      text: 'Build backend feature B1',
      goal: 'Implement B1',
      acceptanceCriteria: 'Unit tests pass',
      requestId: randomUUID(),
    });
    const dispB2 = await client.dispatchMatterSession({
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

    // 1. DAG cycle guard: direct & transitive cycles rejected with 409 delegation_cycle
    await assert.rejects(
      () =>
        client.createDelegation({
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
        client.createDelegation({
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
      const ws = await client.mattersWorkspace();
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

    // 5. Mid A accepts B1 & B2 (marks both completed) and completes its turn -> bubbles up and wakes Top M!
    await client.updateDelegation(dispB1.delegation.id, { status: 'completed' });
    await client.updateDelegation(dispB2.delegation.id, { status: 'completed' });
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

    // 6. Coordinator MCP session_send does NOT pause delegation, whereas direct human send DOES!
    const delMC = await client.createDelegation({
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
    let wsAfterMcp = await client.mattersWorkspace();
    assert.equal(
      wsAfterMcp.delegations.find((d) => d.id === delMC.id)?.status,
      'active',
      'MCP session_send must NOT trigger human takeover pause',
    );

    // Direct human send pauses auto-callback!
    await client.send(workerCId, 'Human stepping in directly', randomUUID());
    const wsAfterHuman = await client.mattersWorkspace();
    assert.equal(
      wsAfterHuman.delegations.find((d) => d.id === delMC.id)?.status,
      'paused-by-human',
      'direct human send must pause active delegation',
    );
    const topCountBefore = topRec.received.length;
    mock.setActivity(workerC.nativeId, 'idle', { assistantReply: 'Done with human turn.' });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      topRec.received.length,
      topCountBefore,
      'paused-by-human delegation must not wake supervisor',
    );

    // 7. Circuit breaker (maxAutoRounds: 1) & explicit escalation
    const delMD = await client.createDelegation({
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

    // Round 2: Top M idle again, Worker D runs & finishes -> hits maxAutoRounds (1/1) -> needs-human!
    mock.setActivity(topRec.nativeId, 'idle');
    mock.setActivity(workerD.nativeId, 'running');
    mock.setActivity(workerD.nativeId, 'idle', { assistantReply: 'Attempt 2 output.' });
    await waitFor(async () => {
      const ws = await client.mattersWorkspace();
      return ws.delegations.find((d) => d.id === delMD.id)?.status === 'needs-human';
    });
    const tripped = (await client.mattersWorkspace()).delegations.find((d) => d.id === delMD.id)!;
    assert.match(tripped.escalation?.reason ?? '', /熔断/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      topRec.received.length,
      topCountBefore + 1,
      'circuit-broken delegation must escalate to human without auto-waking supervisor',
    );

    // 8. Explicit escalation to human
    const escalated = await client.escalateDelegation(delMA.id, {
      reason: '需要确认是否保留旧版 API 兼容',
      options: ['保留兼容层', '直接移除'],
      toHuman: true,
    });
    assert.equal(escalated.status, 'needs-human');
    assert.deepEqual(escalated.escalation?.options, ['保留兼容层', '直接移除']);
  },
);

test('Stdio MCP Matter tools & pier matter CLI end-to-end', { timeout: 45_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-mcp-cli-'));
  const mock = createReactiveMockAdapter(dir);
  const leadRec = mock.addSession('CLI Lead Session', { activity: 'idle' });
  const service = new PierService([{ adapter: mock.adapter, source: dir }], () => true);
  const journal = new SendJournal(dir);
  const daemon = buildServer({
    service,
    journal,
    extensions: [createMattersExtension({ coalesceMs: 60 })],
  });
  const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
  const port = new URL(base).port;
  const env = { ...process.env, PIER_STATE_DIR: dir, PIER_PORT: port };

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
  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));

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

  const dispatchRes = await call('matter_dispatch', {
    matterId: subId,
    supervisorSessionId: leadId,
    agent: 'codex',
    cwd: dir,
    text: 'Verify MCP dispatch flow',
    goal: 'Verify dispatch',
    requestId: randomUUID(),
  });
  assert.equal(dispatchRes.isError, undefined);
  const childSessionId = (dispatchRes.structuredContent?.receipt as { sessionId: string })
    .sessionId;
  const delegationId = (dispatchRes.structuredContent?.delegation as { id: string }).id;
  assert.ok(childSessionId && delegationId);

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

  // 3. CLI: pier --help advertises skill self-discovery & pier skill print / path / install work
  const helpOut = await execFileAsync(process.execPath, [cliEntry, '--help'], { env });
  assert.match(helpOut.stdout, /pier skill print/);
  assert.match(helpOut.stdout, /pier skill install/);

  const printedSkill = await execFileAsync(process.execPath, [cliEntry, 'skill', 'print'], {
    env,
  });
  assert.match(printedSkill.stdout, /^---\nname: ai-pier/m);
  assert.match(printedSkill.stdout, /pier matter assign/);

  const fakeHome = await mkdtemp(join(tmpdir(), 'pier-skill-home-'));
  try {
    const installed = await execFileAsync(
      process.execPath,
      [cliEntry, 'skill', 'install', '--target', 'all'],
      { env: { ...env, HOME: fakeHome } },
    );
    const installOut = JSON.parse(installed.stdout) as { installed: string[] };
    assert.equal(installOut.installed.length, 3);
    for (const dest of installOut.installed) {
      const body = await readFile(dest, 'utf8');
      assert.match(body, /name: ai-pier/);
    }
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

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
      extensions: [createMattersExtension({ coalesceMs: 60 })],
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl: base, token: journal.token });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });

    // Seed Root Matter -> Sub Matter, shared memory, and collaborating sessions across the tree
    const root = await client.createMatter({ title: 'AI Pier Dev', summary: 'Core workspace' });
    await client.upsertMatterMemory(root.id, {
      key: 'design',
      title: 'Architecture Note',
      content: 'Keep native sessions clean.',
    });
    const sub = await client.createMatter({ title: 'Matters Feature', parentId: root.id });
    const allSeeded = (await client.list()).sessions;
    const rootLeadId = allSeeded.find((s) => s.nativeId === rootLeadRec.nativeId)!.id;
    const subWorkerId = allSeeded.find((s) => s.nativeId === subWorkerRec.nativeId)!.id;
    await client.assignSessionMatter(root.id, {
      sessionId: rootLeadId,
      role: 'coordinator',
      contextMode: 'organize',
    });
    await client.assignSessionMatter(sub.id, {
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
        matterContext: { matterId: sub.id, role: 'coordinator', contextMode: 'collaborate' },
      },
    );
    assert.ok(createdLead.sessionId);

    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);

    // 1. Both Matter tree AND standalone session sit side-by-side in Sidebar
    await page.waitForSelector('[data-testid="matter-tree"]');
    const sidebarText = await page.locator('aside.sidebar').textContent();
    assert.match(sidebarText ?? '', /AI Pier Dev/);
    assert.match(sidebarText ?? '', /Matters Feature/);
    assert.match(sidebarText ?? '', /Standalone Debug Session/);
    assert.match(sidebarText ?? '', /独立会话/);
    assert.match(sidebarText ?? '', /主控/);

    // 2. Open the collaborating coordinator session -> <pier-matter> XML is stripped from user bubble!
    await page.locator(`[data-session-id="${createdLead.sessionId}"]`).first().click();
    await page.waitForSelector('[data-testid="thread-matter-badge"]');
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
    await page.getByRole('tab', { name: /共享记忆/ }).click();
    const drawerText = await page.locator('[data-testid="matter-drawer"]').textContent();
    assert.match(drawerText ?? '', /继承自 AI Pier Dev/);
    assert.match(drawerText ?? '', /Keep native sessions clean\./);

    // 5. Standalone session remains pure and has NO matter badge in header
    await page.keyboard.press('Escape');
    const standaloneId = (await client.list()).sessions.find(
      (s) => s.nativeId === standaloneRec.nativeId,
    )!.id;
    await page.locator(`[data-session-id="${standaloneId}"]`).first().click();
    await page.waitForFunction(
      (expected) =>
        document.querySelector('[data-testid="thread-title"]')?.textContent?.includes(expected),
      'Standalone Debug Session',
    );
    assert.equal(await page.locator('[data-testid="thread-matter-badge"]').count(), 0);
  },
);
