import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  PierError,
  type Adapter,
  type Message,
  type ReplyImage,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { callWithRestartBackoff, isLocalConnectionRefused } from '../apps/daemon/src/agent-mcp.ts';
import { PierClientError } from '../packages/sdk/src/index.ts';

test(
  'stdio MCP client discovers, reads, sends to, and checks one authorized original session',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-mcp-'));
    const nativeId = randomUUID();
    const session = { nativeId, cwd: dir, title: 'MCP fixture', updatedAt: '2026-01-01T00:00:00Z' };
    const messages: Message[] = [{ id: 'origin', role: 'user', text: 'Initial question' }];
    let sends = 0;
    let scans = 0;
    const adapter: Adapter = {
      agent: 'claude',
      list: async () => {
        scans++;
        return [session];
      },
      lookup: async (id) => {
        assert.equal(id, nativeId);
        return session;
      },
      read: async (id) => {
        assert.equal(id, nativeId);
        return { session, access: { mode: 'reply' }, messages: [...messages] };
      },
      send: async (id, text) => {
        assert.equal(id, nativeId);
        sends++;
        messages.push({ id: 'user-followup', role: 'user', text });
        return { nativeId };
      },
    };
    const service = new PierService([{ adapter, source: dir }], () => true);
    const journal = new SendJournal(dir);
    const daemon = buildServer({ service, journal });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url)), 'mcp'],
      env: { PIER_STATE_DIR: dir, PIER_PORT: new URL(base).port },
      stderr: 'pipe',
    });
    const mcp = new Client({ name: 'independent-stdio-host', version: '1' });
    t.after(async () => {
      await mcp.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });
    await mcp.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) =>
      CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
    const { tools } = await mcp.listTools();
    const mutatingTools = new Set([
      'provider_remove',
      'provider_upsert',
      'route_preference_delete',
      'route_preference_reset',
      'route_preference_set',
      'session_fork',
      'session_send',
      'session_share_create',
      'session_share_revoke',
      'workspace_session_create',
    ]);
    const nonIdempotentTools = new Set(['session_share_create']);
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'operation_get',
      'provider_models',
      'provider_probe',
      'provider_remove',
      'provider_upsert',
      'providers_list',
      'route_preference_delete',
      'route_preference_list',
      'route_preference_reset',
      'route_preference_set',
      'route_recommend',
      'session_fork',
      'session_read',
      'session_send',
      'session_share_create',
      'session_share_revoke',
      'session_shares_list',
      'session_wait',
      'sessions_find',
      'workspace_devices',
      'workspace_session_create',
    ]);
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, !mutatingTools.has(tool.name));
      assert.equal(tool.annotations?.idempotentHint, !nonIdempotentTools.has(tool.name));
    }
    const find = await call('sessions_find', { query: 'MCP', agent: 'claude', limit: 1 });
    const [{ id: sessionId }] = (await service.list()).sessions;
    assert.equal(find.isError, undefined);
    assert.equal((find.structuredContent?.sessions as { id: string }[])[0].id, sessionId);
    const scansBeforeCacheRead = scans;
    const workspace = (await call('workspace_devices', {})).structuredContent;
    assert.deepEqual(workspace?.devices, [
      {
        id: workspace?.workspaceId,
        name: workspace?.workspaceId,
        role: 'center',
        online: true,
        sessionCount: 1,
      },
    ]);
    assert.deepEqual(
      (await call('workspace_devices', { ifRevision: workspace?.revision })).structuredContent,
      { changed: false, revision: workspace?.revision },
    );
    const matchingRevision = find.structuredContent?.revision;
    assert.deepEqual(
      (
        await call('sessions_find', {
          query: '  ＭＣＰ  ',
          agent: 'claude',
          limit: 1,
          ifRevision: matchingRevision,
        })
      ).structuredContent,
      { changed: false, revision: matchingRevision },
    );
    assert.equal(
      scans,
      scansBeforeCacheRead,
      'directory lookups use the published catalog without scanning native sessions',
    );
    const first = await call('session_read', { sessionId, turns: 1 });
    assert.equal(first.structuredContent?.changed, true);
    assert.match(JSON.stringify(first.structuredContent?.conversation), /Initial question/);
    const revision = first.structuredContent?.revision;
    const same = await call('session_read', { sessionId, turns: 1, ifRevision: revision });
    assert.deepEqual(same.structuredContent, { changed: false, revision });

    const requestId = randomUUID(),
      text = 'Follow up via MCP';
    const send = await call('session_send', { sessionId, text, requestId });
    assert.deepEqual(send.structuredContent, { sessionId, requestId, receipt: { nativeId } });
    assert.deepEqual(
      (await call('session_send', { sessionId, text, requestId })).structuredContent,
      send.structuredContent,
    );
    assert.equal(sends, 1);
    const updated = await call('session_read', { sessionId, turns: 1, ifRevision: revision });
    assert.equal(updated.structuredContent?.changed, true);
    assert.match(JSON.stringify(updated.structuredContent?.conversation), /Follow up via MCP/);
    const waited = await call('session_wait', {
      sessionId,
      until: 'any_change',
      afterCursor: 0,
      timeoutSeconds: 5,
    });
    assert.equal(waited.isError, undefined);
    assert.equal(waited.structuredContent?.matched, true);
    assert.equal(waited.structuredContent?.timedOut, false);
    assert.equal(waited.structuredContent?.sessionId, sessionId);
    const operation = (await call('operation_get', { requestId })).structuredContent;
    assert.equal(operation?.state, 'completed');
    assert.equal(operation?.sessionId, sessionId);
    assert.equal(operation?.requestId, requestId);

    const conflict = await call('session_send', {
      sessionId,
      text: 'A distinct action',
      requestId,
    });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent?.requestId, requestId);
    const error = conflict.structuredContent?.error as Record<string, unknown>;
    assert.equal(error.code, 'request_conflict');
    assert.equal(error.httpStatus, 409);
    assert.equal(typeof error.httpRequestId, 'string');
    assert.notEqual(error.httpRequestId, requestId);
    const missing = await call('session_send', { sessionId, text });
    assert.equal(missing.isError, true);
    assert.equal(sends, 1);
  },
);

