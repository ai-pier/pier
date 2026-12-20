import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type {
  Adapter,
  NativeDetail,
  NativeSession,
  ReplySettings,
  TurnDelivery,
} from '@ai-pier/core';
import { PierError } from '@ai-pier/core';
import { PierService } from '@ai-pier/core/service';
import { PierClient, PierClientError } from '../../../packages/sdk/src/index.ts';
import { buildServer } from '../src/server.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { computeDispatchDigest } from '../src/storage/journal-logic.ts';

type RouteKind = 'steer' | 'idle' | 'running-without-steer';

interface SentCall {
  settings?: ReplySettings;
  delivery?: TurnDelivery;
  /** Permission the fake authoritative route actually applies (settings wins over adapter memory). */
  effectivePermission?: string;
}

interface ReadCall {
  recentTurns?: number;
}

const nativeSession: NativeSession = {
  nativeId: 'native-one',
  cwd: '/isolated/project',
  title: 'Codex-like',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

const permissionModes = [
  { id: 'default', label: 'Default', description: '' },
  { id: 'acceptEdits', label: 'Accept edits', description: '' },
  { id: 'plan', label: 'Plan', description: '' },
  { id: 'bypassPermissions', label: 'Full access', description: '' },
];

/**
 * Fake source that reproduces the external Codex adapter's authoritative route
 * and its active-turn settings guard: a steer rejects any permission mode that
 * diverges from the live native mode. The route projection used by `read` is
 * the same RPC-derived fact the real adapter uses for its send route.
 */
function createCodexLikeAdapter(state: {
  route: RouteKind;
  /** Authoritative route re-derived inside send; simulates a probe→dispatch flip. */
  routeAtSend?: RouteKind;
  nativePermission: string;
  /** The adapter process's own remembered mode, used only when the envelope omits a mode. */
  adapterRememberedPermission?: string;
  /** Simulate a source whose read projection omits the live permission mode. */
  omitReplySelection?: boolean;
  /** Runs inside the adapter send, after the envelope is recorded, to race a durable write. */
  onSend?: () => void;
  sent: SentCall[];
  readCalls: number;
  reads: ReadCall[];
}): Adapter {
  const replySelection = () =>
    state.omitReplySelection ? undefined : { permissionMode: state.nativePermission };
  const detail = (): NativeDetail => {
    if (state.route === 'steer') {
      return {
        session: { ...nativeSession, activity: { state: 'running' } },
        access: { mode: 'reply' },
        messages: [],
        steerableTurnId: 'turn-live',
        queueableTurnId: 'turn-live',
        replySelection: replySelection(),
      };
    }
    if (state.route === 'running-without-steer') {
      return {
        session: { ...nativeSession, activity: { state: 'running' } },
        access: { mode: 'reply' },
        messages: [],
        replySelection: replySelection(),
      };
    }
    return {
      session: { ...nativeSession, activity: { state: 'idle' } },
      access: { mode: 'reply' },
      messages: [],
      canConfigureReply: true,
      replySelection: replySelection(),
    };
  };
  return {
    agent: 'codexlike',
    list: async () => [nativeSession],
    lookup: async () => nativeSession,
    locate: async (nativeId) => ({ nativeId, cwd: nativeSession.cwd }),
    permissionModes: async () => permissionModes,
    read: async (_nativeId, options) => {
      state.readCalls += 1;
      state.reads.push({ recentTurns: options?.recentTurns });
      return detail();
    },
    send: async (_nativeId, _text, _images, settings, context) => {
      const routeAtSend = state.routeAtSend ?? state.route;
      const effectivePermission = settings?.permissionMode ?? state.adapterRememberedPermission;
      state.sent.push({
        settings,
        delivery: context?.delivery,
        effectivePermission,
      });
      state.onSend?.();
      if (
        routeAtSend === 'steer' &&
        settings?.permissionMode &&
        settings.permissionMode !== state.nativePermission
      ) {
        throw new PierError(
          'reply_settings_unavailable',
          '本轮正在执行，请在下一轮更换模型或思考深度。',
          409,
        );
      }
      return {
        nativeId: nativeSession.nativeId,
        ...(routeAtSend === 'steer' ? { turnId: 'turn-live' } : {}),
      };
    },
  };
}

async function boot() {
  const directory = await mkdtemp(join(tmpdir(), 'pier-reply-permission-'));
  const state: {
    route: RouteKind;
    routeAtSend?: RouteKind;
    nativePermission: string;
    adapterRememberedPermission?: string;
    omitReplySelection?: boolean;
    onSend?: () => void;
    sent: SentCall[];
    readCalls: number;
    reads: ReadCall[];
  } = {
    route: 'idle' as RouteKind,
    nativePermission: 'default',
    sent: [] as SentCall[],
    readCalls: 0,
    reads: [] as ReadCall[],
  };
  const adapter = createCodexLikeAdapter(state);
  const events = new EventStore(directory);
  const journal = new SendJournal(directory);
  const service = new PierService([{ adapter, source: '/isolated/native' }], () => true);
  const app = buildServer({ service, journal, events, plugins: [] });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const nativeId =
    service.runtimeRoots().find(({ agent }) => agent === adapter.agent)!.sourcePrefix +
    '.' +
    nativeSession.nativeId;
  return {
    directory,
    state,
    journal,
    client,
    nativeId,
    async close() {
      await app.close();
      events.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('reverse race: stricter durable plan beats a wider live default across a steer→idle flip', async () => {
  const harness = await boot();
  try {
    // Read projection still shows an active steer at the wider live tier.
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    // The authoritative route re-derived inside send has already flipped to a
    // new turn before the adapter dispatches.
    harness.state.routeAtSend = 'idle';
    // The durable cross-restart fact is stricter than the transient live mode.
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'plan');

    const receipt = await harness.client.send(
      harness.nativeId,
      'race the turn end',
      'aaaaaaaa-0000-4000-8000-000000000001',
    );
    assert.equal(receipt.nativeId, nativeSession.nativeId);
    assert.equal(harness.state.sent.length, 1);
    // The envelope must carry the durable plan, never the wider live default.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'plan');
    assert.notEqual(harness.state.sent[0].settings?.permissionMode, 'default');
    assert.equal(harness.state.sent[0].effectivePermission, 'plan');
    // Mode selection no longer depends on a synchronous route probe: the route
    // is authoritative inside the adapter send, so there is no TOCTOU read.
    assert.equal(harness.state.readCalls, 0, 'no route probe is needed for durable policy');
    // Completion writeback is a same-value CAS: the strict durable tier is kept.
    assert.equal(harness.journal.sessionPermissionMode(harness.nativeId), 'plan');
  } finally {
    await harness.close();
  }
});

test('durable preference wins over a wider transient live mode under a permissive ceiling', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    // The turn flips to a new turn at dispatch, so the wider live mode would
    // otherwise be applied to the new turn.
    harness.state.routeAtSend = 'idle';
    harness.journal.lockSessionPermissionMode(harness.nativeId, 'bypassPermissions');
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'acceptEdits');

    await harness.client.send(
      harness.nativeId,
      'durable not live',
      'aaaaaaaa-0000-4000-8000-000000000002',
    );
    assert.equal(harness.state.sent.length, 1);
    // acceptEdits is within the bypass ceiling and is the durable choice; the
    // transient live default must not replace it.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'acceptEdits');
    assert.equal(harness.state.sent[0].effectivePermission, 'acceptEdits');
    assert.equal(harness.journal.sessionPermissionMode(harness.nativeId), 'acceptEdits');
  } finally {
    await harness.close();
  }
});

