import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTurnFailure,
  extractLastFailedUserText,
  extractLastTurnFailure,
  extractTurnFailureLinks,
  isAbnormalReadOnlyAccess,
  isShareReadOnlyAccess,
  normalizeTurnFailure,
  parseResetTimestamp,
  sanitizeActionUrl,
  sanitizeFailureDetail,
  sanitizeTurnFailure,
  sessionTurnFailureSchema,
  splitTextWithSafeUrls,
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

test('classifyTurnFailure extracts Google RPC VALIDATION_REQUIRED links, deduplicates, caps at 4, and redacts sensitive queries', () => {
  const result = classifyTurnFailure({
    text: 'Verification Required',
    detail: {
      code: 403,
      reason: 'VALIDATION_REQUIRED',
      details: [
        JSON.stringify({
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          domain: 'cloudcode-pa.googleapis.com',
          metadata: {
            validation_error_message: 'Verify your account to continue.',
            validation_url:
              'https://accounts.google.com/v3/signin/continue?plt=sample_challenge_token&continue=https://example.com/done?api_key=leak_nested&flowName=GlifWebSignIn&authuser=0&token=secret_tok&cookie=sid123',
            validation_url_link_text: 'Verify your account',
            appeal_url: 'https://support.example.com/appeal?case=42&api_key=secret_key',
            appeal_url_link_text: 'Submit appeal',
            validation_learn_more_url: 'https://support.google.com/accounts?p=example_help',
            validation_learn_more_link_text: 'Learn more',
          },
        }),
        JSON.stringify({
          '@type': 'type.googleapis.com/google.rpc.Help',
          links: [
            {
              description: 'Verify your account',
              url: 'https://accounts.google.com/v3/signin/continue?plt=sample_challenge_token&continue=https://example.com/done&flowName=GlifWebSignIn&authuser=0',
            },
            {
              description: 'Extra Docs 1',
              url: 'https://docs.example.com/verify-1',
            },
            {
              description: 'Extra Docs 2',
              url: 'https://docs.example.com/verify-2',
            },
          ],
        }),
      ],
    },
  });

  assert.equal(result.kind, 'auth_required');
  assert.equal(result.code, 'VALIDATION_REQUIRED');
  assert.equal(result.retryable, false);
  assert.ok(result.links);
  assert.equal(result.links.length, 4, 'links must be deduplicated and capped at 4');
  assert.equal(result.links[0].label, 'Verify your account');
  assert.match(result.links[0].url, /^https:\/\/accounts\.google\.com\/v3\/signin\/continue\?/);
  assert.ok(result.links[0].url.includes('plt=sample_challenge_token'));
  assert.ok(result.links[0].url.includes('flowName=GlifWebSignIn'));
  assert.ok(result.links[0].url.includes('authuser=0'));
  assert.ok(!result.links[0].url.includes('secret_tok'));
  assert.ok(!result.links[0].url.includes('sid123'));
  assert.ok(!result.links[0].url.includes('leak_nested'));
  assert.equal(result.links[1].url, 'https://support.example.com/appeal?case=42');
  assert.equal(result.links[1].label, 'Submit appeal');
  assert.equal(result.links[2].url, 'https://support.google.com/accounts?p=example_help');
  assert.equal(result.links[2].label, 'Learn more');
  assert.equal(result.links[3].url, 'https://docs.example.com/verify-1');
});

test('failure link sanitization strictly rejects non-http(s) XSS protocols, strips userinfo/fragments, and normalizes TurnFailure', () => {
  for (const unsafe of [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(document.cookie)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'mailto:user@example.com',
    'https://example.com/' + 'a'.repeat(2100),
  ]) {
    assert.equal(sanitizeActionUrl(unsafe), undefined, `must reject ${unsafe}`);
  }

  assert.equal(
    sanitizeActionUrl(
      'https://alice:hunter2@accounts.example.com/verify?ok=1&Authorization=Bearer%20eyJabcdef123#access_token=tok999',
    ),
    'https://accounts.example.com/verify?ok=1',
  );

  const extracted = extractTurnFailureLinks({
    links: [
      { url: 'javascript:alert(1)', label: 'evil' },
      { url: 'data:text/html,hi', label: 'evil2' },
      { url: 'https://verify.example.com/step1' },
    ],
    text: 'Please visit [Verify Now](https://verify.example.com/step1) or https://help.example.com/guide.',
  });
  assert.deepEqual(extracted, [
    { url: 'https://verify.example.com/step1', label: 'Verify Now' },
    { url: 'https://help.example.com/guide' },
  ]);

  const sanitized = sanitizeTurnFailure({
    kind: 'auth_required',
    code: 'VALIDATION_REQUIRED',
    detail:
      'Verification needed with api_key=sk-secret1234567890 at https://verify.example.com/go?token=badtok',
    links: [
      { url: 'javascript:alert(1)', label: 'XSS' },
      { url: 'https://verify.example.com/go?token=badtok', label: 'Verify' },
    ],
    retryable: false,
  });
  assert.ok(!sanitized.detail.includes('sk-secret1234567890'));
  assert.ok(!sanitized.detail.includes('badtok'));
  assert.deepEqual(sanitized.links, [{ url: 'https://verify.example.com/go', label: 'Verify' }]);

  const normalized = normalizeTurnFailure(sanitized);
  assert.deepEqual(normalized, sanitized);

  const parsed = sessionTurnFailureSchema.safeParse(sanitized);
  assert.equal(parsed.success, true);
  const badParsed = sessionTurnFailureSchema.safeParse({
    ...sanitized,
    links: [{ url: 'javascript:alert(1)', label: 'XSS' }],
  });
  assert.equal(badParsed.success, false);

  const segments = splitTextWithSafeUrls(
    'See "https://verify.example.com/go?ok=1&api_key=leak" and javascript:alert(1).',
  );
  assert.deepEqual(segments, [
    { kind: 'text', text: 'See "' },
    {
      kind: 'link',
      text: 'https://verify.example.com/go?ok=1',
      href: 'https://verify.example.com/go?ok=1',
    },
    { kind: 'text', text: '" and javascript:alert(1).' },
  ]);

  const failedNotice: Message[] = [
    {
      id: 'm1',
      turnId: 't1',
      role: 'system',
      nativeType: 'errorMessage',
      text: 'Verification Required',
      presentation: {
        kind: 'notice',
        title: '账号需要验证，请在 Antigravity 中完成验证后重发',
        status: 'failed',
        links: [
          {
            url: 'https://accounts.google.com/v3/signin/continue?plt=demo',
            label: 'Verify your account',
          },
        ],
        detail: { code: 403, reason: 'VALIDATION_REQUIRED' },
      },
    },
  ];
  const fromNotice = extractLastTurnFailure(failedNotice);
  assert.equal(fromNotice?.kind, 'auth_required');
  assert.equal(fromNotice?.code, 'VALIDATION_REQUIRED');
  assert.deepEqual(fromNotice?.links, [
    {
      url: 'https://accounts.google.com/v3/signin/continue?plt=demo',
      label: 'Verify your account',
    },
  ]);
});

