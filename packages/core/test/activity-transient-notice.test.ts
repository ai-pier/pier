import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activityTransientNoticeKinds,
  applyActivityTransientNotice,
  isActivityTransientNoticeKind,
  isSameTransientNotice,
  mergeProjectedActivity,
  normalizeActivityTransientNotice,
  projectCompactSession,
  projectSessionActivity,
  sanitizeActivityTransientNotice,
  TRANSIENT_NOTICE_MAX_ATTEMPT,
  TRANSIENT_NOTICE_MAX_MESSAGE_CHARS,
  transientNoticeSignature,
  type Activity,
  type ActivityTransientNotice,
  type Adapter,
  type NativeSession,
  type Session,
} from '../src/index.ts';
import { PierService } from '../src/service.ts';

test('activityTransientNoticeKinds exposes the exact neutral union and validates kinds', () => {
  assert.deepEqual(
    [...activityTransientNoticeKinds],
    ['retrying', 'upstream_error', 'rate_limited', 'auth_issue', 'warning'],
  );
  for (const kind of activityTransientNoticeKinds) {
    assert.equal(isActivityTransientNoticeKind(kind), true);
  }
  assert.equal(isActivityTransientNoticeKind('unknown'), false);
  assert.equal(isActivityTransientNoticeKind(''), false);
  assert.equal(isActivityTransientNoticeKind(null), false);
});

test('sanitizeActivityTransientNotice redacts secrets, enforces length cap, and stays idempotent', () => {
  const secretSamples = [
    'Upstream 401 Authorization: Bearer sk-secretToken1234567890abcdef',
    'Proxy rejected Authorization: Basic dXNlcjpzdXBlcnNlY3JldHBhc3M=',
    'Request failed with x-api-key: my-super-secret-key-99999',
    'Invalid token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNDU2In0.signaturePayload123',
    'Connect https://alice:topsecret@api.example.com/v1/chat?api_key=sk-1234567890abcdef&ok=1#access_token=fragsecret',
    '{"password":"my-password-123","api_key":"ghp_1234567890abcdef1234567890"}',
  ];

  for (const rawMessage of secretSamples) {
    const once = sanitizeActivityTransientNotice({
      kind: 'auth_issue',
      message: rawMessage,
      attempt: 2,
      at: '2026-12-31T14:43:00.000Z',
    });
    assert.ok(once, `expected sanitized notice for: ${rawMessage}`);
    assert.equal(once.kind, 'auth_issue');
    assert.equal(once.attempt, 2);
    assert.equal(once.at, '2026-12-31T14:43:00.000Z');
    assert.ok(once.message.length <= TRANSIENT_NOTICE_MAX_MESSAGE_CHARS);
    for (const leaked of [
      'sk-secretToken1234567890abcdef',
      'dXNlcjpzdXBlcnNlY3JldHBhc3M=',
      'my-super-secret-key-99999',
      'eyJhbGciOiJIUzI1NiJ9',
      'topsecret',
      'sk-1234567890abcdef',
      'fragsecret',
      'my-password-123',
      'ghp_1234567890abcdef1234567890',
    ]) {
      assert.equal(
        once.message.includes(leaked),
        false,
        `secret "${leaked}" leaked in "${once.message}"`,
      );
    }
    const twice = sanitizeActivityTransientNotice(once);
    assert.deepEqual(twice, once, 'sanitization must be strictly idempotent');
  }

  // Ordinary messages mentioning the word "token" without a secret assignment stay readable.
  const benign = sanitizeActivityTransientNotice({
    kind: 'warning',
    message: 'Response exceeded output token budget; retrying compact step',
  });
  assert.equal(benign?.message, 'Response exceeded output token budget; retrying compact step');
});

test('sanitizeActivityTransientNotice bounds length without splitting surrogate pairs and validates attempt/at', () => {
  const longText = 'Upstream timeout: ' + 'x'.repeat(500);
  const clamped = sanitizeActivityTransientNotice({
    kind: 'retrying',
    message: longText,
    attempt: 4,
  });
  assert.ok(clamped);
  assert.ok(clamped.message.length <= TRANSIENT_NOTICE_MAX_MESSAGE_CHARS);
  assert.ok(clamped.message.endsWith('…'));

  // Place a surrogate pair straddling index 239 so clamping never emits a lone high surrogate.
  const emojiBoundary = 'a'.repeat(TRANSIENT_NOTICE_MAX_MESSAGE_CHARS - 2) + '🔥' + 'z'.repeat(40);
  const clampedEmoji = sanitizeActivityTransientNotice({
    kind: 'warning',
    message: emojiBoundary,
  });
  assert.ok(clampedEmoji);
  assert.ok(clampedEmoji.message.length <= TRANSIENT_NOTICE_MAX_MESSAGE_CHARS);
  const penultimate = clampedEmoji.message.charCodeAt(clampedEmoji.message.length - 2);
  assert.equal(penultimate >= 0xd800 && penultimate <= 0xdbff, false);

  // Reject invalid attempts (0, negative, float, NaN, string) while keeping valid positive ints.
  for (const badAttempt of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3']) {
    const out = sanitizeActivityTransientNotice({
      kind: 'retrying',
      message: 'Connection reset by peer',
      attempt: badAttempt,
    });
    assert.ok(out);
    assert.equal(out.attempt, undefined, `attempt ${String(badAttempt)} must be omitted`);
  }
  const cappedAttempt = sanitizeActivityTransientNotice({
    kind: 'retrying',
    message: 'Still retrying',
    attempt: TRANSIENT_NOTICE_MAX_ATTEMPT + 50,
  });
  assert.equal(cappedAttempt?.attempt, TRANSIENT_NOTICE_MAX_ATTEMPT);

  // Invalid `at` timestamps are omitted; invalid kinds or blank messages reject the whole notice.
  const badAt = sanitizeActivityTransientNotice({
    kind: 'upstream_error',
    message: '502 Bad Gateway',
    at: 'not-a-timestamp',
  });
  assert.deepEqual(badAt, { kind: 'upstream_error', message: '502 Bad Gateway' });

  assert.equal(sanitizeActivityTransientNotice({ kind: 'bogus', message: 'oops' }), undefined);
  assert.equal(
    sanitizeActivityTransientNotice({ kind: 'warning', message: '   \n\t  ' }),
    undefined,
  );
  assert.equal(sanitizeActivityTransientNotice(null), undefined);
  assert.equal(sanitizeActivityTransientNotice([]), undefined);
});

