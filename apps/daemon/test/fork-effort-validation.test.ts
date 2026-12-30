import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError, type Adapter, type NativeSession, type ReplyModels } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { buildServer } from '../src/server.ts';

function makeForkAdapter(dir: string, catalog: ReplyModels) {
  let forkCalls = 0;
  const receivedEfforts: Array<string | undefined> = [];
  const sessions = new Map<string, NativeSession>([
    [
      'src-1',
      {
        nativeId: 'src-1',
        title: 'Source Session',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
    ],
  ]);

  const adapter: Adapter = {
    agent: 'qafork',
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId: string) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'not found', 404);
      return s;
    },
    async read(nativeId: string) {
      const session = await this.lookup(nativeId);
      return {
        session,
        messages: [],
        turns: [],
        canFork: true,
        access: { mode: 'reply' as const },
      };
    },
    async createModels() {
      return catalog;
    },
    async replyModels() {
      return catalog;
    },
    async send(nativeId: string) {
      return { nativeId, turnId: 't1' };
    },
    async fork(nativeId: string, options) {
      forkCalls += 1;
      receivedEfforts.push(options?.settings?.effort);
      const createdId = `${nativeId}-fork-${forkCalls}`;
      sessions.set(createdId, {
        nativeId: createdId,
        title: 'Forked',
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId: createdId, turnId: 'f1' };
    },
  };

  return { adapter, sessions, receivedEfforts, forkCalls: () => forkCalls };
}

test('QA1-D006: HTTP fork rejects unsupported and bogus effort with 409 reply_settings_invalid before creating native session, and normalizes valid effort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-fork-effort-d006-'));
  const unsupportedMock = makeForkAdapter(dir, {
    controls: { model: true, effort: false },
    models: [{ id: 'no-effort-model', name: 'No Effort', isDefault: true, efforts: [] }],
  });
  const supportedMock = makeForkAdapter(dir, {
    controls: { model: true, effort: true },
    models: [
      {
        id: 'effort-model',
        name: 'Effort Model',
        efforts: [
          { id: 'low', description: 'Low' },
          { id: 'high', description: 'High' },
        ],
      },
    ],
  });
  // Use distinct agent names so both bindings coexist cleanly.
  Object.defineProperty(supportedMock.adapter, 'agent', { value: 'qafork2' });

  const service = new PierService(
    [
      { adapter: unsupportedMock.adapter, source: dir },
      { adapter: supportedMock.adapter, source: dir },
    ],
    () => true,
  );
  const events = new EventStore(dir);
  const journal = new SendJournal(dir);
  const server = buildServer({ service, journal, events, plugins: [] });

  try {
    const roots = service.runtimeRoots();
    const unsupportedPrefix = roots.find((r) => r.agent === 'qafork')!.sourcePrefix;
    const supportedPrefix = roots.find((r) => r.agent === 'qafork2')!.sourcePrefix;

    // 1. Runtime with controls.effort=false rejects explicit --effort low with 409 and 0 native forks.
    const res1 = await server.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(`${unsupportedPrefix}.src-1`)}/fork`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        requestId: '11111111-1111-4111-8111-111111111111',
        text: 'fork unsupported',
        settings: { effort: 'low' },
      },
    });
    assert.equal(res1.statusCode, 409);
    assert.equal((res1.json() as { error: { code: string } }).error.code, 'reply_settings_invalid');
    assert.equal(unsupportedMock.forkCalls(), 0);
    assert.equal(unsupportedMock.sessions.size, 1);

    // 2. Runtime supporting effort rejects bogus effort BoGuS with 409 and 0 native forks.
    const res2 = await server.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(`${supportedPrefix}.src-1`)}/fork`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        requestId: '22222222-2222-4222-8222-222222222222',
        text: 'fork bogus',
        settings: { effort: 'BoGuS' },
      },
    });
    assert.equal(res2.statusCode, 409);
    assert.equal((res2.json() as { error: { code: string } }).error.code, 'reply_settings_invalid');
    assert.equal(supportedMock.forkCalls(), 0);
    assert.equal(supportedMock.sessions.size, 1);

    // 3. Valid uppercase LOW on single-model catalog without isDefault succeeds and normalizes to 'low'.
    const res3 = await server.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(`${supportedPrefix}.src-1`)}/fork`,
      headers: { authorization: `Bearer ${journal.token}` },
      payload: {
        requestId: '33333333-3333-4333-8333-333333333333',
        text: 'fork valid',
        settings: { effort: 'LOW' },
      },
    });
    assert.equal(res3.statusCode, 200);
    assert.equal(supportedMock.forkCalls(), 1);
    assert.equal(supportedMock.receivedEfforts[0], 'low');
  } finally {
    await server.close();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});
