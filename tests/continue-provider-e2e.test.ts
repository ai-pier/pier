import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  sessionMentionLimits,
  type Adapter,
  type NativeSession,
  type ReplySettings,
  type Session,
  type SessionMention,
} from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { cleanMentionTitle, sessionToMention } from '../apps/web/src/mention-text.ts';
import {
  buildContinuePromptText,
  CONTINUE_CWD_MAX_CHARS,
  CONTINUE_PROMPT_MAX_CHARS,
  validateContinueSubmission,
} from '../apps/web/src/escape-continuation.ts';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('timed out waiting for Hub/DeviceNode condition');
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function createHubAndNodeFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pier-continue-boundary-e2e-'));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const workDir = join(root, 'work');
  await mkdir(hubDir, { recursive: true, mode: 0o700 });
  await mkdir(nodeDir, { recursive: true, mode: 0o700 });
  await chmod(hubDir, 0o700);
  await chmod(nodeDir, 0o700);
  await mkdir(workDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const localCreates: Array<{ cwd: string; text: string; settings?: ReplySettings }> = [];
  const remoteCreates: Array<{ cwd: string; text: string; settings?: ReplySettings }> = [];

  const localSessions = new Map<string, NativeSession>([
    [
      'local-src-1',
      {
        nativeId: 'local-src-1',
        title: 'Local source session for summary',
        cwd: workDir,
        updatedAt: '2026-12-30T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);

  const remoteSessions = new Map<string, NativeSession>([
    [
      'remote-src-1',
      {
        nativeId: 'remote-src-1',
        title: 'Remote source session for summary',
        cwd: workDir,
        updatedAt: '2026-12-30T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);

  const makeAdapter = (
    sessions: Map<string, NativeSession>,
    creates: Array<{ cwd: string; text: string; settings?: ReplySettings }>,
    prefix: string,
  ): Adapter => ({
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    list: async () => [...sessions.values()],
    lookup: async (nativeId) => {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('missing');
      return s;
    },
    read: async (nativeId) => {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('missing');
      return {
        session: s,
        messages: [
          { id: 'u1', role: 'user', text: 'Investigate build pipeline issue.' },
          {
            id: 'a1',
            role: 'assistant',
            text: 'Summary: reproduced error on step 2 and prepared a clean fix with unit tests.',
          },
        ],
        access: { mode: 'reply' },
      };
    },
    create: async (cwd, text, _images, settings) => {
      creates.push({ cwd, text, settings });
      const nativeId = `${prefix}-created-${creates.length}`;
      sessions.set(nativeId, {
        nativeId,
        title: 'Created session',
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `turn-${creates.length}` };
    },
    send: async (nativeId) => ({ nativeId, turnId: 'turn-send' }),
  });

  const hubJournal = new SendJournal(hubDir);
  const hubStore = new DevicesStore(hubDir, 'Hub');
  const hub = new DeviceHub(hubStore);
  const hubService = new FederatedService(
    [{ adapter: makeAdapter(localSessions, localCreates, 'local'), source: join(hubDir, 'src') }],
    () => true,
    hub,
    hubJournal,
  );
  const hubNode = new DeviceNode(hubStore, hubService, hubJournal);
  const hubProviders = new ProviderStore(join(hubDir, 'providers'), {});
  const hubServer = buildServer({
    service: hubService,
    journal: hubJournal,
    providers: hubProviders,
    hub,
    node: hubNode,
  });
  const address = await hubServer.listen({ host: '127.0.0.1', port: 0 });
  await hubNode.start();

  const nodeJournal = new SendJournal(nodeDir);
  const nodeStore = new DevicesStore(nodeDir, 'Node');
  const nodeHub = new DeviceHub(nodeStore);
  const nodeService = new FederatedService(
    [
      {
        adapter: makeAdapter(remoteSessions, remoteCreates, 'remote'),
        source: join(nodeDir, 'src'),
      },
    ],
    () => true,
    nodeHub,
    nodeJournal,
  );
  const nodeProviders = new ProviderStore(join(nodeDir, 'providers'), {});
  const nodeClient = new DeviceNode(nodeStore, nodeService, nodeJournal, nodeProviders);
  const nodeServer = buildServer({
    service: nodeService,
    journal: nodeJournal,
    providers: nodeProviders,
    hub: nodeHub,
    node: nodeClient,
  });
  const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
  await nodeClient.start();

  t.after(async () => {
    await nodeClient.close();
    await hubNode.close();
    await nodeServer.close();
    await hubServer.close();
    nodeJournal.close();
    hubJournal.close();
    nodeStore.close();
    hubStore.close();
    await nodeProviders.close();
    await hubProviders.close();
  });

  const hubToken = hubJournal.token;
  const client = new PierClient({ baseUrl: address, token: hubToken });
  const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
  const { link } = await client.deviceInvitation(address);
  await nodeApi.joinDevice(link);
  const deviceId = nodeStore.id;
  await waitFor(() => hub.online(deviceId));
  await waitFor(async () => {
    const ids = (await client.list()).sessions.map((s) => s.nativeId);
    return ids.includes('local-src-1') && ids.includes('remote-src-1');
  });

  const listed = await client.list();
  const localSource = listed.sessions.find((s) => s.nativeId === 'local-src-1');
  const remoteSource = listed.sessions.find((s) => s.nativeId === 'remote-src-1');
  assert.ok(localSource, 'local source session should be listed');
  assert.ok(remoteSource, 'remote source session should be listed');

  return {
    address,
    hubToken,
    client,
    deviceId,
    workDir,
    localSource,
    remoteSource,
    localCreates,
    remoteCreates,
  };
}

test('A01-A03: mention title surrogate-safe truncation, optional field omission, and prompt/cwd pre-submit validation', () => {
  assert.equal(sessionMentionLimits.titleChars, 120);
  assert.equal(sessionMentionLimits.deviceNameChars, 128);
  assert.equal(sessionMentionLimits.cwdChars, 1024);

  // 119 / 120 / 121 / 2000 chars + newlines + pipes + Chinese + emoji surrogate pair at boundary 119..120
  const exact119 = 'a'.repeat(119);
  const exact120 = 'b'.repeat(120);
  const over121 = 'c'.repeat(121);
  const emojiBoundary = '中'.repeat(119) + '🚀' + '尾'.repeat(10);
  const noisyLong = `第一行\n第二行\t|第三段|${'文'.repeat(1980)}🎉`;

  assert.equal(cleanMentionTitle(exact119).length, 119);
  assert.equal(cleanMentionTitle(exact120).length, 120);
  assert.equal(cleanMentionTitle(over121).length, 120);

  const cleanedEmoji = cleanMentionTitle(emojiBoundary);
  assert.ok(cleanedEmoji.length <= 120, `expected <= 120, got ${cleanedEmoji.length}`);
  assert.equal(cleanedEmoji.length, 119, 'must not split trailing surrogate pair at index 119');
  assert.equal(hasLoneSurrogate(cleanedEmoji), false);

  const cleanedNoisy = cleanMentionTitle(noisyLong);
  assert.ok(cleanedNoisy.length <= 120);
  assert.equal(hasLoneSurrogate(cleanedNoisy), false);
  assert.ok(!cleanedNoisy.includes('\n') && !cleanedNoisy.includes('|'));
  assert.ok(cleanedNoisy.includes('／'));

  // deviceName 128 vs 129, mention.cwd 1024 vs 1025
  const baseSession: Session = {
    id: 'codex.000000000000000000000001.src',
    nativeId: 'src',
    agent: 'codex',
    title: noisyLong,
    cwd: '/' + 'd'.repeat(1023),
    updatedAt: '2026-12-30T00:00:00.000Z',
    activity: { state: 'idle' },
    device: { id: 'dev-1', name: 'n'.repeat(128), online: true },
  };
  const atLimit = sessionToMention(baseSession, { mode: 'summary', fallbackDeviceName: false });
  assert.equal(atLimit.mode, 'summary');
  assert.equal(atLimit.deviceName?.length, 128);
  assert.equal(atLimit.cwd?.length, 1024);
  assert.equal(atLimit.title, cleanedNoisy);

  const overLimit = sessionToMention(
    {
      ...baseSession,
      cwd: '/' + 'd'.repeat(1024),
      device: { id: 'dev-1', name: 'n'.repeat(129), online: true },
    },
    { mode: 'summary', fallbackDeviceName: false },
  );
  assert.equal(overLimit.deviceName, undefined, 'over-128 deviceName must be omitted');
  assert.equal(overLimit.cwd, undefined, 'over-1024 mention cwd must be omitted, not truncated');

  // Top-level cwd 4096 vs 4097 and promptText 63999 / 64000 / 64001
  assert.equal(
    validateContinueSubmission({
      promptText: 'x'.repeat(CONTINUE_PROMPT_MAX_CHARS - 1),
      cwd: '/' + 'p'.repeat(CONTINUE_CWD_MAX_CHARS - 1),
      isEn: true,
    }),
    undefined,
  );
  assert.equal(
    validateContinueSubmission({
      promptText: 'x'.repeat(CONTINUE_PROMPT_MAX_CHARS),
      cwd: '/' + 'p'.repeat(CONTINUE_CWD_MAX_CHARS - 1),
      isEn: true,
    }),
    undefined,
  );
  const promptTooLong = validateContinueSubmission({
    promptText: 'x'.repeat(CONTINUE_PROMPT_MAX_CHARS + 1),
    cwd: '/tmp/work',
    isEn: false,
  });
  assert.ok(promptTooLong && promptTooLong.includes('64000'));
  const cwdTooLong = validateContinueSubmission({
    promptText: 'hello',
    cwd: '/' + 'p'.repeat(CONTINUE_CWD_MAX_CHARS),
    isEn: false,
  });
  assert.ok(cwdTooLong && cwdTooLong.includes('4096'));
});

test('A04-A09: real Hub + paired DeviceNode continue boundaries, expanded > 64000 pre-check, raw schema 400 rejection, and requestId idempotency', async (t) => {
  const fx = await createHubAndNodeFixture(t);

  // 1. Long noisy title with emoji -> local POST /api/sessions & remote POST /api/workspace/sessions succeed
  const longTitle = `Matter上下文\n标题|超长测试|${'字'.repeat(110)}🚀${'尾'.repeat(1900)}`;
  const localMention = sessionToMention(
    { ...fx.localSource, title: longTitle, device: undefined },
    { mode: 'summary', fallbackDeviceName: false },
  );
  assert.ok((localMention.title?.length ?? 0) <= 120);
  assert.equal(hasLoneSurrogate(localMention.title ?? ''), false);
  const localPrompt = buildContinuePromptText({
    sourceTitle: localMention.title,
    sourceSessionId: fx.localSource.id,
    instruction: 'Continue remaining fix',
    isEn: false,
  });
  const localReqId = randomUUID();
  const localReceipt = await fx.client.create('codex', fx.workDir, localPrompt, localReqId, {
    mentions: [localMention],
    sourceSessionId: fx.localSource.id,
    lineageKind: 'switch-runtime',
  });
  assert.ok(localReceipt.sessionId);
  assert.equal(fx.localCreates.length, 1);

  // Idempotent double-submit with same requestId creates only once
  const localReplay = await fx.client.create('codex', fx.workDir, localPrompt, localReqId, {
    mentions: [localMention],
    sourceSessionId: fx.localSource.id,
    lineageKind: 'switch-runtime',
  });
  assert.equal(localReplay.sessionId, localReceipt.sessionId);
  assert.equal(fx.localCreates.length, 1);

  // Remote workspace session creation with overlong title + overlong deviceName omitted
  const remoteMention = sessionToMention(
    {
      ...fx.remoteSource,
      title: longTitle,
      device: { id: fx.deviceId, name: 'R'.repeat(129), online: true },
    },
    { mode: 'summary', fallbackDeviceName: false },
  );
  assert.equal(remoteMention.deviceName, undefined);
  const remoteReqId = randomUUID();
  const remoteReceipt = await fx.client.createWorkspaceSession({
    deviceId: fx.deviceId,
    agent: 'codex',
    cwd: fx.workDir,
    text: localPrompt,
    requestId: remoteReqId,
    mentions: [remoteMention],
    sourceSessionId: fx.remoteSource.id,
    lineageKind: 'switch-runtime',
  });
  assert.ok(remoteReceipt.sessionId);
  assert.equal(fx.remoteCreates.length, 1);

  // Remote idempotent replay with same requestId creates only once
  const remoteReplay = await fx.client.createWorkspaceSession({
    deviceId: fx.deviceId,
    agent: 'codex',
    cwd: fx.workDir,
    text: localPrompt,
    requestId: remoteReqId,
    mentions: [remoteMention],
    sourceSessionId: fx.remoteSource.id,
    lineageKind: 'switch-runtime',
  });
  assert.equal(remoteReplay.sessionId, remoteReceipt.sessionId);
  assert.equal(fx.remoteCreates.length, 1);

  // 2. Raw text <= 64000, but expanding mention summary pushes finalText > 64000 ->
  //    rejected with 400 invalid_request on BOTH local and remote, with 0 side effects on remote node!
  const nearLimitText = 'k'.repeat(63_950);
  await assert.rejects(
    () =>
      fx.client.create('codex', fx.workDir, nearLimitText, randomUUID(), {
        mentions: [localMention],
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 400 && err.code === 'invalid_request',
  );
  assert.equal(
    fx.localCreates.length,
    1,
    'local adapter must not be called when expanded text > 64000',
  );

  await assert.rejects(
    () =>
      fx.client.createWorkspaceSession({
        deviceId: fx.deviceId,
        agent: 'codex',
        cwd: fx.workDir,
        text: nearLimitText,
        requestId: randomUUID(),
        mentions: [remoteMention],
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 400 && err.code === 'invalid_request',
  );
  assert.equal(
    fx.remoteCreates.length,
    1,
    'remote DeviceNode must have zero creation side effects when expanded text > 64000',
  );

  // 3. Bypass UI: raw over-limit mention payloads (title=121, deviceName=129, mention.cwd=1025) MUST still fail 400
  const invalidMentions: SessionMention[] = [
    { sessionId: fx.localSource.id, title: 't'.repeat(121), mode: 'summary' },
    { sessionId: fx.localSource.id, title: 'ok', deviceName: 'd'.repeat(129), mode: 'summary' },
    { sessionId: fx.localSource.id, title: 'ok', cwd: '/' + 'c'.repeat(1024), mode: 'summary' },
  ];
  for (const badMention of invalidMentions) {
    const localRes = await fetch(`${fx.address}/api/sessions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fx.hubToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        agent: 'codex',
        cwd: fx.workDir,
        text: 'hello',
        requestId: randomUUID(),
        mentions: [badMention],
      }),
    });
    assert.equal(localRes.status, 400, `local schema must reject ${JSON.stringify(badMention)}`);

    const remoteRes = await fetch(`${fx.address}/api/workspace/sessions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fx.hubToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        deviceId: fx.deviceId,
        agent: 'codex',
        cwd: fx.workDir,
        text: 'hello',
        requestId: randomUUID(),
        mentions: [badMention],
      }),
    });
    assert.equal(remoteRes.status, 400, `remote schema must reject ${JSON.stringify(badMention)}`);
  }
  assert.equal(fx.localCreates.length, 1);
  assert.equal(fx.remoteCreates.length, 1);
});
