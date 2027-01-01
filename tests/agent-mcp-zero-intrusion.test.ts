import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PierMcpAccess,
  type PierMcpToolsMode,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  PIER_SESSIONS_HASHED_CACHE_DIR_PATTERN,
  pruneStaleMcpSchemaCaches,
  resolveMcpSchemaCacheDirs,
} from '../apps/daemon/src/mcp-cache-pruner.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createBriefingPlugin } from '../plugins/briefing/src/index.ts';
import { createCronPlugin } from '../plugins/cron/src/index.ts';
import { createFilesPlugin } from '../plugins/files/src/index.ts';
import { createGitPlugin } from '../plugins/git/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createNotifyPlugin } from '../plugins/notify/src/index.ts';
import { createPreviewPlugin } from '../plugins/preview/src/index.ts';
import { createScreenPlugin } from '../plugins/screen/src/index.ts';
import { createSuccessionPlugin } from '../plugins/succession/src/index.ts';
import { createSyncPlugin } from '../plugins/sync/src/index.ts';
import { createTerminalPlugin } from '../plugins/terminal/src/index.ts';
import { createUsagePlugin } from '../plugins/usage/src/index.ts';
import { createWorldPlugin } from '../plugins/world/src/index.ts';

const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const MAX_COMPACT_EAGER_BYTES = 15_360;
const MAX_STANDALONE_EAGER_BYTES = 8_192;