test('explicit over-ceiling permission is rejected with 403 even when the turn is active', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    harness.journal.lockSessionPermissionMode(harness.nativeId, 'plan');

    await assert.rejects(
      harness.client.send(harness.nativeId, 'escalate', 'aaaaaaaa-0000-4000-8000-000000000003', {
        settings: { permissionMode: 'acceptEdits' },
      }),
      (error: unknown) =>
        error instanceof PierClientError &&
        error.status === 403 &&
        error.code === 'permission_locked',
    );
    assert.equal(harness.state.sent.length, 0, 'ceiling rejection must not reach the adapter');
  } finally {
    await harness.close();
  }
});

test('explicit divergent mode on an active steer is passed through and surfaces the native conflict, never stripped', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';

    await assert.rejects(
      harness.client.send(
        harness.nativeId,
        'change mode mid-turn',
        'aaaaaaaa-0000-4000-8000-000000000004',
        { settings: { permissionMode: 'acceptEdits' } },
      ),
      (error: unknown) =>
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'reply_settings_unavailable',
    );
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'acceptEdits');
  } finally {
    await harness.close();
  }
});

test('idle new-turn send still inherits the remembered permission mode', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'idle';
    harness.state.nativePermission = 'default';
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'acceptEdits');

    await harness.client.send(
      harness.nativeId,
      'next turn',
      'aaaaaaaa-0000-4000-8000-000000000005',
    );
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'acceptEdits');
  } finally {
    await harness.close();
  }
});

