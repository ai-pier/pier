import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { PierError } from '@ai-pier/core';
import type {
  ExecuteSessionSuccessionInput,
  PierPluginServerHost,
  PluginPrincipal,
  SessionSuccessionCandidate,
} from '@ai-pier/core/plugin';
import { SqliteSuccessionStore, SuccessionEngine, registerSuccessionServer } from '../src/index.ts';

test('Multi-tenant security: targetOverride 403 for user, redirect IDOR blocked, missing principal fail-closed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-sec-'));
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PierError) {
      return reply.status(err.status).send({ code: err.code, message: err.message });
    }
    return reply.status(500).send({ code: 'internal_error', message: String(err) });
  });

  const executedInputs: ExecuteSessionSuccessionInput[] = [];
  let activePrincipal: PluginPrincipal | undefined;
  const authorizedSessions = new Set<string>(['user-own-session', 'user-own-next']);

  const host = {
    stateDir: dir,
    options: {},
    log() {},
    notifyWorkspaceChange() {},
    emitPluginEvent() {},
    registerAgentTool() {},
    registerAttentionProvider() {},
    onHumanSend: () => () => {},
    onEvent: () => () => {},
    registerRoutes(register: (api: unknown) => void) {
      app.register(
        async (api) => {
          register(api);
        },
        { prefix: '/api' },
      );
    },
    getRequestPrincipal() {
      return activePrincipal;
    },
    async authorizeResource(_req: unknown, _action: string, resource: { ownerId?: string }) {
      if (!activePrincipal) return false;
      if (activePrincipal.role === 'admin') return true;
      return resource.ownerId === activePrincipal.id;
    },
    async authorizeSession(_req: unknown, _action: string, sessionId: string) {
      if (!activePrincipal) return false;
      if (activePrincipal.role === 'admin') return true;
      return authorizedSessions.has(sessionId);
    },
    async listSessions() {
      return { sessions: [], issues: [] };
    },
    async listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
      return [
        {
          sessionId: 'user-own-session',
          groupId: 'g-user',
          groupTitle: 'User Group',
          isCutoverBlocked: false,
          openWorkCount: 0,
          ownerId: 'user-a',
        },
      ];
    },
    async resolveSessionTarget(sessionId: string) {
      if (sessionId === 'victim-session') {
        return { targetSessionId: 'victim-next', hops: 1, chain: [sessionId, 'victim-next'] };
      }
      if (sessionId === 'user-own-session') {
        return {
          targetSessionId: 'user-own-next',
          hops: 1,
          chain: [sessionId, 'user-own-next'],
        };
      }
      return undefined;
    },
    async executeSessionSuccession(input: ExecuteSessionSuccessionInput) {
      executedInputs.push(input);
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: 'user-own-next',
        groupId: input.groupId ?? 'g-user',
        distilled: false,
        transferredWorkCount: 0,
      };
    },
    async verifySessionSuccession(input: { fromSessionId: string; toSessionId: string }) {
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        verifiedAt: new Date().toISOString(),
        ok: true,
        checks: [],
      };
    },
  } as unknown as PierPluginServerHost;

  const handle = await registerSuccessionServer(host, { sweepIntervalMs: 0 });
  await app.ready();

  t.after(async () => {
    await handle.close();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. P1-3: Missing principal MUST fail-closed on policy & mutations
  activePrincipal = undefined;
  const noAuthGetPolicy = await app.inject({
    method: 'GET',
    url: '/api/plugins/succession/policy',
  });
  assert.equal(noAuthGetPolicy.statusCode, 403);

  const noAuthPatchPolicy = await app.inject({
    method: 'PATCH',
    url: '/api/plugins/succession/policy',
    payload: { graceMinutes: 10 },
  });
  assert.equal(noAuthPatchPolicy.statusCode, 403);

  const noAuthProposals = await app.inject({
    method: 'GET',
    url: '/api/plugins/succession/proposals?sessionId=victim-session',
  });
  assert.equal(noAuthProposals.statusCode, 200);
  assert.equal(noAuthProposals.json().redirect, undefined);

  // 2. P1-2: Non-admin user querying victim's ?sessionId MUST NOT leak redirect target
  activePrincipal = { id: 'user-a', role: 'user' };
  const victimQuery = await app.inject({
    method: 'GET',
    url: '/api/plugins/succession/proposals?sessionId=victim-session',
  });
  assert.equal(victimQuery.statusCode, 200);
  assert.equal(
    victimQuery.json().redirect,
    undefined,
    'unauthorized sessionId must never leak redirect target',
  );

  // Authorized user querying own session with both from & to authorized receives redirect
  const ownQuery = await app.inject({
    method: 'GET',
    url: '/api/plugins/succession/proposals?sessionId=user-own-session',
  });
  assert.equal(ownQuery.statusCode, 200);
  assert.equal(ownQuery.json().redirect?.targetSessionId, 'user-own-next');

  // If user loses read access to targetSessionId, redirect MUST be omitted
  authorizedSessions.delete('user-own-next');
  const partialAuthQuery = await app.inject({
    method: 'GET',
    url: '/api/plugins/succession/proposals?sessionId=user-own-session',
  });
  assert.equal(partialAuthQuery.statusCode, 200);
  assert.equal(partialAuthQuery.json().redirect, undefined);

  // 3. P0-1: Non-admin user passing targetOverride is rejected 403
  const userOverrideRes = await app.inject({
    method: 'POST',
    url: '/api/plugins/succession/sessions/user-own-session/trigger',
    payload: {
      distillBeforeCutover: false,
      targetOverride: { cwd: '/etc', deviceId: 'other-device' },
    },
  });
  assert.equal(userOverrideRes.statusCode, 403);
  assert.equal(executedInputs.length, 0);

  // Non-admin user triggering WITHOUT targetOverride succeeds and propagates req into executeSessionSuccession
  const userNormalRes = await app.inject({
    method: 'POST',
    url: '/api/plugins/succession/sessions/user-own-session/trigger',
    payload: { distillBeforeCutover: false },
  });
  assert.equal(userNormalRes.statusCode, 200);
  assert.equal(executedInputs.length, 1);
  assert.ok(
    executedInputs[0]!.request !== undefined,
    'HTTP request must be propagated to executeSessionSuccession for downstream ACL enforcement',
  );
});

