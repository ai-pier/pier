import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Adapter, NativeSession } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createMattersPlugin } from '../src/index.ts';

const cliEntry = fileURLToPath(new URL('../../../apps/daemon/src/cli.ts', import.meta.url));

test('Stdio MCP matter_assign supports role/contextMode and blocks silent cross-matter coordinator demotion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-assign-mcp-'));
  const received: string[] = [];
  const existing: NativeSession = {
    nativeId: 'existing-native',
    title: 'Existing Coordinator Thread',
    activity: { state: 'idle' },
    cwd: dir,
    updatedAt: '2026-12-23T06:00:00.000Z',
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [existing];
    },
    async lookup(nativeId) {
      if (nativeId !== existing.nativeId) throw new Error('not_found');
      return existing;
    },
    async read(nativeId) {
      if (nativeId !== existing.nativeId) throw new Error('not_found');
      return { session: existing, messages: [], turns: [], access: { mode: 'reply' } };
    },
    async send(nativeId, text) {
      if (nativeId !== existing.nativeId) throw new Error('not_found');
      received.push(text);
      return { nativeId, turnId: `turn-${received.length}` };
    },
  };

  const service = new PierService([{ adapter, source: dir }], () => true);
  const journal = new SendJournal(dir);
  const daemon = buildServer({
    service,
    journal,
    plugins: [createMattersPlugin({ coalesceMs: 60 })],
  });
  const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
  const port = new URL(base).port;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, 'mcp'],
    env: { PIER_STATE_DIR: dir, PIER_PORT: port },
    stderr: 'pipe',
  });
  const mcp = new Client({ name: 'matters-assign-mcp-client', version: '1' });
  t.after(async () => {
    await mcp.close();
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  });
  await mcp.connect(transport);

  const tools = (await mcp.listTools()).tools;
  const assignTool = tools.find((tool) => tool.name === 'matter_assign');
  assert.ok(assignTool);
  const props = (assignTool.inputSchema as { properties?: Record<string, unknown> }).properties;
  assert.ok(props && 'role' in props && 'contextMode' in props);

  const call = async (name: string, args: Record<string, unknown>) =>
    CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));

  const sessionId = (await service.list()).sessions[0]!.id;
  const rootId = (await call('matter_create', { title: 'MCP Root Matter' })).structuredContent
    ?.id as string;
  const subId = (await call('matter_create', { title: 'MCP Sub Matter', parentId: rootId }))
    .structuredContent?.id as string;

  // 1. Standalone assign omitting role defaults to member / organize (zero pollution)
  const initialAssign = await call('matter_assign', { matterId: rootId, sessionId });
  assert.equal(initialAssign.isError, undefined);
  assert.equal(initialAssign.structuredContent?.role, 'member');
  assert.equal(initialAssign.structuredContent?.contextMode, 'organize');
  assert.equal(initialAssign.structuredContent?.coordinatorHint, undefined);

  await call('session_send', {
    sessionId,
    text: 'Pure organize message',
    requestId: randomUUID(),
  });
  assert.equal(received.at(-1), 'Pure organize message');

  // 2. Promote existing session in-place to coordinator via MCP matter_assign
  const promoted = await call('matter_assign', {
    matterId: rootId,
    sessionId,
    role: 'coordinator',
  });
  assert.equal(promoted.isError, undefined);
  assert.equal(promoted.structuredContent?.role, 'coordinator');
  assert.equal(promoted.structuredContent?.contextMode, 'collaborate');
  assert.match(String(promoted.structuredContent?.coordinatorHint ?? ''), /MCP Root Matter/);

  // 3. Moving that coordinator to a sub-matter WITHOUT role must fail (no silent demotion)
  const blockedMove = await call('matter_assign', { matterId: subId, sessionId });
  assert.equal(blockedMove.isError, true);
  const blockedError = (
    blockedMove.structuredContent as { error?: { code?: string; httpStatus?: number } }
  )?.error;
  assert.equal(blockedError?.code, 'coordinator_role_required');
  assert.equal(blockedError?.httpStatus, 409);
  const unchangedCtx = (await call('matter_context', { sessionId })).structuredContent as {
    matter: { id: string };
    session: { role: string; contextMode: string };
  };
  assert.equal(unchangedCtx.matter.id, rootId);
  assert.equal(unchangedCtx.session.role, 'coordinator');
  assert.equal(unchangedCtx.session.contextMode, 'collaborate');

  // 3b. Same-matter mode toggle to organize keeps coordinator, omits hint, and stays zero-injection
  const organizeCoord = await call('matter_assign', {
    matterId: rootId,
    sessionId,
    contextMode: 'organize',
  });
  assert.equal(organizeCoord.isError, undefined);
  assert.equal(organizeCoord.structuredContent?.role, 'coordinator');
  assert.equal(organizeCoord.structuredContent?.contextMode, 'organize');
  assert.equal(organizeCoord.structuredContent?.coordinatorHint, undefined);
  await call('session_send', {
    sessionId,
    text: 'Pure organize coordinator message',
    requestId: randomUUID(),
  });
  assert.equal(received.at(-1), 'Pure organize coordinator message');

  // 4. Moving with explicit role="coordinator" keeps coordinator/collaborate, returns hint,
  //    and injects a fresh one-time <pier-matter> coordinator envelope on next send
  const movedCoord = await call('matter_assign', {
    matterId: subId,
    sessionId,
    role: 'coordinator',
  });
  assert.equal(movedCoord.isError, undefined);
  assert.equal(movedCoord.structuredContent?.matterId, subId);
  assert.equal(movedCoord.structuredContent?.role, 'coordinator');
  assert.equal(movedCoord.structuredContent?.contextMode, 'collaborate');
  assert.match(String(movedCoord.structuredContent?.coordinatorHint ?? ''), /MCP Sub Matter/);

  await call('session_send', {
    sessionId,
    text: 'Check sub-matter lead role',
    requestId: randomUUID(),
  });
  const introMsg = received.at(-1) ?? '';
  assert.match(introMsg, /<pier-matter>/);
  assert.match(introMsg, new RegExp(`id=${subId}`));
  assert.match(introMsg, /role=coordinator/);

  // 5. Explicit cross-matter demotion via role="member" returns to member / organize (zero pollution)
  const demoted = await call('matter_assign', {
    matterId: rootId,
    sessionId,
    role: 'member',
  });
  assert.equal(demoted.isError, undefined);
  assert.equal(demoted.structuredContent?.matterId, rootId);
  assert.equal(demoted.structuredContent?.role, 'member');
  assert.equal(demoted.structuredContent?.contextMode, 'organize');
  assert.equal(demoted.structuredContent?.coordinatorHint, undefined);

  await call('session_send', {
    sessionId,
    text: 'Pure organize message after demotion',
    requestId: randomUUID(),
  });
  assert.equal(received.at(-1), 'Pure organize message after demotion');
});