test('durable divergence on a steer yields the structured conflict and never converges to live mode', async () => {
  const harness = await boot();
  try {
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'acceptEdits');
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';

    // The durable acceptEdits is carried; the live steer guard rejects the
    // divergence with the stable conflict code rather than silently widening.
    await assert.rejects(
      harness.client.send(
        harness.nativeId,
        'while running',
        'aaaaaaaa-0000-4000-8000-000000000007',
      ),
      (error: unknown) =>
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'reply_settings_unavailable',
    );
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'acceptEdits');
    // A failed steer performs no completion writeback, so durable memory does
    // not converge to the transient live tier.
    assert.equal(harness.journal.sessionPermissionMode(harness.nativeId), 'acceptEdits');

    // The turn ends. The next idle send inherits the unchanged durable choice.
    harness.state.route = 'idle';
    await harness.client.send(
      harness.nativeId,
      'after the turn ended',
      'aaaaaaaa-0000-4000-8000-000000000008',
    );
    assert.equal(harness.state.sent[1].settings?.permissionMode, 'acceptEdits');
  } finally {
    await harness.close();
  }
});

test('a running runtime that cannot steer still receives remembered inheritance', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'running-without-steer';
    harness.state.nativePermission = 'default';
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'acceptEdits');

    await harness.client.send(
      harness.nativeId,
      'unsteerable runtime',
      'aaaaaaaa-0000-4000-8000-000000000006',
    );
    // Mere file-observer activity is not an authoritative steer route; keep
    // the established new-turn inheritance for runtimes that expose no delivery id.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'acceptEdits');
  } finally {
    await harness.close();
  }
});

test('plain send with neither lock nor memory performs zero route reads', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'idle';
    const receipt = await harness.client.send(
      harness.nativeId,
      'plain message',
      'aaaaaaaa-0000-4000-8000-000000000009',
    );
    assert.equal(receipt.nativeId, nativeSession.nativeId);
    assert.equal(harness.state.readCalls, 0, 'no synchronous probe is needed without policy');
    assert.equal(harness.state.sent[0].settings?.permissionMode, undefined);
  } finally {
    await harness.close();
  }
});

test('probe sees a steer but the turn ends before dispatch: the lock ceiling still wins over stale adapter memory', async () => {
  const harness = await boot();
  try {
    // Probe time: active steer running at the higher 'default' tier.
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    // Dispatch time: the authoritative adapter route has flipped to a new turn.
    harness.state.routeAtSend = 'idle';
    // The adapter process still remembers a tier above the tightened ceiling.
    harness.state.adapterRememberedPermission = 'acceptEdits';
    harness.journal.lockSessionPermissionMode(harness.nativeId, 'plan');

    await harness.client.send(
      harness.nativeId,
      'race the turn end',
      'aaaaaaaa-0000-4000-8000-000000000010',
    );
    assert.equal(harness.state.readCalls, 0, 'mode selection needs no route probe');
    // The envelope must be explicitly ceiling-safe; it must not be omitted and
    // left to the adapter's stale above-ceiling memory.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'plan');
    assert.equal(
      harness.state.sent[0].effectivePermission,
      'plan',
      'the raced new turn must actually run within the ceiling',
    );
  } finally {
    await harness.close();
  }
});

