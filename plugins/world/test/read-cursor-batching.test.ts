import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import {
  markSessionsReadBatched,
  readSessionReadCursorsBatched,
  WORLD_READ_CURSOR_BATCH_SIZE,
} from '../src/read-cursors.ts';
import { WorldStore } from '../src/store-sqlite.ts';
import { WorldEngine } from '../src/world-engine.ts';

function makeSession(index: number, updatedAt: string): Session {
  return {
    id: `codex.local.sess-${index}`,
    nativeId: `sess-${index}`,
    agent: 'codex',
    title: `Session ${index}`,
    cwd: `/tmp/workspace/proj-${index % 10}`,
    updatedAt,
    activity: { state: 'idle' },
  };
}

test('WorldEngine.buildSnapshot batches 1,250 sessions into 500 + 500 + 250 cursor reads with zero 400 degradation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-world-cursors-'));
  const store = new WorldStore(dir);

  const sessionUpdatedAt = '2026-12-25T10:00:00.000Z';
  const readAtAfterUpdate = '2026-12-25T11:00:00.000Z';
  const sessions: Session[] = [];
  const topology = new Map<string, SessionTopologyInfo>();
  const allCursors: Record<string, string> = {};

  for (let i = 0; i < 1250; i++) {
    const s = makeSession(i, sessionUpdatedAt);
    sessions.push(s);
    // Put a lead in the last batch (index 1240) to prove the 3rd batch's cursor actually takes effect!
    if (i === 0 || i === 600 || i === 1240) {
      topology.set(s.id, {
        groupId: `matter-${i}`,
        groupTitle: `Matter ${i}`,
        role: 'lead',
        isManagedChild: false,
      });
    }
    allCursors[s.id] = readAtAfterUpdate;
  }

  const readBatches: number[] = [];
  const markBatches: number[] = [];

  const unsupported = (name: string) => () => {
    throw new Error(`Unexpected host call: ${name}`);
  };
  const host: PierPluginServerHost = {
    stateDir: dir,
    options: {},
    workspace: unsupported('workspace'),
    onWorkspaceChange: unsupported('onWorkspaceChange'),
    captureSubject: unsupported('captureSubject'),
    requestAs: unsupported('requestAs'),
    watchEvents: unsupported('watchEvents'),
    registerAgentTool: unsupported('registerAgentTool'),
    registerRoutes: unsupported('registerRoutes'),
    registerWebSocket: unsupported('registerWebSocket'),
    issueStreamTicket: unsupported('issueStreamTicket'),
    consumeStreamTicket: unsupported('consumeStreamTicket'),
    listDevices: async () => [],
    getWorkspaceRole: unsupported('getWorkspaceRole'),
    callDevicePlugin: unsupported('callDevicePlugin'),
    openDeviceStream: unsupported('openDeviceStream'),
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions, issues: [] }),
    listSessions: async () => ({ sessions, issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [],
    registerAttentionProvider: unsupported('registerAttentionProvider'),
    emitPluginEvent: unsupported('emitPluginEvent'),
    onEvent: () => () => {},
    onHumanSend: unsupported('onHumanSend'),
    onHumanSendLifecycle: unsupported('onHumanSendLifecycle'),
    readOperation: unsupported('readOperation'),
    onSessionCreated: unsupported('onSessionCreated'),
    registerCreatePromptContributor: unsupported('registerCreatePromptContributor'),
    registerSendPromptContributor: unsupported('registerSendPromptContributor'),
    notifyWorkspaceChange: () => {},
    readSession: unsupported('readSession'),
    readSessionConfiguration: unsupported('readSessionConfiguration'),
    creationCapabilities: unsupported('creationCapabilities'),
    permissionModes: unsupported('permissionModes'),
    createSession: unsupported('createSession'),
    sendSystemMessage: unsupported('sendSystemMessage'),
    readSessionTopology: async () => topology,
    listAttention: async () => [],
    async readSessionReadCursors(options) {
      const ids = options?.sessionIds ?? [];
      if (ids.length > WORLD_READ_CURSOR_BATCH_SIZE) {
        throw new PierError(
          'invalid_request',
          `单次最多操作 ${WORLD_READ_CURSOR_BATCH_SIZE} 个会话的已读游标。`,
          400,
        );
      }
      readBatches.push(ids.length);
      const out: Record<string, string> = {};
      for (const id of ids) {
        if (allCursors[id]) out[id] = allCursors[id];
      }
      return out;
    },
    async markSessionsRead(ids) {
      if (ids.length > WORLD_READ_CURSOR_BATCH_SIZE) {
        throw new PierError(
          'invalid_request',
          `单次最多更新 ${WORLD_READ_CURSOR_BATCH_SIZE} 个会话的已读游标。`,
          400,
        );
      }
      markBatches.push(ids.length);
      return {};
    },
    log: () => {},
  };

  const engine = new WorldEngine(store, host);

  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const snapshot = await engine.buildSnapshot();
  assert.deepEqual(readBatches, [500, 500, 250]);
  assert.equal(snapshot.totals.totalSessions, 1250);
  assert.equal(snapshot.totals.leadCount, 3);
  assert.equal(
    snapshot.totals.unreadLeads,
    0,
    'all 3 leads across batches 1, 2, and 3 must have their read cursors merged and applied',
  );

  // Also verify markSessionsRead batches 1,250 IDs into 500 + 500 + 250
  await engine.markSessionsRead(
    { id: 'admin', role: 'admin' },
    sessions.map((s) => s.id),
  );
  assert.deepEqual(markBatches, [500, 500, 250]);
});

test('readSessionReadCursorsBatched and markSessionsReadBatched handle empty and <=500 inputs without extra calls', async () => {
  let readCalls = 0;
  const emptyRead = await readSessionReadCursorsBatched(
    async () => {
      readCalls += 1;
      return {};
    },
    { principalId: 'admin', sessionIds: [] },
  );
  assert.deepEqual(emptyRead, {});
  assert.equal(readCalls, 0);

  let markCalls = 0;
  await markSessionsReadBatched(
    async () => {
      markCalls += 1;
      return {};
    },
    [],
    { principalId: 'admin' },
  );
  assert.equal(markCalls, 0);

  const single = await readSessionReadCursorsBatched(
    async (opts) => {
      readCalls += 1;
      assert.equal(opts?.sessionIds?.length, 2);
      return { s1: '2026-12-25T10:00:00.000Z', s2: '2026-12-25T10:00:00.000Z' };
    },
    { principalId: 'admin', sessionIds: ['s1', 's2', 's1'] },
  );
  assert.equal(readCalls, 1);
  assert.equal(Object.keys(single).length, 2);
});
