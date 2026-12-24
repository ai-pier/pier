import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTurnFailure,
  extractLastFailedUserText,
  extractLastTurnFailure,
  isAbnormalReadOnlyAccess,
  isShareReadOnlyAccess,
  parseResetTimestamp,
  sanitizeFailureDetail,
  type Detail,
  type Message,
} from '../src/index.ts';

test('classifyTurnFailure extracts Codex usage_limit_exceeded and human reset time', () => {
  const result = classifyTurnFailure({
    text: '本轮执行失败',
    detail: {
      code: 'usage_limit_exceeded',
      message:
        'You’ve hit your usage limit. Upgrade to Pro or try again at Dec 27th, 2026 11:47 AM.',
    },
    agent: 'codex',
    providerId: 'native',
    observedAt: '2026-12-22T10:00:00.000Z',
  });
  assert.equal(result.kind, 'quota_exhausted');
  assert.equal(result.code, 'usage_limit_exceeded');
  assert.equal(result.retryable, false);
  assert.equal(result.agent, 'codex');
  assert.equal(result.providerId, 'native');
  assert.ok(result.resetsAt, 'resetsAt should be parsed');
  const parsed = new Date(result.resetsAt!);
  assert.equal(parsed.getFullYear(), 2026);
  assert.equal(parsed.getMonth(), 11);
  assert.equal(parsed.getDate(), 27);
  assert.equal(parsed.getHours(), 11);
  assert.equal(parsed.getMinutes(), 47);
  assert.match(result.detail, /hit your usage limit/i);
});

test('parseResetTimestamp handles ISO, UTC human dates, relative countdowns, and rejects invalid dates', () => {
  assert.equal(
    parseResetTimestamp('Rate limit resets at 2026-12-27T11:47:00Z'),
    '2026-12-27T11:47:00.000Z',
  );
  assert.equal(
    parseResetTimestamp('Please try again at December 27th, 2026 at 11:47 AM UTC'),
    '2026-12-27T11:47:00.000Z',
  );
  const ref = Date.parse('2026-12-22T10:00:00.000Z');
  assert.equal(
    parseResetTimestamp('Too many requests, retry in 15 minutes.', ref),
    '2026-12-22T10:15:00.000Z',
  );
  assert.equal(
    parseResetTimestamp('Try again in 1 hour 30 minutes', ref),
    '2026-12-22T11:30:00.000Z',
  );
  assert.equal(parseResetTimestamp('Try again at Feb 30th, 2026 11:47 AM UTC'), undefined);
  assert.equal(parseResetTimestamp('Try again at Dec 27th, 2026 25:99 AM'), undefined);
  assert.equal(parseResetTimestamp('Quota exhausted, try again later'), undefined);
});

test('classifyTurnFailure handles Claude 429, insufficient_quota, auth_required, and context_overflow', () => {
  const claude429 = classifyTurnFailure({
    text: '本轮执行失败',
    detail: {
      status: 429,
      error: {
        type: 'rate_limit_error',
        message: 'HTTP 429 Too many requests. Please retry in 45 seconds.',
      },
    },
    nowMs: Date.parse('2026-12-22T10:00:00.000Z'),
  });
  assert.equal(claude429.kind, 'rate_limited');
  assert.equal(claude429.retryable, true);
  assert.equal(claude429.resetsAt, '2026-12-22T10:00:45.000Z');

  const claudeQuota = classifyTurnFailure({
    detail: {
      error: {
        type: 'invalid_request_error',
        message: 'Your credit balance is too low to access the API.',
      },
    },
  });
  assert.equal(claudeQuota.kind, 'quota_exhausted');
  assert.equal(claudeQuota.retryable, false);
  assert.equal(claudeQuota.resetsAt, undefined);

  const auth401 = classifyTurnFailure({
    detail: { status: 401, code: 'invalid_api_key', message: '401 Unauthorized: invalid api key' },
  });
  assert.equal(auth401.kind, 'auth_required');
  assert.equal(auth401.retryable, false);

  const contextOverflow = classifyTurnFailure({
    detail: {
      code: 'context_length_exceeded',
      message: 'This model maximum context length is 200000 tokens.',
    },
  });
  assert.equal(contextOverflow.kind, 'context_overflow');
  assert.equal(contextOverflow.retryable, false);
});