test(
  'stdio MCP session_send forwards local imagePaths, supports image-only sends, and validates image files',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-mcp-img-'));
    const imgId = randomUUID();
    const noImgId = randomUUID();
    const imgSession = {
      nativeId: imgId,
      cwd: dir,
      title: 'Image Target',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const noImgSession = {
      nativeId: noImgId,
      cwd: dir,
      title: 'Text Only Target',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const received: Array<{ text: string; images?: readonly ReplyImage[] }> = [];
    const imageAdapter: Adapter = {
      agent: 'claude',
      supportsImageInput: true,
      list: async () => [imgSession],
      lookup: async () => imgSession,
      read: async () => ({ session: imgSession, access: { mode: 'reply' }, messages: [] }),
      send: async (id, text, images) => {
        assert.equal(id, imgId);
        received.push({ text, images });
        return { nativeId: imgId };
      },
    };
    const textOnlyAdapter: Adapter = {
      agent: 'codex',
      supportsImageInput: false,
      list: async () => [noImgSession],
      lookup: async () => noImgSession,
      read: async () => ({ session: noImgSession, access: { mode: 'reply' }, messages: [] }),
      send: async (id) => ({ nativeId: id }),
    };

    const png1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const png2 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const imgPath1 = join(dir, 'one.png');
    const imgPath2 = join(dir, 'two.png');
    const badFile = join(dir, 'notes.txt');
    await writeFile(imgPath1, png1);
    await writeFile(imgPath2, png2);
    await writeFile(badFile, 'not a png');

    const service = new PierService(
      [
        { adapter: imageAdapter, source: join(dir, 'img-src') },
        { adapter: textOnlyAdapter, source: join(dir, 'text-src') },
      ],
      () => true,
    );
    const journal = new SendJournal(dir);
    const daemon = buildServer({ service, journal });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url)), 'mcp'],
      env: { PIER_STATE_DIR: dir, PIER_PORT: new URL(base).port },
      stderr: 'pipe',
    });
    const mcp = new Client({ name: 'mcp-image-host', version: '1' });
    t.after(async () => {
      await mcp.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });
    await mcp.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) =>
      CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));

    const listed = (await service.list()).sessions;
    const imgSessionId = listed.find((s) => s.nativeId === imgId)!.id;
    const noImgSessionId = listed.find((s) => s.nativeId === noImgId)!.id;

    // 1. Send text + local image path, replay idempotently, and detect conflict on changed image.
    const req1 = randomUUID();
    const sent = await call('session_send', {
      sessionId: imgSessionId,
      text: 'Inspect this screenshot',
      imagePaths: [imgPath1],
      requestId: req1,
    });
    assert.equal(sent.isError, undefined);
    assert.equal(received.length, 1);
    assert.equal(received[0].text, 'Inspect this screenshot');
    assert.deepEqual(received[0].images, [
      { mediaType: 'image/png', data: png1.toString('base64') },
    ]);

    const replay = await call('session_send', {
      sessionId: imgSessionId,
      text: 'Inspect this screenshot',
      imagePaths: [imgPath1],
      requestId: req1,
    });
    assert.equal(replay.isError, undefined);
    assert.equal(received.length, 1);

    const conflict = await call('session_send', {
      sessionId: imgSessionId,
      text: 'Inspect this screenshot',
      imagePaths: [imgPath2],
      requestId: req1,
    });
    assert.equal(conflict.isError, true);
    assert.equal(
      (conflict.structuredContent?.error as Record<string, unknown>).code,
      'request_conflict',
    );

    // 2. Image-only send (no text).
    const imgOnly = await call('session_send', {
      sessionId: imgSessionId,
      imagePaths: [imgPath2],
      requestId: randomUUID(),
    });
    assert.equal(imgOnly.isError, undefined);
    assert.equal(received.length, 2);
    assert.equal(received[1].text, '');
    assert.deepEqual(received[1].images, [
      { mediaType: 'image/png', data: png2.toString('base64') },
    ]);

    // 3. Reject non-image file, relative path, empty payload, and unsupported target.
    const badMime = await call('session_send', {
      sessionId: imgSessionId,
      text: 'bad file',
      imagePaths: [badFile],
      requestId: randomUUID(),
    });
    assert.equal(badMime.isError, true);
    assert.equal(
      (badMime.structuredContent?.error as Record<string, unknown>).code,
      'invalid_image',
    );

    const relPath = await call('session_send', {
      sessionId: imgSessionId,
      text: 'relative',
      imagePaths: ['one.png'],
      requestId: randomUUID(),
    });
    assert.equal(relPath.isError, true);
    assert.equal(
      (relPath.structuredContent?.error as Record<string, unknown>).code,
      'invalid_request',
    );

    const empty = await call('session_send', {
      sessionId: imgSessionId,
      text: '   ',
      requestId: randomUUID(),
    });
    assert.equal(empty.isError, true);
    assert.equal(
      (empty.structuredContent?.error as Record<string, unknown>).code,
      'invalid_request',
    );

    const unsupported = await call('session_send', {
      sessionId: noImgSessionId,
      text: 'with photo',
      imagePaths: [imgPath1],
      requestId: randomUUID(),
    });
    assert.equal(unsupported.isError, true);
    assert.equal(
      (unsupported.structuredContent?.error as Record<string, unknown>).code,
      'image_input_unavailable',
    );
    assert.equal(received.length, 2);
  },
);

