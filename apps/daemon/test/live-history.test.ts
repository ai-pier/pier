import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Adapter, Message, NativeSession } from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { PierService } from '@ai-pier/core/service';
import { PierClient } from '@ai-pier/sdk';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { buildServer } from '../src/server.ts';

test('cold Web and agent reads preserve current progress after a branch and compaction', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pier-live-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const oldAt = '2026-01-01T00:01:00.000Z';
  const currentAt = '2026-01-01T00:17:00.000Z';
  const freshAt = '2026-01-01T00:18:00.000Z';
  const turnId = 'long-turn';
  const submission = 'active-input';
  const session: NativeSession = {
    nativeId: 'native',
    cwd: directory,
    title: 'Long running job',
    updatedAt: currentAt,
    activity: { state: 'running' },
  };
  const rows: Message[] = [
    { id: 'prompt', sourceMessageId: submission, turnId, role: 'user', text: 'Run the job' },
    {
      id: 'compacted',
      turnId,
      role: 'system',
      at: currentAt,
      text: '',
      presentation: { kind: 'notice', title: 'Context compacted' },
    },
    ...Array.from(
      { length: 750 },
      (_, index): Message => ({
        id: 'progress-' + index,
        turnId,
        role: 'assistant',
        phase: 'commentary',
        at: currentAt,
        text: 'Job progress ' + index,
      }),
    ),
    {
      id: 'verify',
      turnId,
      role: 'tool',
      at: currentAt,
      text: '',
      presentation: { kind: 'tool', name: 'Verify download', status: 'running' },
    },
  ];
  const adapter: Adapter = {
    agent: 'fixture',
    async list() {
      return [session];
    },
    async lookup() {
      return session;
    },
    async read() {
      return { session, access: { mode: 'reply' }, messages: [...rows] };
    },
    async send() {
      assert.fail('read-only test');
    },
  };
  const createService = () => new PierService([{ adapter, source: 'fixture' }], () => true);
  const original = createService();
  const {
    sessions: [scope],
  } = await original.localList();
  await original.close();
  const seed = new EventStore(directory);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(oldAt) });
  try {
    seed.stream(scope, submission, { type: 'start', messageId: 'old', text: 'old branch output' });
    seed.stream(scope, submission, {
      type: 'complete',
      messageId: 'old',
      sourceMessageId: 'abandoned-assistant',
    });
    seed.stream(scope, submission, {
      type: 'start',
      messageId: 'unconfirmed',
      text: 'old preview',
    });
    seed.stream(scope, 'abandoned-input', { type: 'start', messageId: 'orphan', text: 'stale' });
    seed.stream(scope, 'abandoned-input', { type: 'interrupted' });
  } finally {
    t.mock.timers.reset();
    seed.close();
  }

  const journal = new SendJournal(directory);
  const events = new EventStore(directory);
  const server = buildServer({ journal, events, service: createService(), logLevel: 'silent' });
  try {
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: journal.token });
    const detail = await client.read(scope.id, { recentTurns: 1 });
    assert.equal(detail.messages.length, rows.length + 2);
    assert.deepEqual(
      detail.messages.slice(0, 4).map(({ id }) => id),
      ['prompt', 'live:active-input:old', 'live:active-input:unconfirmed', 'compacted'],
    );
    assert.equal(detail.messages.at(-1)?.id, 'verify');
    assert.equal(detail.pendingOutputs, undefined);

    const conversation = await client.readConversation(scope.id, { turns: 1 });
    assert.ok(conversation.changed);
    const summary = conversation.conversation.exchanges[0].messages;
    assert.deepEqual(
      summary.slice(-2).map(({ id }) => id),
      ['progress-749', 'verify'],
    );
    assert.ok(summary.every(({ provisional }) => !provisional));

    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(freshAt) });
    try {
      events.stream(scope, submission, { type: 'start', messageId: 'fresh', text: 'checking' });
    } finally {
      t.mock.timers.reset();
    }
    const live = await client.readLive(scope.id);
    assert.equal(
      live.messages.find(({ turnId }) => turnId === 'abandoned-input')?.streamInterrupted,
      true,
    );
    const projected = applyLiveConversation(detail, live);
    assert.equal(projected.messages.at(-1)?.id, 'live:active-input:fresh');
    assert.equal(projected.pendingOutputs, undefined);

    const sourceMessageId = 'fresh-assistant';
    events.stream(scope, submission, { type: 'complete', messageId: 'fresh', sourceMessageId });
    rows.push({
      id: 'fresh-native',
      sourceMessageId,
      turnId,
      role: 'assistant',
      at: freshAt,
      text: 'checked',
    });
    assert.equal((await client.read(scope.id)).messages.at(-1)?.id, 'fresh-native');
    assert.ok(
      (await client.readLive(scope.id)).messages.every(
        ({ sourceMessageId: id }) => id !== sourceMessageId,
      ),
    );
  } finally {
    await server.close();
    events.close();
  }
});
