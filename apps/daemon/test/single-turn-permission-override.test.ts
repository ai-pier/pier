import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError, type Adapter, type NativeSession, type ReplySettings } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { buildServer } from '../src/server.ts';

class PermissionMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly sessions = new Map<string, NativeSession>();
  readonly sent: Array<{ nativeId: string; text: string; permissionMode?: string }> = [];

  seed(nativeId: string, cwd: string) {
    this.sessions.set(nativeId, {
      nativeId,
      title: `Session ${nativeId}`,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
  }

  async list() {
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
    return s;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return {
      session,
      messages: [],
      turns: [],
      access: { mode: 'reply' as const },
    };
  }

  async permissionModes() {
    return [
      { id: 'auto', label: 'Auto', description: 'Auto mode', isDefault: true },
      { id: 'plan', label: 'Plan', description: 'Plan mode' },
      { id: 'full-access', label: 'Full', description: 'Full access' },
    ];
  }

  async send(nativeId: string, text: string, _images?: unknown, settings?: ReplySettings) {
    await this.lookup(nativeId);
    this.sent.push({ nativeId, text, permissionMode: settings?.permissionMode });
    return { nativeId, turnId: `turn-${this.sent.length}` };
  }
}

test('QA1-D005: single-turn send --permission-mode does not persist to session_permissions across turns or cold restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-qa1-d005-'));
  const adapter = new PermissionMockAdapter();
  adapter.seed('s1', dir);
  adapter.seed('s2', dir);
  const service = new PierService([{ adapter, source: dir }], () => true);
  const prefix = service.runtimeRoots().find(({ agent }) => agent === 'codex')!.sourcePrefix;
  const s1 = `${prefix}.s1`;
  const s2 = `${prefix}.s2`;

  let events = new EventStore(dir);
  let journal = new SendJournal(dir);
  let server = buildServer({ service, journal, events, plugins: [] });
  let baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  let client = new PierClient({ baseUrl, token: journal.token });

  try {
    // Set durable baseline preference on s1 to 'auto'.
    journal.rememberSessionPermissionMode(s1, 'auto');
    assert.equal(journal.sessionPermissionPreference(s1).mode, 'auto');
    const baselineRev = journal.sessionPermissionPreference(s1).revision;

    // 1. Single-turn override with permissionMode='plan'.
    await client.send(s1, 'single-turn-plan', '11111111-1111-4111-8111-111111111111', {
      settings: { permissionMode: 'plan' },
    });
    assert.equal(adapter.sent[0]?.permissionMode, 'plan');

    // Durable preference must remain 'auto' with unchanged revision.
    assert.deepEqual(journal.sessionPermissionPreference(s1), {
      mode: 'auto',
      revision: baselineRev,
    });

    // 2. Subsequent send without permissionMode uses durable 'auto', NOT 'plan'.
    await client.send(s1, 'next-turn-no-mode', '22222222-2222-4222-8222-222222222222');
    assert.equal(adapter.sent[1]?.permissionMode, 'auto');
    const prefBeforeInvalid = journal.sessionPermissionPreference(s1);
    assert.equal(prefBeforeInvalid.mode, 'auto');

    // 3. Invalid mode is rejected and does not mutate durable preference.
    await assert.rejects(
      client.send(s1, 'bogus', '33333333-3333-4333-8333-333333333333', {
        settings: { permissionMode: 'bogus-mode' },
      }),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.code === 'permission_mode_unavailable' &&
        err.status === 409,
    );
    assert.deepEqual(journal.sessionPermissionPreference(s1), prefBeforeInvalid);

    // 4. Cold restart: reopen fresh SendJournal from disk and verify durable preference is still 'auto'.
    await server.close();
    events.close();
    journal.close();

    events = new EventStore(dir);
    journal = new SendJournal(dir);
    assert.deepEqual(journal.sessionPermissionPreference(s1), prefBeforeInvalid);
    assert.equal(journal.sessionPermissionPreference(s2).mode, undefined);

    server = buildServer({ service, journal, events, plugins: [] });
    baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    client = new PierClient({ baseUrl, token: journal.token });

    await client.send(s1, 'cold-start-no-mode', '44444444-4444-4444-8444-444444444444');
    assert.equal(adapter.sent[2]?.permissionMode, 'auto');

    // 5. maxPermissionMode lock still blocks escalating single-turn override.
    journal.lockSessionPermissionMode(s1, 'plan');
    await assert.rejects(
      client.send(s1, 'escalate', '55555555-5555-4555-8555-555555555555', {
        settings: { permissionMode: 'full-access' },
      }),
    );

    // 6. S2 remains completely isolated.
    assert.equal(journal.sessionPermissionPreference(s2).mode, undefined);
  } finally {
    await server.close();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});