test(
  'stdio MCP workspace_session_create spawns collaborative child sessions idempotently',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-mcp-spawn-'));
    const sessions = [
      {
        nativeId: randomUUID(),
        cwd: dir,
        title: 'Coordinator Root',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    let createdCount = 0;
    const adapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
      list: async () => sessions,
      lookup: async (id) => {
        const found = sessions.find((s) => s.nativeId === id);
        if (!found) throw new Error('missing');
        return found;
      },
      read: async (id) => ({
        session: sessions.find((s) => s.nativeId === id)!,
        access: { mode: 'reply' },
        messages: [],
      }),
      send: async (id) => ({ nativeId: id }),
      create: async (cwd, text, _images, _settings, context) => {
        assert.equal(context?.pierMcp, 'read-write');
        createdCount++;
        const nativeId = randomUUID();
        sessions.unshift({
          nativeId,
          cwd,
          title: text.slice(0, 60),
          updatedAt: new Date().toISOString(),
        });
        return { nativeId, turnId: 'turn-spawn-1' };
      },
    };
    const service = new PierService([{ adapter, source: dir }], () => true);
    const journal = new SendJournal(dir);
    const daemon = buildServer({ service, journal });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url)), 'mcp'],
      env: { PIER_STATE_DIR: dir, PIER_PORT: new URL(base).port },
      stderr: 'pipe',
    });
    const mcp = new Client({ name: 'mcp-hierarchy-host', version: '1' });
    t.after(async () => {
      await mcp.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });
    await mcp.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) =>
      CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));

    const workspace = (await call('workspace_devices', {})).structuredContent;
    const centerId = workspace?.workspaceId as string;
    const requestId = randomUUID();
    const spawned = await call('workspace_session_create', {
      deviceId: centerId,
      agent: 'codex',
      cwd: dir,
      text: '[Lead-1] 负责网关与契约校验',
      pierMcp: 'read-write',
      requestId,
      title: '  MCP 创建标题  ',
    });
    assert.equal(spawned.isError, undefined);
    assert.equal(typeof spawned.structuredContent?.sessionId, 'string');
    assert.equal(createdCount, 1);
    assert.equal(
      journal.allSessionTitles().get(spawned.structuredContent?.sessionId as string),
      'MCP 创建标题',
    );

    const tooLong = await call('workspace_session_create', {
      deviceId: centerId,
      agent: 'codex',
      cwd: dir,
      text: 'too long MCP title',
      requestId: randomUUID(),
      title: 'z'.repeat(161),
    });
    assert.equal(tooLong.isError, true);
    assert.equal(createdCount, 1);

    const replay = await call('workspace_session_create', {
      deviceId: centerId,
      agent: 'codex',
      cwd: dir,
      text: '[Lead-1] 负责网关与契约校验',
      pierMcp: 'read-write',
      requestId,
    });
    assert.equal(replay.isError, undefined);
    assert.equal(replay.structuredContent?.sessionId, spawned.structuredContent?.sessionId);
    assert.equal(createdCount, 1);
  },
);