test('transientNotice is active ONLY during running state across helpers, projection, compact catalog, and PierService', async () => {
  const notice: ActivityTransientNotice = {
    kind: 'retrying',
    message: 'Upstream request timed out',
    attempt: 3,
    at: '2026-12-31T14:43:00.000Z',
  };

  // Running preserves canonical notice and keeps object identity when already clean.
  const runningClean: Activity = { state: 'running', transientNotice: notice };
  assert.deepEqual(normalizeActivityTransientNotice(runningClean), notice);
  assert.equal(applyActivityTransientNotice(runningClean), runningClean);

  // Every non-running state strips transientNotice.
  for (const state of [
    'idle',
    'failed',
    'interrupted',
    'waiting-approval',
    'waiting-input',
    'unknown',
  ] as const) {
    const raw: Activity = { state, transientNotice: notice };
    assert.equal(normalizeActivityTransientNotice(raw), undefined);
    const stripped = applyActivityTransientNotice(raw);
    assert.equal(stripped.transientNotice, undefined);
    assert.equal('transientNotice' in stripped, false);
  }

  // projectSessionActivity preserves notice while running, strips when approvals/questions override to waiting-*.
  assert.deepEqual(projectSessionActivity({ activity: runningClean }).transientNotice, notice);
  assert.equal(
    projectSessionActivity({ activity: runningClean, approvalsCount: 1 }).transientNotice,
    undefined,
  );
  assert.equal(
    projectSessionActivity({ activity: runningClean, pendingQuestionsCount: 1 }).transientNotice,
    undefined,
  );

  // mergeProjectedActivity does NOT resurrect cleared transientNotice from prior running snapshot.
  const cleared = mergeProjectedActivity(runningClean, { state: 'running' });
  assert.equal(cleared.transientNotice, undefined);

  // projectCompactSession preserves sanitized notice while running and strips when idle.
  const baseSession: Session = {
    id: `codex.${'a'.repeat(24)}.s1`,
    nativeId: 's1',
    agent: 'codex',
    title: 'Retry visibility',
    cwd: '/tmp/work',
    updatedAt: '2026-12-31T14:43:00.000Z',
    activity: runningClean,
  };
  assert.deepEqual(projectCompactSession(baseSession).activity.transientNotice, notice);
  assert.equal(
    projectCompactSession({ ...baseSession, activity: { state: 'idle', transientNotice: notice } })
      .activity.transientNotice,
    undefined,
  );

  // Signature and equality helpers detect every change cleanly.
  assert.equal(isSameTransientNotice(notice, { ...notice }), true);
  assert.equal(isSameTransientNotice(notice, { ...notice, attempt: 4 }), false);
  assert.notEqual(
    transientNoticeSignature(notice),
    transientNoticeSignature({ ...notice, attempt: 4 }),
  );
  assert.equal(transientNoticeSignature(undefined), '');

  // PierService sanitizes transientNotice at the single source of truth boundary.
  const meta: NativeSession = {
    nativeId: 'live-1',
    title: 'Live session',
    cwd: '/tmp/work',
    updatedAt: '2026-12-31T14:43:00.000Z',
    activity: {
      state: 'running',
      transientNotice: {
        kind: 'retrying',
        message: 'Connect failed Bearer sk-secretToken1234567890abcdef',
        attempt: 2,
      },
    },
  };
  const adapter: Adapter = {
    agent: 'codex',
    list: async () => [meta],
    lookup: async () => meta,
    read: async () => ({ session: meta, messages: [], access: { mode: 'reply' } }),
    send: async (id) => ({ nativeId: id }),
  };
  const service = new PierService([{ adapter, source: '/tmp/work' }], () => true);
  const listed = await service.list();
  const s = listed.sessions[0]!;
  assert.equal(s.activity.transientNotice?.kind, 'retrying');
  assert.equal(s.activity.transientNotice?.attempt, 2);
  assert.equal(s.activity.transientNotice?.message.includes('sk-secretToken'), false);

  meta.activity = { state: 'idle', transientNotice: notice };
  const detail = await service.read(s.id);
  assert.equal(detail.session.activity.state, 'idle');
  assert.equal(detail.session.activity.transientNotice, undefined);
});