test('locked session with no durable preference sends the ceiling-bounded mode, not the transient live mode', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    harness.state.routeAtSend = 'idle';
    harness.state.adapterRememberedPermission = 'acceptEdits';
    harness.journal.lockSessionPermissionMode(harness.nativeId, 'bypassPermissions');

    await harness.client.send(
      harness.nativeId,
      'safe race',
      'aaaaaaaa-0000-4000-8000-000000000011',
    );
    assert.equal(harness.state.readCalls, 0, 'no route probe is used for the ceiling fallback');
    // With no revisioned preference the immutable ceiling is the explicit safe
    // bound (matching applyRememberedPermissionMode), never the wider adapter
    // memory or the point-in-time live default.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'bypassPermissions');
    assert.equal(harness.state.sent[0].effectivePermission, 'bypassPermissions');
    assert.equal(harness.journal.sessionPermissionMode(harness.nativeId), 'bypassPermissions');
  } finally {
    await harness.close();
  }
});

test('live mode above a tightened ceiling that is still steering fails closed with the native conflict', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    harness.journal.lockSessionPermissionMode(harness.nativeId, 'plan');

    await assert.rejects(
      harness.client.send(
        harness.nativeId,
        'over-ceiling live turn',
        'aaaaaaaa-0000-4000-8000-000000000012',
      ),
      (error: unknown) =>
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'reply_settings_unavailable',
    );
    // The ceiling-safe mode reached the adapter and was rejected by its guard;
    // nothing was silently dispatched at the above-ceiling live tier.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'plan');
  } finally {
    await harness.close();
  }
});

test('a missing live projection does not suppress the durable mode: the authoritative guard still owns the conflict', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    harness.state.omitReplySelection = true;
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'acceptEdits');

    await assert.rejects(
      harness.client.send(
        harness.nativeId,
        'unknown live mode',
        'aaaaaaaa-0000-4000-8000-000000000013',
      ),
      (error: unknown) =>
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'reply_settings_unavailable',
    );
    // Durable policy is read from the journal, not the live projection, so the
    // envelope still carries it even though `read` omits replySelection.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'acceptEdits');
  } finally {
    await harness.close();
  }
});

test('active steer with no durable policy stays settings-free and succeeds as a no-op', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'steer';
    harness.state.nativePermission = 'default';
    harness.state.adapterRememberedPermission = 'default';
    // No lock and no durable preference: nothing to inject, so the steer carries
    // no permission block and the adapter guard accepts it as a same-value no-op.
    const receipt = await harness.client.send(
      harness.nativeId,
      'plain steer',
      'aaaaaaaa-0000-4000-8000-000000000014',
    );
    assert.equal(receipt.turnId, 'turn-live');
    assert.equal(harness.state.sent[0].settings?.permissionMode, undefined);
    assert.equal(harness.state.sent[0].effectivePermission, 'default');
  } finally {
    await harness.close();
  }
});

test('stale completion writeback loses CAS to a newer preference written mid-dispatch', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'idle';
    harness.state.nativePermission = 'default';
    // Baseline durable preference at revision 1.
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'plan');
    // A concurrent explicit preference lands inside the adapter dispatch and
    // bumps the revision before completion reconcile writes back the old mode.
    harness.state.onSend = () => {
      harness.journal.rememberSessionPermissionMode(harness.nativeId, 'acceptEdits');
    };

    await harness.client.send(
      harness.nativeId,
      'concurrent preference',
      'aaaaaaaa-0000-4000-8000-000000000015',
    );

    // This send was authorized and dispatched under the snapshot mode plan.
    assert.equal(harness.state.sent[0].settings?.permissionMode, 'plan');
    // The newer mid-flight preference wins; the stale plan writeback is CAS-rejected.
    const pref = harness.journal.sessionPermissionPreference(harness.nativeId);
    assert.equal(pref.mode, 'acceptEdits');
    assert.equal(pref.revision, 2);
  } finally {
    await harness.close();
  }
});