test('P0-3: sanitizeActionUrl and sanitizeFailureDetail strip extended sensitive query params, userinfo, and raw/encoded fragment secrets idempotently', () => {
  const dirtyUrl =
    'https://alice:hunter2@api.example.com/oauth/cb?ok=1&code=oauth_code_123&sig=sig_abc&signature=full_sig_xyz' +
    '&X-Amz-Signature=amzsig&X-Amz-Credential=amzcred&X-Amz-Security-Token=amzsec' +
    '&X-Goog-Signature=googsig&X-Goog-Credential=googcred&access_key=ak_secret&secret_key=sk_secret' +
    '&private_token=priv_tok&x-auth-token=xauth_tok#access_token%3Dencoded_frag_secret';

  const cleanUrl = sanitizeActionUrl(dirtyUrl);
  assert.equal(cleanUrl, 'https://api.example.com/oauth/cb?ok=1');

  // Raw token-shaped fragments (sk-, ghp_, AIza, Bearer) and double-encoded fragments must be stripped,
  // while benign docs anchors are preserved.
  assert.equal(
    sanitizeActionUrl('https://docs.example.com/billing#sk-proj-abc1234567890xyz'),
    'https://docs.example.com/billing',
  );
  assert.equal(
    sanitizeActionUrl('https://docs.example.com/billing#ghp_1234567890abcdef123456'),
    'https://docs.example.com/billing',
  );
  assert.equal(
    sanitizeActionUrl('https://docs.example.com/billing#AIzaSyD1234567890abcdefghij'),
    'https://docs.example.com/billing',
  );
  assert.equal(
    sanitizeActionUrl('https://docs.example.com/billing#code%253Doauth_double_encoded'),
    'https://docs.example.com/billing',
  );
  assert.equal(
    sanitizeActionUrl('https://docs.example.com/billing#quota-limits'),
    'https://docs.example.com/billing#quota-limits',
  );

  // sanitizeFailureDetail must redact URL userinfo, extended query params, and fragment secrets,
  // while preserving non-userinfo `@` paths, benign anchors, and strict idempotency.
  const detailSample =
    'Auth failed at https://alice:hunter2@api.example.com/cb?ok=1&code=oauth_code_123&sig=sig_abc' +
    '&X-Amz-Signature=amzsig&X-Goog-Credential=googcred&access_key=ak_1&secret_key=sk_1' +
    '&private_token=pt_1&x-auth-token=xt_1#access_token%3Dfrag_secret and https://example.com/@org/repo#help';
  const once = sanitizeFailureDetail(detailSample, 512);
  const twice = sanitizeFailureDetail(once, 512);
  assert.equal(twice, once, 'sanitizeFailureDetail must remain strictly idempotent');
  for (const leaked of [
    'alice',
    'hunter2',
    'oauth_code_123',
    'sig_abc',
    'amzsig',
    'googcred',
    'ak_1',
    'sk_1',
    'pt_1',
    'xt_1',
    'frag_secret',
  ]) {
    assert.ok(!once.includes(leaked), `detail must not leak "${leaked}": ${once}`);
  }
  assert.ok(once.includes('ok=1'), `safe query param must be preserved: ${once}`);
  assert.ok(
    once.includes('https://example.com/@org/repo#help'),
    `benign @path and fragment must be preserved: ${once}`,
  );

  const fragTokenDetail = sanitizeFailureDetail(
    'Failed redirecting to https://docs.example.com/go#AIzaSyD1234567890abcdefghij',
    280,
  );
  assert.ok(!fragTokenDetail.includes('AIzaSyD1234567890abcdefghij'));
  assert.equal(sanitizeFailureDetail(fragTokenDetail, 280), fragTokenDetail);
});