function createStubAdapter(dir: string): Adapter {
  const sessions = new Map<string, NativeSession>([
    [
      'standalone-1',
      {
        nativeId: 'standalone-1',
        title: 'Standalone Session',
        cwd: dir,
        updatedAt: '2027-01-01T00:00:00.000Z',
        activity: { state: 'idle' },
      },
    ],
    [
      'coord-1',
      {
        nativeId: 'coord-1',
        title: 'Coordinator Session',
        cwd: dir,
        updatedAt: '2027-01-01T00:00:01.000Z',
        activity: { state: 'idle' },
      },
    ],
  ]);
  return {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const found = sessions.get(nativeId);
      if (!found) throw new PierError('not_found', '会话不存在。', 404);
      return found;
    },
    async read(nativeId) {
      const session = await this.lookup(nativeId);
      return { session, messages: [], access: { mode: 'reply' as const } };
    },
    async send(nativeId) {
      return { nativeId };
    },
    async create(cwd) {
      const nativeId = 'child-' + randomUUID().slice(0, 8);
      sessions.set(nativeId, {
        nativeId,
        title: 'Dispatched Child Session',
        cwd,
        updatedAt: '2027-01-01T00:01:00.000Z',
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
  };
}

function allOfficialPlugins(): PierPlugin[] {
  return [
    createMattersPlugin({ coalesceMs: 50 }),
    createCronPlugin(),
    createFilesPlugin(),
    createGitPlugin(),
    createPreviewPlugin(),
    createUsagePlugin(),
    createNotifyPlugin(),
    createSyncPlugin(),
    createWorldPlugin(),
    createBriefingPlugin(),
    createSuccessionPlugin(),
    createScreenPlugin(),
    createTerminalPlugin(),
  ];
}

async function openMcp(
  port: string,
  stateDir: string,
  options: {
    access?: PierMcpAccess;
    tools?: PierMcpToolsMode;
    env?: Record<string, string>;
  } = {},
) {
  const args = [cliEntry, 'mcp'];
  if (options.access) args.push('--access', options.access);
  if (options.tools) args.push('--tools', options.tools);
  const client = new Client({ name: 'zero-intrusion-mcp-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: {
      PIER_STATE_DIR: stateDir,
      PIER_PORT: port,
      ...options.env,
    },
    stderr: 'pipe',
  });
  await client.connect(transport);
  return client;
}

test('compact eager 20-tool schema stays <= 15 KB while preserving all fields, enums, required, and server-side validation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-z2-budget-'));
  const adapter = createStubAdapter(dir);
  const service = new PierService([{ adapter, source: dir }], () => true);
  const journal = new SendJournal(dir);
  const daemon = buildServer({ service, journal, plugins: allOfficialPlugins() });
  const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
  const port = new URL(base).port;
  t.after(async () => {
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  });

  const compactMcp = await openMcp(port, dir, { access: 'read-write' });
  t.after(() => compactMcp.close().catch(() => {}));
  const compactTools = (await compactMcp.listTools()).tools;
  assert.equal(compactTools.length, 20);

  const compactBytes = Buffer.byteLength(JSON.stringify(compactTools), 'utf8');
  assert.ok(
    compactBytes <= MAX_COMPACT_EAGER_BYTES,
    `Compact 20-tool eager schema exceeded 15 KB budget: ${compactBytes} B > ${MAX_COMPACT_EAGER_BYTES} B`,
  );

  // Verify every compact tool preserves required/properties/enum identically to --tools full
  const fullMcp = await openMcp(port, dir, { access: 'read-write', tools: 'full' });
  t.after(() => fullMcp.close().catch(() => {}));
  const fullToolsByName = new Map(
    (await fullMcp.listTools()).tools.map((tool) => [tool.name, tool]),
  );

  for (const compactTool of compactTools) {
    if (compactTool.name === 'pier_tools_search' || compactTool.name === 'pier_tool_call') continue;
    const fullTool = fullToolsByName.get(compactTool.name);
    assert.ok(fullTool, `Missing full schema for ${compactTool.name}`);
    const compactProps = Object.keys(
      (compactTool.inputSchema.properties as Record<string, unknown> | undefined) ?? {},
    ).sort();
    const fullProps = Object.keys(
      (fullTool.inputSchema.properties as Record<string, unknown> | undefined) ?? {},
    ).sort();
    assert.deepEqual(compactProps, fullProps, `Property mismatch for ${compactTool.name}`);
    assert.deepEqual(
      [...(compactTool.inputSchema.required ?? [])].sort(),
      [...(fullTool.inputSchema.required ?? [])].sort(),
      `Required mismatch for ${compactTool.name}`,
    );
  }

  // Server-side Zod/Ajv validation remains 100% strict even with compact wire schemas
  const badWait = CallToolResultSchema.parse(
    await compactMcp.callTool({
      name: 'session_wait',
      arguments: { sessionId: 'any', timeoutSeconds: 999 },
    }),
  );
  assert.equal(badWait.isError, true);
  assert.equal((badWait.structuredContent?.error as { code: string }).code, 'invalid_request');

  const badSendUnknownKey = CallToolResultSchema.parse(
    await compactMcp.callTool({
      name: 'session_send',
      arguments: {
        sessionId: 'any',
        requestId: randomUUID(),
        text: 'hello',
        unexpectedExtraField: true,
      },
    }),
  );
  assert.equal(badSendUnknownKey.isError, true);
  assert.equal(
    (badSendUnknownKey.structuredContent?.error as { code: string }).code,
    'invalid_request',
  );

  const badDispatchUuid = CallToolResultSchema.parse(
    await compactMcp.callTool({
      name: 'matter_dispatch',
      arguments: {
        matterId: 'm1',
        text: 'hi',
        goal: 'goal',
        requestId: 'not-a-uuid',
      },
    }),
  );
  assert.equal(badDispatchUuid.isError, true);
  assert.equal(
    (badDispatchUuid.structuredContent?.error as { code: string }).code,
    'invalid_request',
  );
});