test('sanitizeFailureDetail redacts secrets and enforces bounded length', () => {
  const raw =
    'Request failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret123456 ' +
    'and api_key=super_secret_value and key sk-proj-abc1234567890xyz ' +
    'at https://api.example.com/v1?token=tok_secret999 ' +
    'x'.repeat(400);
  const sanitized = sanitizeFailureDetail(raw, 280);
  assert.ok(sanitized.length <= 280, `length was ${sanitized.length}`);
  assert.ok(!sanitized.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!sanitized.includes('super_secret_value'));
  assert.ok(!sanitized.includes('sk-proj-abc1234567890xyz'));
  assert.ok(!sanitized.includes('tok_secret999'));
  assert.match(sanitized, /\[REDACTED\]/);
  assert.ok(sanitized.endsWith('…'));

  // P1-1: JSON double-quoted & single/double-quoted key-value secrets must be redacted.
  const jsonPayload =
    'Upstream error: {"password":"hunter2","api_key":"sk-proj-abcdef1234567890","secret":"top-secret"} ' +
    'and password=\'hunter2\' and auth_token="tok_quoted_secret"';
  const redactedJson = sanitizeFailureDetail(jsonPayload, 280);
  assert.ok(!redactedJson.includes('hunter2'), `leaked password: ${redactedJson}`);
  assert.ok(!redactedJson.includes('sk-proj-abcdef1234567890'), `leaked api_key: ${redactedJson}`);
  assert.ok(!redactedJson.includes('top-secret'), `leaked secret: ${redactedJson}`);
  assert.ok(!redactedJson.includes('tok_quoted_secret'), `leaked auth_token: ${redactedJson}`);
  assert.match(redactedJson, /"password":"\[REDACTED\]"/);
  assert.match(redactedJson, /"api_key":"\[REDACTED\]"/);
  assert.match(redactedJson, /password='\[REDACTED\]'/);

  // Redaction must be strictly idempotent across repeated passes (no `[REDACTED]]` corruption).
  for (const sample of [
    'Request failed with api_key=sk_live_secret password=hunter2 secret=top_secret',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig failed',
    jsonPayload,
  ]) {
    const once = sanitizeFailureDetail(sample, 280);
    const twice = sanitizeFailureDetail(once, 280);
    assert.equal(twice, once, `sanitizeFailureDetail must be idempotent for: ${sample}`);
    assert.doesNotMatch(twice, /\[REDACTED\]\]/);
  }
});

test('classifyTurnFailure guards out-of-range numeric timestamps and ignores past prose dates without reset context', () => {
  const refMs = Date.parse('2026-12-22T10:00:00.000Z');

  // P1-2: Extreme numeric timestamps must never throw RangeError.
  for (const badTs of [Number.MAX_SAFE_INTEGER, 1e16, 1e20, -100, Number.POSITIVE_INFINITY]) {
    const out = classifyTurnFailure({
      text: '本轮执行失败',
      detail: {
        code: 'usage_limit_exceeded',
        resets_at: badTs,
        retry_after: badTs,
        message: 'You hit your usage limit.',
      },
      nowMs: refMs,
    });
    assert.equal(out.kind, 'quota_exhausted');
    assert.equal(out.resetsAt, undefined, `badTs=${String(badTs)} must not produce resetsAt`);
  }

  // P1-3: Past prose/log dates without reset cues must not be misparsed as resetsAt.
  const pastProse = classifyTurnFailure({
    text: '本轮执行失败',
    detail: {
      code: 'usage_limit_exceeded',
      message: '2026-12-22T09:00:00Z ERROR Account created Jan 5th, 2024 09:00 AM. Quota exceeded.',
    },
    nowMs: refMs,
  });
  assert.equal(pastProse.kind, 'quota_exhausted');
  assert.equal(pastProse.resetsAt, undefined);
});