test('MCP restart backoff retries strictly on ECONNREFUSED and never on post-connect errors', async () => {
  const errWithCode = (code: string) => Object.assign(new Error(code), { code });
  const fetchRefused = Object.assign(new TypeError('fetch failed'), {
    cause: errWithCode('ECONNREFUSED'),
  });
  const aggregateRefused = Object.assign(new TypeError('fetch failed'), {
    cause: new AggregateError(
      [errWithCode('ECONNREFUSED'), errWithCode('ECONNREFUSED')],
      'refused',
    ),
  });
  const aggregateMixed = Object.assign(new TypeError('fetch failed'), {
    cause: new AggregateError([errWithCode('ECONNREFUSED'), errWithCode('ECONNRESET')], 'mixed'),
  });
  const fetchReset = Object.assign(new TypeError('fetch failed'), {
    cause: errWithCode('ECONNRESET'),
  });
  const clientError = new PierClientError('delivery_unknown', 'unknown', 502);
  const clientRefused = new PierClientError('ECONNREFUSED', 'upstream refused', 502);
  const pierRefused = new PierError('ECONNREFUSED', 'refused', 502);

  assert.equal(isLocalConnectionRefused(fetchRefused), true);
  assert.equal(isLocalConnectionRefused(aggregateRefused), true);
  assert.equal(isLocalConnectionRefused(aggregateMixed), false);
  assert.equal(isLocalConnectionRefused(fetchReset), false);
  assert.equal(isLocalConnectionRefused(clientError), false);
  assert.equal(isLocalConnectionRefused(clientRefused), false);
  assert.equal(isLocalConnectionRefused(pierRefused), false);
  assert.equal(isLocalConnectionRefused(null), false);

  let attempts = 0;
  const recovered = await callWithRestartBackoff(async () => {
    attempts++;
    if (attempts < 3) throw aggregateRefused;
    return { ok: true };
  }, [5, 5, 5]);
  assert.deepEqual(recovered, { ok: true });
  assert.equal(attempts, 3);

  for (const fatal of [fetchReset, aggregateMixed, clientError, clientRefused, pierRefused]) {
    let calls = 0;
    await assert.rejects(
      callWithRestartBackoff(async () => {
        calls++;
        throw fatal;
      }, [5, 5]),
      (err) => err === fatal,
    );
    assert.equal(calls, 1, 'must never retry after connect or on non-ECONNREFUSED errors');
  }

  let exhausted = 0;
  await assert.rejects(
    callWithRestartBackoff(async () => {
      exhausted++;
      throw fetchRefused;
    }, [5, 5]),
    (err) => err === fetchRefused,
  );
  assert.equal(exhausted, 3);
});

test(
  'stdio MCP server rides through a brief pier serve restart ECONNREFUSED window',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-mcp-restart-'));
    const nativeId = randomUUID();
    const session = {
      nativeId,
      cwd: dir,
      title: 'Restart check',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const adapter: Adapter = {
      agent: 'claude',
      list: async () => [session],
      lookup: async () => session,
      read: async () => ({ session, access: { mode: 'reply' }, messages: [] }),
      send: async (id) => ({ nativeId: id }),
    };
    let daemon = buildServer({
      service: new PierService([{ adapter, source: dir }], () => true),
      journal: new SendJournal(dir),
    });
    const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(base).port);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url)), 'mcp'],
      env: { PIER_STATE_DIR: dir, PIER_PORT: String(port) },
      stderr: 'pipe',
    });
    const mcp = new Client({ name: 'mcp-restart-host', version: '1' });
    t.after(async () => {
      await mcp.close();
      await daemon.close();
      await rm(dir, { recursive: true, force: true });
    });
    await mcp.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) =>
      CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));

    const before = await call('workspace_devices', {});
    assert.equal(before.isError, undefined, JSON.stringify(before.structuredContent));

    // Close daemon to simulate pier connect --restart ECONNREFUSED gap, then bring replacement up.
    await daemon.close();
    const pending = call('workspace_devices', {});
    await new Promise((r) => setTimeout(r, 120));
    daemon = buildServer({
      service: new PierService([{ adapter, source: dir }], () => true),
      journal: new SendJournal(dir),
    });
    await daemon.listen({ host: '127.0.0.1', port });

    const after = await pending;
    assert.equal(after.isError, undefined, JSON.stringify(after.structuredContent));
    assert.equal(Array.isArray(after.structuredContent?.devices), true);
  },
);
