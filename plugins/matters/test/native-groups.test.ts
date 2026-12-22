import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import Fastify from 'fastify';
import type { Session } from '@ai-pier/core';
import type { PierPluginServerHost, PluginAgentToolDefinition } from '@ai-pier/core/runtime';
import {
  createMattersPlugin,
  discoverNativeGroups,
  MattersClient,
  type Matter,
  type MatterSessionBinding,
} from '../src/index.ts';
import { registerCli } from '../src/cli.ts';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    nativeId: overrides.id.split('.').at(-1) ?? overrides.id,
    agent: 'codex',
    title: `Session ${overrides.id}`,
    cwd: '/workspace/repo-alpha',
    updatedAt: '2026-12-22T10:00:00.000Z',
    activity: { state: 'idle' },
    ...overrides,
  };
}

test('discoverNativeGroups separates native vs directory candidates and excludes generic home/root paths', () => {
  const sessions: Session[] = [
    makeSession({
      id: 'codex.a.s1',
      title: 'Fix release gate',
      updatedAt: '2026-12-22T12:00:00.000Z',
      cwd: '/workspace/pier',
      nativeGroups: [
        { id: 'section:sec_rel', name: 'Release Ops', kind: 'section' },
        { id: 'project:proj_pier', name: 'AI Pier', kind: 'project' },
      ],
    }),
    makeSession({
      id: 'codex.a.s2',
      title: 'Audit logs',
      updatedAt: '2026-12-22T11:00:00.000Z',
      cwd: '/workspace/pier',
      nativeGroups: [{ id: 'section:sec_rel', name: 'Release Ops', kind: 'section' }],
    }),
    // Remote device with identical section ID must not collide with local groupKey.
    makeSession({
      id: 'device.mac1.codex.a.s3',
      title: 'Remote release work',
      updatedAt: '2026-12-22T11:30:00.000Z',
      cwd: '/Users/dev/pier',
      device: { id: 'mac1', name: 'MacBook', online: true },
      nativeGroups: [{ id: 'section:sec_rel', name: 'Release Ops', kind: 'section' }],
    }),
    // Unassigned sessions in $HOME should NEVER form a directory candidate.
    makeSession({
      id: 'codex.a.home1',
      cwd: '/home/tester',
      updatedAt: '2026-12-22T09:00:00.000Z',
    }),
    makeSession({
      id: 'codex.a.home2',
      cwd: '/home/tester',
      updatedAt: '2026-12-22T09:05:00.000Z',
    }),
    // Single unassigned session in a project dir should NOT form a directory candidate (< 2).
    makeSession({
      id: 'codex.a.solo',
      cwd: '/workspace/solo-repo',
      updatedAt: '2026-12-22T08:00:00.000Z',
    }),
    // Two unassigned sessions in same non-home project dir form a directory candidate when enabled.
    makeSession({
      id: 'codex.a.dir1',
      cwd: '/workspace/billing-api',
      updatedAt: '2026-12-22T09:30:00.000Z',
    }),
    makeSession({
      id: 'codex.a.dir2',
      cwd: '/workspace/billing-api/',
      updatedAt: '2026-12-22T09:40:00.000Z',
    }),
  ];

  const bindings: MatterSessionBinding[] = [];
  const matters: Matter[] = [
    {
      id: 'm-existing',
      parentId: null,
      title: 'Release Ops',
      summary: '',
      status: 'active',
      sourceGroupKey: 'codex:section:sec_rel',
      policy: { defaultMaxAutoRounds: 20, autoWakeSupervisors: true },
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];

  const nativeOnly = discoverNativeGroups({
    sessions,
    bindings,
    matters,
    includeDirectories: false,
    homeDir: '/home/tester',
  });
  assert.equal(nativeOnly.length, 3);
  assert.ok(nativeOnly.every((g) => g.source === 'native'));
  const localRel = nativeOnly.find((g) => g.groupKey === 'codex:section:sec_rel');
  assert.ok(localRel);
  assert.equal(localRel.alreadyImportedMatterId, 'm-existing');
  assert.equal(localRel.sessionCount, 2);
  assert.equal(localRel.unassignedCount, 2);
  assert.ok(nativeOnly.some((g) => g.groupKey === 'mac1:codex:section:sec_rel'));

  const withDirs = discoverNativeGroups({
    sessions,
    bindings,
    matters,
    includeDirectories: true,
    homeDir: '/home/tester',
  });
  assert.equal(withDirs.length, 4);
  const billing = withDirs.find((g) => g.source === 'directory');
  assert.ok(billing);
  assert.equal(billing.name, 'billing-api');
  assert.equal(billing.kind, 'folder');
  assert.equal(billing.groupKey, 'codex:folder:/workspace/billing-api');
  assert.equal(billing.sessionCount, 2);
});

test('HTTP, MCP, and CLI: discovery respects request scope, import is idempotent without stealing, and habit learning is bounded + re-entrant safe', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'matters-native-groups-'));
  const app = Fastify();
  const tools = new Map<string, PluginAgentToolDefinition>();
  const createdCalls: Array<{
    agent: string;
    cwd: string;
    text: string;
    settings?: Record<string, unknown>;
    pierMcp?: string;
    pluginData?: Record<string, unknown>;
  }> = [];

  const sessions: Session[] = [
    makeSession({
      id: 'codex.p1.s1',
      title: 'Refactor auth middleware',
      cwd: '/workspace/core-api',
      updatedAt: '2026-12-22T12:00:00.000Z',
      nativeGroups: [{ id: 'section:sec_core', name: 'Core API', kind: 'section' }],
    }),
    makeSession({
      id: 'codex.p1.s2',
      title: 'Add rate limiter tests',
      cwd: '/workspace/core-api',
      updatedAt: '2026-12-22T11:30:00.000Z',
      nativeGroups: [{ id: 'section:sec_core', name: 'Core API', kind: 'section' }],
    }),
    makeSession({
      id: 'codex.p1.s3',
      title: 'Already owned by another matter',
      cwd: '/workspace/core-api',
      updatedAt: '2026-12-22T11:00:00.000Z',
      nativeGroups: [{ id: 'section:sec_core', name: 'Core API', kind: 'section' }],
    }),
    makeSession({
      id: 'codex.p1.s_hidden',
      title: 'Hidden tenant session',
      cwd: '/workspace/secret',
      updatedAt: '2026-12-22T11:50:00.000Z',
      nativeGroups: [{ id: 'section:sec_secret', name: 'Secret Group', kind: 'section' }],
    }),
  ];

  let nextCreatedIndex = 1;
  const sessionCreatedHandlers: Array<
    (info: {
      sessionId: string;
      requestId?: string;
      agent: string;
      pluginData?: Record<string, unknown>;
    }) => Promise<void> | void
  > = [];

  const host = {
    stateDir,
    options: {},
    registerAgentTool(tool: PluginAgentToolDefinition) {
      tools.set(tool.name, tool);
    },
    registerRoutes(register: (api: unknown) => void) {
      app.register(
        async (api) => {
          register(api);
        },
        { prefix: '/api' },
      );
    },
    registerAttentionProvider() {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    registerRoutingScopeAuthorizer() {},
    registerDefaultPermissionModeResolver() {},
    onEvent() {
      return () => {};
    },
    onHumanSend() {
      return () => {};
    },
    onSessionCreated(
      handler: (info: {
        sessionId: string;
        requestId?: string;
        agent: string;
        pluginData?: Record<string, unknown>;
      }) => Promise<void> | void,
    ) {
      sessionCreatedHandlers.push(handler);
      return () => {};
    },
    notifyWorkspaceChange() {},
    emitPluginEvent() {},
    async readOperation() {
      return undefined;
    },
    listRuntimeRoots() {
      return [
        {
          agent: 'codex',
          label: 'Codex',
          sourcePrefix: 'codex.p1',
          rootDir: '/tmp/codex',
          identityNamespace: 'codex',
        },
      ];
    },
    async creationCapabilities() {
      return { pierMcp: true };
    },
    async listSessions() {
      return { sessions, issues: [] };
    },
    async listSessionsForRequest(req: unknown) {
      const headers = (req as { headers?: Record<string, string | undefined> })?.headers;
      if (headers?.['x-test-tenant'] === 'restricted') {
        return {
          sessions: sessions.filter((s) => s.id !== 'codex.p1.s_hidden'),
          issues: [],
        };
      }
      return { sessions, issues: [] };
    },
    getRequestPrincipal() {
      return undefined;
    },
    async authorizeResource() {
      return true;
    },
    async authorizeSession() {
      return true;
    },
    async createSession(input: {
      agent: string;
      cwd: string;
      text: string;
      requestId?: string;
      pierMcp?: string;
      settings?: Record<string, unknown>;
      pluginData?: Record<string, unknown>;
    }) {
      createdCalls.push({
        agent: input.agent,
        cwd: input.cwd,
        text: input.text,
        settings: input.settings,
        pierMcp: input.pierMcp,
        pluginData: input.pluginData,
      });
      const sessionId = `codex.p1.coord${nextCreatedIndex++}`;
      sessions.push(
        makeSession({
          id: sessionId,
          title: 'Habit Learning Coordinator',
          cwd: input.cwd,
          activity: { state: 'running' },
          updatedAt: '2026-12-22T12:10:00.000Z',
        }),
      );
      for (const h of sessionCreatedHandlers) {
        await h({
          sessionId,
          requestId: input.requestId,
          agent: input.agent,
          pluginData: input.pluginData,
        });
      }
      return { nativeId: sessionId.split('.').at(-1)!, sessionId };
    },
  } as unknown as PierPluginServerHost;

  const plugin = createMattersPlugin();
  const handle = await plugin.server!(host);
  await app.ready();

  const requestJson = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
      url: path,
      headers: init?.headers as Record<string, string> | undefined,
      payload: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (res.statusCode >= 400) {
      throw new Error(`HTTP ${res.statusCode}: ${res.body}`);
    }
    return res.json() as T;
  };
  const client = new MattersClient({ requestJson });

  try {
    // Pre-assign codex.p1.s3 to a separate existing matter to verify no-stealing default.
    const existingOther = await client.createMatter({ title: 'Existing Other Matter' });
    await client.assignSessionMatter(existingOther.id, { sessionId: 'codex.p1.s3' });

    // 1. Multi-tenant request-scoped discovery via listSessionsForRequest.
    const restricted = await app.inject({
      method: 'GET',
      url: '/api/plugins/matters/native-groups',
      headers: { 'x-test-tenant': 'restricted' },
    });
    assert.equal(restricted.statusCode, 200);
    const restrictedData = restricted.json() as { groups: Array<{ groupKey: string }> };
    assert.deepEqual(
      restrictedData.groups.map((g) => g.groupKey),
      ['codex:section:sec_core'],
    );

    // 2. Dry-run preview does not create matters or launch sessions.
    const preview = await client.importNativeGroups({
      groupKeys: ['codex:section:sec_core'],
      dryRun: true,
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.createdMatters, 1);
    assert.equal(preview.assignedSessions, 2);
    assert.equal(preview.skippedSessions, 1);
    assert.equal((await client.listMatters()).length, 1);
    assert.equal(createdCalls.length, 0);

    // 3. Real import (learnHabits defaults to false -> no coordinator launched).
    const firstImport = await client.importNativeGroups({
      groupKeys: ['codex:section:sec_core'],
    });
    assert.equal(firstImport.dryRun, false);
    assert.equal(firstImport.createdMatters, 1);
    assert.equal(firstImport.reusedMatters, 0);
    assert.equal(firstImport.assignedSessions, 2);
    assert.equal(firstImport.skippedSessions, 1);
    assert.equal(firstImport.startedHabitLearners, 0);
    assert.equal(createdCalls.length, 0);

    const importedMatterId = firstImport.items[0].matterId!;
    assert.ok(importedMatterId);
    // s3 must still belong to existingOther (not stolen!).
    const s3Ctx = await client.sessionMatterContext('codex.p1.s3');
    assert.equal(s3Ctx.bound, true);
    if (s3Ctx.bound) assert.equal(s3Ctx.matter.id, existingOther.id);

    // Memory `imported_group_source` must be persisted.
    const mem = await client.getMatterMemory(importedMatterId);
    const sourceEntry = mem.own.find((e) => e.key === 'imported_group_source');
    assert.ok(sourceEntry);
    assert.match(sourceEntry.content, /codex:section:sec_core/);

    // 4. Add a new unassigned session in the same Codex section and re-import -> idempotent reuse!
    sessions.push(
      makeSession({
        id: 'codex.p1.s4',
        title: 'Newly added session',
        cwd: '/workspace/core-api',
        updatedAt: '2026-12-22T12:05:00.000Z',
        nativeGroups: [{ id: 'section:sec_core', name: 'Core API', kind: 'section' }],
      }),
    );
    const secondImport = await client.importNativeGroups({ allNative: true });
    const coreItem = secondImport.items.find((i) => i.groupKey === 'codex:section:sec_core');
    assert.ok(coreItem);
    assert.equal(coreItem.action, 'reuse');
    assert.equal(coreItem.matterId, importedMatterId);
    assert.equal(coreItem.assignedCount, 1);
    assert.deepEqual(coreItem.assignedSessionIds, ['codex.p1.s4']);

    // 5. Trigger habit learning explicitly on importedMatterId with maxHistorySessions=2.
    const learnRes = await client.learnMatterHabits(importedMatterId, {
      maxHistorySessions: 2,
    });
    assert.equal(learnRes.status, 'started');
    assert.equal(learnRes.sampledSessionCount, 2);
    assert.deepEqual(learnRes.sampledSessionIds, ['codex.p1.s4', 'codex.p1.s1']);
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].settings?.effort, undefined); // Never implicitly inherits xhigh!
    assert.match(createdCalls[0].text, /session_read/);
    assert.match(createdCalls[0].text, /matter_memory_upsert/);
    assert.match(createdCalls[0].text, /codex\.p1\.s4/);

    // 6. Re-entrancy guard prevents stacking another habit-learning coordinator while active.
    const secondLearn = await client.learnMatterHabits(importedMatterId);
    assert.equal(secondLearn.status, 'already_running');
    assert.equal(secondLearn.existingCoordinatorSessionId, learnRes.coordinatorSessionId);
    assert.equal(createdCalls.length, 1);

    // 7. Empty matter returns no_history without launching coordinator.
    const emptyMatter = await client.createMatter({ title: 'Empty Matter' });
    const emptyLearn = await client.learnMatterHabits(emptyMatter.id);
    assert.equal(emptyLearn.status, 'no_history');
    assert.equal(createdCalls.length, 1);

    // 8. MCP tool definitions: matter_native_groups_list is read-only; import & learn are read-write.
    assert.equal(tools.get('matter_native_groups_list')?.access, 'read');
    assert.equal(tools.get('matter_import_groups')?.access, 'read-write');
    assert.equal(tools.get('matter_learn_habits')?.access, 'read-write');

    const mcpListed = (await tools.get('matter_native_groups_list')!.handler(
      {},
      {
        access: 'read',
        request: ({ method, url, payload }) =>
          requestJson(url, {
            method,
            ...(payload !== undefined && {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            }),
          }),
      },
    )) as { groups: Array<{ groupKey: string }> };
    assert.ok(mcpListed.groups.some((g) => g.groupKey === 'codex:section:sec_core'));

    // 9. CLI commands wire through cleanly with --json.
    const program = new Command();
    const outputs: unknown[] = [];
    registerCli({
      program,
      output: (data: unknown) => outputs.push(data),
      client: () => ({ requestJson }),
      options: {},
    } as unknown as Parameters<typeof registerCli>[0]);
    await program.parseAsync(['node', 'pier', 'matter', 'groups', '--json']);
    assert.equal(outputs.length, 1);
    assert.ok(Array.isArray((outputs[0] as { groups: unknown[] }).groups));
  } finally {
    await handle?.close?.();
    await app.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