test('extractLastTurnFailure derives failure only when latest turn is failed and strips mention envelopes for last user text', () => {
  const failedDetail: Pick<Detail, 'session' | 'messages' | 'turns' | 'provider'> = {
    session: {
      id: 'codex.0123456789abcdef01234567.s1',
      nativeId: 's1',
      agent: 'codex',
      title: 'Quota Session',
      cwd: '/tmp/work',
      updatedAt: '2026-12-22T10:00:00.000Z',
      activity: { state: 'failed' },
    },
    provider: 'native',
    turns: [{ id: 't1', status: 'failed' }],
    messages: [
      {
        id: 'u1',
        turnId: 't1',
        role: 'user',
        text: '请修复单元测试\n\n<pier-mentions>\n- @Ref | id=codex.0123456789abcdef01234567.ref\n</pier-mentions>',
        at: '2026-12-22T09:59:00.000Z',
      },
      {
        id: 'f1',
        turnId: 't1',
        role: 'system',
        nativeType: 'turn/failed',
        text: '本轮执行失败',
        at: '2026-12-22T10:00:00.000Z',
        presentation: {
          kind: 'notice',
          title: '本轮执行失败',
          status: 'failed',
          detail: {
            code: 'usage_limit_exceeded',
            message: 'You’ve hit your usage limit. Try again at Dec 27th, 2026 11:47 AM UTC.',
          },
        },
      },
    ],
  };

  const failure = extractLastTurnFailure(failedDetail);
  assert.ok(failure);
  assert.equal(failure.kind, 'quota_exhausted');
  assert.equal(failure.resetsAt, '2026-12-27T11:47:00.000Z');
  assert.equal(failure.agent, 'codex');
  assert.equal(failure.providerId, 'native');

  assert.equal(
    extractLastFailedUserText(failedDetail.messages, failedDetail.turns),
    '请修复单元测试',
  );

  // Once a later turn completes, lastFailure is no longer reported.
  const recoveredDetail: Pick<Detail, 'session' | 'messages' | 'turns'> = {
    ...failedDetail,
    session: { ...failedDetail.session, activity: { state: 'idle' } },
    turns: [
      { id: 't1', status: 'failed' },
      { id: 't2', status: 'completed' },
    ],
  };
  assert.equal(extractLastTurnFailure(recoveredDetail), undefined);

  // Plain Message[] extraction works directly too.
  const msgArray: Message[] = failedDetail.messages;
  assert.equal(extractLastTurnFailure(msgArray)?.kind, 'quota_exhausted');
});

test('isAbnormalReadOnlyAccess separates normal in-use/pending/capability restrictions from abnormal read-only blocks', () => {
  assert.equal(isAbnormalReadOnlyAccess({ mode: 'reply' }), false);
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reasonCode: 'session_in_use',
      reason: '会话正在执行，请等待当前轮次结束。',
    }),
    false,
  );
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reasonCode: 'identity_pending',
      reason: 'Session identity verification is pending.',
    }),
    false,
  );
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reason: 'capability_insufficient',
    }),
    false,
  );
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reasonCode: 'share_read_only',
      reason: '当前为只读分享会话，仅可查看内容。',
    }),
    false,
  );
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reason: '当前为只读分享会话，仅可查看内容。',
    }),
    false,
  );
  assert.equal(
    isShareReadOnlyAccess({
      mode: 'read-only',
      reasonCode: 'share_read_only',
      reason: 'View only',
    }),
    true,
  );
  assert.equal(
    isShareReadOnlyAccess({
      mode: 'read-only',
      reason: '当前为只读分享会话，仅可查看内容。',
    }),
    true,
  );
  assert.equal(
    isShareReadOnlyAccess({
      mode: 'read-only',
      reasonCode: 'session_in_use',
      reason: 'In use',
    }),
    false,
  );
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reasonCode: 'ownership_conflict',
      reason: 'Session ownership conflict.',
    }),
    true,
  );
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reasonCode: 'native_context_unavailable',
      reason: 'Native context unavailable.',
    }),
    true,
  );
  assert.equal(
    isAbnormalReadOnlyAccess({
      mode: 'read-only',
      reason: 'Codex 原生会话报告运行错误。',
    }),
    true,
  );
});