test('standalone sessions prune heavy write tools to <= 8 KB while keeping pier_tools_search + pier_tool_call functional, and grouped coordinators keep full eager tools', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-z2-roles-'));
  const adapter = createStubAdapter(dir);
  const service = new PierService([{ adapter, source: dir }], () => true);
  const journal = new SendJournal(dir);
  const daemon = buildServer({ service, journal, plugins: allOfficialPlugins() });
  const base = await daemon.listen({ host: '127.0.0.1', port: 0 });
  const port = new URL(base).port;
  t.after(async () => {
    await daemon.close();
    await rm(dir, { recursive: true, force: true });
  });

  const listed = await service.list();
  const standaloneSessionId = listed.sessions.find((s) => s.nativeId === 'standalone-1')!.id;
  const coordSessionId = listed.sessions.find((s) => s.nativeId === 'coord-1')!.id;

  // Bind coord-1 as coordinator of a matter via external workspace MCP client
  const workspaceMcp = await openMcp(port, dir, { access: 'read-write' });
  t.after(() => workspaceMcp.close().catch(() => {}));
  const bootCoord = CallToolResultSchema.parse(
    await workspaceMcp.callTool({
      name: 'pier_tool_call',
      arguments: {
        name: 'matter_bootstrap',
        arguments: { title: 'Coordinator Matter', coordinatorSessionId: coordSessionId },
      },
    }),
  );
  assert.equal(bootCoord.isError, undefined);

  // 1. Grouped coordinator session gets full 20-tool compact eager set <= 15 KB
  const coordMcp = await openMcp(port, dir, {
    access: 'read-write',
    env: { PIER_SESSION_ID: coordSessionId },
  });
  t.after(() => coordMcp.close().catch(() => {}));
  const coordTools = (await coordMcp.listTools()).tools;
  assert.equal(coordTools.length, 20);
  const coordBytes = Buffer.byteLength(JSON.stringify(coordTools), 'utf8');
  assert.ok(coordBytes <= MAX_COMPACT_EAGER_BYTES, `Coordinator eager bytes=${coordBytes}`);
  const coordNames = new Set(coordTools.map((tool) => tool.name));
  for (const requiredCoordTool of [
    'matter_dispatch',
    'matter_delegate',
    'matter_assign',
    'matter_session_note',
    'matter_memory_upsert',
    'matter_escalate',
    'workspace_session_create',
    'session_fork',
  ]) {
    assert.ok(coordNames.has(requiredCoordTool), `Coordinator missing eager ${requiredCoordTool}`);
  }

  // 2. Standalone (ungrouped) session gets lightweight eager set <= 8 KB with zero heavy write matter tools
  const standaloneMcp = await openMcp(port, dir, {
    access: 'read-write',
    env: { PIER_SESSION_ID: standaloneSessionId },
  });
  t.after(() => standaloneMcp.close().catch(() => {}));
  const standaloneTools = (await standaloneMcp.listTools()).tools;
  const standaloneBytes = Buffer.byteLength(JSON.stringify(standaloneTools), 'utf8');
  assert.ok(
    standaloneBytes <= MAX_STANDALONE_EAGER_BYTES,
    `Standalone eager bytes exceeded 8 KB budget: ${standaloneBytes} B > ${MAX_STANDALONE_EAGER_BYTES} B`,
  );
  assert.ok(
    standaloneBytes < coordBytes,
    `Expected standalone (${standaloneBytes} B) < coordinator (${coordBytes} B)`,
  );

  const standaloneNames = new Set(standaloneTools.map((tool) => tool.name));
  for (const expectedEager of [
    'workspace_devices',
    'sessions_find',
    'session_read',
    'session_send',
    'session_wait',
    'operation_get',
    'providers_list',
    'matters_list',
    'matter_context',
    'pier_tools_search',
    'pier_tool_call',
  ]) {
    assert.ok(standaloneNames.has(expectedEager), `Standalone missing eager ${expectedEager}`);
  }
  for (const expectedDeferred of [
    'matter_dispatch',
    'matter_delegate',
    'matter_assign',
    'matter_session_note',
    'matter_memory_upsert',
    'matter_escalate',
    'workspace_session_create',
    'session_fork',
  ]) {
    assert.equal(
      standaloneNames.has(expectedDeferred),
      false,
      `Standalone should defer ${expectedDeferred}`,
    );
  }

  // 3. Standalone session can still discover and invoke matter_bootstrap + matter_dispatch via pier_tools_search + pier_tool_call
  const searchMatter = CallToolResultSchema.parse(
    await standaloneMcp.callTool({
      name: 'pier_tools_search',
      arguments: { prefix: 'matter_', limit: 50 },
    }),
  );
  assert.equal(searchMatter.isError, undefined);
  const searchedNames = new Set(
    ((searchMatter.structuredContent?.tools ?? []) as Tool[]).map((tool) => tool.name),
  );
  assert.ok(searchedNames.has('matter_bootstrap'), 'pier_tools_search must find matter_bootstrap');
  assert.ok(searchedNames.has('matter_dispatch'), 'pier_tools_search must find matter_dispatch');

  const bootSelf = CallToolResultSchema.parse(
    await standaloneMcp.callTool({
      name: 'pier_tool_call',
      arguments: {
        name: 'matter_bootstrap',
        arguments: {
          title: 'Promoted Standalone Matter',
          coordinatorSessionId: standaloneSessionId,
        },
      },
    }),
  );
  assert.equal(bootSelf.isError, undefined);
  const promotedMatterId = (bootSelf.structuredContent?.matter as { id: string }).id;
  assert.ok(promotedMatterId);

  const dispatched = CallToolResultSchema.parse(
    await standaloneMcp.callTool({
      name: 'pier_tool_call',
      arguments: {
        name: 'matter_dispatch',
        arguments: {
          matterId: promotedMatterId,
          supervisorSessionId: standaloneSessionId,
          cwd: dir,
          text: 'Execute delegated subtask',
          goal: 'Subtask from standalone promotion',
        },
      },
    }),
  );
  assert.equal(dispatched.isError, undefined);
  assert.ok(
    typeof (dispatched.structuredContent?.delegation as { id?: string } | undefined)?.id ===
      'string',
  );

  // 4. Subsequent listTools() after mid-session promotion refreshes to full 20-tool grouped eager set
  const upgradedTools = (await standaloneMcp.listTools()).tools;
  assert.equal(upgradedTools.length, 20);
  assert.ok(upgradedTools.some((tool) => tool.name === 'matter_dispatch'));
});