test('P2-4 & P2-5: restart recovery keeps remind_only autoExecuteAt=null and isCutoverBlocked defers auto-execution', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-boundaries-'));
  let fakeNow = 1_700_000_000_000;
  let blocked = true;
  let executedCount = 0;

  const store = new SqliteSuccessionStore(dir);
  const remindId = randomUUID();
  const autoId = randomUUID();
  const nowIso = new Date(fakeNow).toISOString();

  // Seed two proposals stuck in 'executing' prior to crash/restart:
  // 1. remind_only with autoExecuteAt = null
  store.createProposal({
    id: remindId,
    sessionId: 's-remind',
    groupId: 'g-1',
    groupTitle: 'Remind Group',
    reason: 'auto_retirement',
    profileId: 'codex-default',
    profileMode: 'remind_only',
    calibrationStatus: 'experimental',
    triggeredReasons: ['context high'],
    remindedAt: nowIso,
    autoExecuteAt: null,
    executionRequestId: randomUUID(),
  });
  store.claimProposalForExecution(remindId, ['reminded']);

  // 2. verified auto proposal with non-null autoExecuteAt
  store.createProposal({
    id: autoId,
    sessionId: 's-auto',
    groupId: 'g-2',
    groupTitle: 'Auto Group',
    reason: 'auto_retirement',
    profileId: 'agy-neon',
    profileMode: 'auto',
    calibrationStatus: 'verified',
    triggeredReasons: ['context high'],
    healthSnapshot: {
      sessionId: 's-auto',
      level: 'retire_recommended',
      activeContextTokens: 155_000,
      reasons: ['context high'],
    },
    remindedAt: nowIso,
    autoExecuteAt: nowIso,
    executionRequestId: randomUUID(),
  });
  store.claimProposalForExecution(autoId, ['reminded']);

  const host = {
    stateDir: dir,
    options: {},
    log() {},
    notifyWorkspaceChange() {},
    emitPluginEvent() {},
    async listSessions() {
      return {
        sessions: [
          {
            id: 's-auto',
            nativeId: 's-auto',
            agent: 'agy',
            title: 'Auto Coord',
            cwd: dir,
            updatedAt: nowIso,
            activity: { state: 'idle' },
          },
        ],
        issues: [],
      };
    },
    async readSessionConfiguration(id: string) {
      return {
        session: {
          id,
          nativeId: id,
          agent: 'agy',
          title: 'Auto Coord',
          cwd: dir,
          updatedAt: nowIso,
          activity: { state: 'idle' },
        },
        replySelection: { model: 'gemini-4-neon' },
      };
    },
    async listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
      return [
        {
          sessionId: 's-auto',
          groupId: 'g-2',
          groupTitle: 'Auto Group',
          isCutoverBlocked: blocked,
          ...(blocked && { blockedReason: 'escalation_resolve_in_progress' }),
          openWorkCount: 1,
        },
      ];
    },
    async resolveSessionTarget() {
      return undefined;
    },
    async executeSessionSuccession(input: ExecuteSessionSuccessionInput) {
      executedCount += 1;
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: 's-auto-gen2',
        groupId: input.groupId ?? 'g-2',
        distilled: false,
        transferredWorkCount: 1,
      };
    },
    async verifySessionSuccession(input: { fromSessionId: string; toSessionId: string }) {
      return {
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId,
        verifiedAt: new Date(fakeNow).toISOString(),
        ok: true,
        checks: [],
      };
    },
  } as unknown as PierPluginServerHost;

  const engine = new SuccessionEngine(store, host, { sweepIntervalMs: 0, now: () => fakeNow });
  t.after(async () => {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();

  // P2-4: remind_only proposal recovers to 'reminded' with autoExecuteAt STILL null!
  const recoveredRemind = store.getProposal(remindId);
  assert.equal(recoveredRemind?.status, 'reminded');
  assert.equal(recoveredRemind?.autoExecuteAt, null);

  // Auto proposal recovers with non-null autoExecuteAt
  const recoveredAuto = store.getProposal(autoId);
  assert.equal(recoveredAuto?.status, 'reminded');
  assert.ok(recoveredAuto?.autoExecuteAt !== null);

  // P2-5: While isCutoverBlocked === true (escalation_resolve_in_progress), auto-cutover is deferred
  fakeNow += 10 * 60_000;
  await engine.processDueProposals();
  assert.equal(executedCount, 0, 'isCutoverBlocked must defer unattended cutover');
  assert.ok(store.getProposal(autoId)?.autoExecuteAt);

  // Once unblocked, auto-cutover proceeds cleanly
  blocked = false;
  await engine.processDueProposals();
  assert.equal(executedCount, 1);
});