test('same requestId replay after durable/route drift returns the retained receipt with one adapter send', async () => {
  const harness = await boot();
  try {
    harness.state.route = 'idle';
    harness.state.nativePermission = 'default';
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'acceptEdits');

    const first = await harness.client.send(
      harness.nativeId,
      'idempotent send',
      'aaaaaaaa-0000-4000-8000-000000000016',
    );
    assert.equal(harness.state.sent.length, 1);

    // State drifts after the first completion: the durable preference changes
    // and the live route projection flips. A naive digest over injected policy
    // would now differ and turn the retry into request_conflict.
    harness.journal.rememberSessionPermissionMode(harness.nativeId, 'plan');
    harness.state.route = 'steer';
    harness.state.nativePermission = 'plan';

    const second = await harness.client.send(
      harness.nativeId,
      'idempotent send',
      'aaaaaaaa-0000-4000-8000-000000000016',
    );
    assert.equal(harness.state.sent.length, 1, 'the replay must not reach the adapter again');
    assert.equal(second.nativeId, first.nativeId);
  } finally {
    await harness.close();
  }
});

test('dispatch digest ignores daemon-injected permission when identitySettings is null', () => {
  const clientNoneAtPlan = computeDispatchDigest('same text', {
    cwd: '/p',
    kind: 'message',
    settings: { permissionMode: 'plan' },
    identitySettings: null,
  });
  const clientNoneAtAcceptEdits = computeDispatchDigest('same text', {
    cwd: '/p',
    kind: 'message',
    settings: { permissionMode: 'acceptEdits' },
    identitySettings: null,
  });
  assert.equal(
    clientNoneAtPlan,
    clientNoneAtAcceptEdits,
    'daemon policy drift must not change the client-request identity',
  );

  const explicitPlan = computeDispatchDigest('same text', {
    cwd: '/p',
    kind: 'message',
    settings: { permissionMode: 'plan' },
    identitySettings: { permissionMode: 'plan' },
  });
  const explicitAcceptEdits = computeDispatchDigest('same text', {
    cwd: '/p',
    kind: 'message',
    settings: { permissionMode: 'acceptEdits' },
    identitySettings: { permissionMode: 'acceptEdits' },
  });
  assert.notEqual(
    explicitPlan,
    explicitAcceptEdits,
    'different client choices are distinct requests',
  );
});

test('dispatch digest falls back to effective settings only when identitySettings is omitted', () => {
  const legacy = computeDispatchDigest('same text', {
    cwd: '/p',
    kind: 'message',
    settings: { permissionMode: 'plan' },
  });
  const explicitIdentity = computeDispatchDigest('same text', {
    cwd: '/p',
    kind: 'message',
    settings: { permissionMode: 'plan' },
    identitySettings: { permissionMode: 'plan' },
  });
  assert.equal(legacy, explicitIdentity);

  const driftedEffective = computeDispatchDigest('same text', {
    cwd: '/p',
    kind: 'message',
    settings: { permissionMode: 'acceptEdits' },
  });
  assert.notEqual(legacy, driftedEffective);
});

test('dispatch digest binds text, images, and delivery identity', () => {
  const base = { cwd: '/p', kind: 'message' as const };
  assert.notEqual(computeDispatchDigest('first', base), computeDispatchDigest('second', base));
  assert.notEqual(
    computeDispatchDigest('same', { ...base, images: [{ mediaType: 'image/png', sha256: 'a' }] }),
    computeDispatchDigest('same', { ...base, images: [{ mediaType: 'image/png', sha256: 'b' }] }),
  );
  assert.notEqual(
    computeDispatchDigest('same', { ...base, delivery: { mode: 'steer', turnId: 't1' } }),
    computeDispatchDigest('same', { ...base, delivery: { mode: 'queue', turnId: 't1' } }),
  );
  assert.notEqual(
    computeDispatchDigest('same', { ...base, delivery: { mode: 'steer', turnId: 't1' } }),
    computeDispatchDigest('same', { ...base, delivery: { mode: 'steer', turnId: 't2' } }),
  );
});