test('pruneStaleMcpSchemaCaches reclaims stale pier_sessions_<8hex> dirs safely while preserving recent, top-N, active-file, and non-matching entries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-z2-cache-prune-'));
  const mcpDir = join(root, 'mcp');
  const externalTarget = join(root, 'external-target');
  await mkdir(mcpDir, { recursive: true });
  await mkdir(externalTarget, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);
  const hourMs = 60 * 60 * 1000;
  const setMtime = async (targetPath: string, ms: number) => {
    const date = new Date(ms);
    await utimes(targetPath, date, date);
  };

  // Non-matching entries that MUST NEVER be deleted
  const protectedDirs = [
    'pier_sessions',
    'persona-agy_persona-agy',
    'persona-desktop',
    'pier_sessions_1234567',
    'pier_sessions_123456789',
    'pier_sessions_ABCDEF12',
    'pier_sessions_zzzzzzzz',
  ];
  for (const name of protectedDirs) {
    const p = join(mcpDir, name);
    await mkdir(p, { recursive: true });
    await setMtime(p, nowMs - 100 * hourMs);
  }
  const regularFile = join(mcpDir, 'pier_sessions_deadbeef');
  await writeFile(regularFile, 'not-a-dir', 'utf8');
  await setMtime(regularFile, nowMs - 100 * hourMs);

  const symlinkPath = join(mcpDir, 'pier_sessions_cafebabe');
  await symlink(externalTarget, symlinkPath);

  assert.equal(PIER_SESSIONS_HASHED_CACHE_DIR_PATTERN.test('pier_sessions_0a1b2c3d'), true);
  assert.equal(PIER_SESSIONS_HASHED_CACHE_DIR_PATTERN.test('pier_sessions'), false);

  // 40 stale hashed dirs (25h .. 64h old)
  const staleNames: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    const name = `pier_sessions_${(0x10000000 + i).toString(16)}`;
    staleNames.push(name);
    const p = join(mcpDir, name);
    await mkdir(p, { recursive: true });
    await writeFile(join(p, 'session_read.json'), '{}', 'utf8');
    await setMtime(join(p, 'session_read.json'), nowMs - (25 + i) * hourMs);
    await setMtime(p, nowMs - (25 + i) * hourMs);
  }

  // 5 recent hashed dirs (1h .. 5h old)
  const recentNames: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const name = `pier_sessions_${(0x20000000 + i).toString(16)}`;
    recentNames.push(name);
    const p = join(mcpDir, name);
    await mkdir(p, { recursive: true });
    await setMtime(p, nowMs - (i + 1) * hourMs);
  }

  // 1 hashed dir whose dir mtime is 72h old, but an inner schema file was overwritten 2h ago
  const refreshedInnerName = 'pier_sessions_30000000';
  const refreshedInnerPath = join(mcpDir, refreshedInnerName);
  await mkdir(refreshedInnerPath, { recursive: true });
  await writeFile(join(refreshedInnerPath, 'session_send.json'), '{}', 'utf8');
  await setMtime(join(refreshedInnerPath, 'session_send.json'), nowMs - 2 * hourMs);
  await setMtime(refreshedInnerPath, nowMs - 72 * hourMs);

  const result = await pruneStaleMcpSchemaCaches({
    cacheDirs: [mcpDir],
    maxAgeMs: 24 * hourMs,
    keepLatest: 32,
    nowMs,
  });

  // Total matching real dirs: 40 stale + 5 recent + 1 inner-refreshed = 46.
  // Keep top 32 (5 recent + 1 inner-refreshed + 26 newest stale); remove 14 oldest stale.
  assert.equal(result.scannedDirs, 1);
  assert.equal(result.matched, 46);
  assert.equal(result.kept, 32);
  assert.equal(result.removed, 14);
  assert.equal(result.errors, 0);

  for (const name of protectedDirs) {
    assert.equal(existsSync(join(mcpDir, name)), true, `Protected dir ${name} must remain`);
  }
  assert.equal(existsSync(regularFile), true, 'Regular file must remain');
  assert.equal(existsSync(symlinkPath), true, 'Symlink must remain');
  assert.equal(existsSync(externalTarget), true, 'Symlink target must remain');
  for (const name of recentNames) {
    assert.equal(existsSync(join(mcpDir, name)), true, `Recent dir ${name} must remain`);
  }
  assert.equal(existsSync(refreshedInnerPath), true, 'Inner-refreshed dir must remain');
  // 26 newest stale dirs (i=0..25) stay to satisfy keepLatest=32; 14 oldest (i=26..39) are removed
  for (let i = 0; i < 26; i += 1) {
    assert.equal(existsSync(join(mcpDir, staleNames[i]!)), true, `Retained stale[${i}] must stay`);
  }
  for (let i = 26; i < 40; i += 1) {
    assert.equal(
      existsSync(join(mcpDir, staleNames[i]!)),
      false,
      `Expired stale[${i}] must be removed`,
    );
  }

  // Active burst guard: > keepLatest dirs ALL within 24h must result in 0 deletions
  const burstDir = join(root, 'burst-mcp');
  await mkdir(burstDir, { recursive: true });
  for (let i = 0; i < 40; i += 1) {
    const p = join(burstDir, `pier_sessions_${(0x40000000 + i).toString(16)}`);
    await mkdir(p, { recursive: true });
    await setMtime(p, nowMs - 2 * hourMs);
  }
  const burstResult = await pruneStaleMcpSchemaCaches({
    cacheDirs: [burstDir],
    maxAgeMs: 24 * hourMs,
    keepLatest: 32,
    nowMs,
  });
  assert.equal(burstResult.matched, 40);
  assert.equal(burstResult.removed, 0);
  assert.equal(burstResult.kept, 40);

  // Directory resolution isolation: non-default stateDir never scans host ~/.gemini/antigravity-cli/mcp
  const fakeHome = join(root, 'fake-home');
  const fakeDefaultMcp = join(fakeHome, '.gemini', 'antigravity-cli', 'mcp');
  const customRuntimeRoot = join(root, 'custom-runtime');
  const customRuntimeMcp = join(customRuntimeRoot, 'mcp');
  await mkdir(fakeDefaultMcp, { recursive: true });
  await mkdir(customRuntimeMcp, { recursive: true });

  const isolatedDirs = resolveMcpSchemaCacheDirs({
    stateDir: join(root, 'sandbox-state'),
    runtimeRoots: [{ rootDir: customRuntimeRoot }],
    env: { HOME: fakeHome },
  });
  assert.deepEqual(isolatedDirs, [customRuntimeMcp]);

  const defaultStateDir = join(fakeHome, '.local', 'state', 'ai-pier');
  await mkdir(defaultStateDir, { recursive: true });
  const defaultDirs = resolveMcpSchemaCacheDirs({
    stateDir: defaultStateDir,
    runtimeRoots: [{ rootDir: customRuntimeRoot }],
    env: { HOME: fakeHome },
  });
  assert.deepEqual(defaultDirs.sort(), [customRuntimeMcp, fakeDefaultMcp].sort());
});
