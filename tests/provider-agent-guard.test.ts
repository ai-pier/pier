import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  nativeProviderId,
  providerAllowsAgent,
  type Adapter,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test('providerAllowsAgent is the single whitelist predicate for daemon and UI', () => {
  assert.equal(providerAllowsAgent(undefined, 'claude'), true);
  assert.equal(providerAllowsAgent({ agents: undefined }, 'claude'), true);
  assert.equal(providerAllowsAgent({ agents: [] }, 'claude'), true);
  assert.equal(providerAllowsAgent({ agents: ['claude'] }, undefined), true);
  assert.equal(providerAllowsAgent({ agents: ['claude'] }, 'claude'), true);
  assert.equal(providerAllowsAgent({ agents: ['claude'] }, 'alt-runtime'), false);
  assert.equal(providerAllowsAgent({ agents: ['claude', 'codex'] }, 'codex'), true);
  assert.equal(providerAllowsAgent({ agents: ['claude'] }, 'codex'), false);
});

test('ProviderStore defaultForWireApis honors the agents whitelist and list filter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-agent-guard-store-'));
  try {
    const store = new ProviderStore(dir, {});
    store.upsert({
      id: 'proxy-anthropic',
      label: 'Whitelisted Anthropic Proxy',
      wireApi: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:9',
      agents: ['claude'],
    });
    store.upsert({
      id: 'alt-anthropic',
      label: 'Universal Anthropic Proxy',
      wireApi: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:10',
    });
    store.setDefault('proxy-anthropic');

    // The whitelisted default still serves the agent inside its list.
    assert.equal(store.defaultForWireApis(['anthropic-messages'], 'claude'), 'proxy-anthropic');
    // It must not hijack a different runtime sharing the same wireApi.
    assert.equal(store.defaultForWireApis(['anthropic-messages'], 'alt-runtime'), undefined);
    // No agent context (legacy/internal callers) keeps the historical default.
    assert.equal(store.defaultForWireApis(['anthropic-messages']), 'proxy-anthropic');
    // Other wire APIs are unaffected.
    assert.equal(store.defaultForWireApis(['openai-responses'], 'claude'), undefined);

    // The daemon list filter uses the same whitelist semantics.
    const forClaude = store.list({ agent: 'claude' }).map((p) => p.id);
    assert.ok(forClaude.includes('proxy-anthropic'));
    assert.ok(forClaude.includes('alt-anthropic'));
    assert.ok(forClaude.includes(nativeProviderId));

    const forAlt = store.list({ agent: 'alt-runtime' }).map((p) => p.id);
    assert.ok(!forAlt.includes('proxy-anthropic'));
    assert.ok(forAlt.includes('alt-anthropic'));
    assert.ok(forAlt.includes(nativeProviderId));

    // A universal default applies to every agent.
    store.setDefault('alt-anthropic');
    assert.equal(store.defaultForWireApis(['anthropic-messages'], 'alt-runtime'), 'alt-anthropic');
    assert.equal(store.defaultForWireApis(['anthropic-messages'], 'claude'), 'alt-anthropic');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createSession does not inject a whitelisted default proxy for an outside agent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-agent-guard-create-'));
  const received: Record<string, ReplySettings | undefined> = {};
  const sessions = new Map<string, { nativeId: string; agent: string }>();
  const makeAdapter = (agent: string): Adapter => ({
    agent,
    supportedWireApis: ['anthropic-messages'],
    async list() {
      return [];
    },
    async lookup(id) {
      const found = sessions.get(id);
      if (!found) throw new Error('not_found');
      return {
        nativeId: found.nativeId,
        title: agent,
        cwd: root,
        updatedAt: new Date().toISOString(),
      };
    },
    async read(id) {
      const found = sessions.get(id);
      if (!found) throw new Error('not_found');
      return {
        session: {
          nativeId: found.nativeId,
          title: agent,
          cwd: root,
          updatedAt: new Date().toISOString(),
        },
        access: { mode: 'reply' as const },
        messages: [],
      };
    },
    async create(_cwd, _text, _images, settings) {
      received[agent] = settings;
      const nativeId = agent + '-native-' + randomUUID().slice(0, 8);
      sessions.set(nativeId, { nativeId, agent });
      return { nativeId };
    },
    async send(id) {
      return { nativeId: id };
    },
  });
  const claudeAdapter = makeAdapter('claude');
  const altAdapter = makeAdapter('alt-runtime');

  const providers = new ProviderStore(join(root, 'providers'), {});
  providers.upsert({
    id: 'proxy-anthropic',
    label: 'Whitelisted Anthropic Proxy',
    wireApi: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:9',
    agents: ['claude'],
  });
  providers.setDefault('proxy-anthropic');

  const service = new PierService(
    [
      { adapter: claudeAdapter, source: 'claude-fixture', identityNamespace: 'claude' },
      { adapter: altAdapter, source: 'alt-fixture', identityNamespace: 'alt' },
    ],
    ({ cwd }) => cwd === root,
  );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service, journal, providers });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl, token: journal.token });
  const claudeReceipt = await client.create('claude', root, 'claude message', randomUUID());
  const altReceipt = await client.create('alt-runtime', root, 'alt runtime message', randomUUID());

  assert.equal(received.claude?.provider, 'proxy-anthropic');
  assert.equal(received['alt-runtime']?.provider, undefined);
  assert.ok(claudeReceipt.sessionId);
  assert.ok(altReceipt.sessionId);
  // Both creations persist; the provider decision above is the createSession boundary.
  const claudeDetail = await client.read(claudeReceipt.sessionId);
  assert.equal(claudeDetail.session.agent, 'claude');
});
