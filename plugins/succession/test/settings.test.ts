import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultSuccessionPolicy, policyPatchSchema } from '../src/model.ts';
import { mergePolicyPatch } from '../src/store-sqlite.ts';
import { resolveSuccessionProfile } from '../src/strategy.ts';
import {
  actionErrorNote,
  degradedNote,
  failureNote,
  historyDegradation,
  historyStatus,
  historyTime,
  triggerText,
} from '../src/web/history.ts';
import {
  charUnit,
  editablePolicy,
  groupStatus,
  groupPickerOptions,
  MB,
  policyPatch,
  toStoredUnits,
} from '../src/web/settings.ts';

test('legacy exemptions take precedence, migrate once and can be removed or changed without resurfacing', () => {
  const original = defaultSuccessionPolicy();
  original.exemptGroupIds = ['past', 'removed', 'both'];
  original.groupOverrides = {
    both: { preset: 'lightweight_daily', dailyIdleMinutes: 42 },
    other: { preset: 'coding' },
  };
  const draft = editablePolicy(original);
  assert.equal(draft.groupOverrides.both.preset, 'disabled');
  assert.equal(original.groupOverrides.both.preset, 'lightweight_daily');
  delete draft.groupOverrides.removed;
  draft.groupOverrides.both = { ...draft.groupOverrides.both, preset: 'lightweight_daily' };
  const patch = policyPatchSchema.parse(policyPatch(original, draft));
  const saved = mergePolicyPatch(original, patch, original.updatedAt);
  assert.deepEqual(saved.exemptGroupIds, []);
  assert.deepEqual(saved.groupOverrides, {
    ...original.groupOverrides,
    past: { preset: 'disabled' },
  });
  assert.deepEqual(editablePolicy(saved), saved);
});

test('migration preserves exemptions beyond the override limit and keys the store rejects', () => {
  const original = defaultSuccessionPolicy();
  original.groupOverrides = Object.fromEntries(
    Array.from({ length: 500 }, (_, i) => [String(i), { preset: 'coding' }]),
  );
  original.exemptGroupIds = ['legacy', '__proto__'];
  const draft = editablePolicy(original);
  assert.equal(Object.hasOwn(draft.groupOverrides, '__proto__'), true);
  const patch = policyPatchSchema.parse(policyPatch(original, draft));
  assert.deepEqual(new Set(patch.exemptGroupIds), new Set(original.exemptGroupIds));
  assert.deepEqual(patch.groupOverrides, original.groupOverrides);
  delete draft.groupOverrides['0'];
  delete draft.groupOverrides['__proto__'];
  const migrated = policyPatchSchema.parse(policyPatch(original, draft));
  assert.deepEqual(migrated.exemptGroupIds, []);
  assert.deepEqual(migrated.groupOverrides?.legacy, { preset: 'disabled' });
});

test('daily preview follows the edited model profile, master switch and explicit group preset', () => {
  const policy = defaultSuccessionPolicy();
  const group = {
    groupId: 'g',
    groupTitle: 'Daily',
    active: true,
    agent: 'agy',
    model: 'some-NEON',
    effectiveMode: 'auto' as const,
  };
  policy.groupOverrides.g = { preset: 'lightweight_daily', dailyRolloverHour: 0 };
  assert.equal(groupStatus(policy, 'g', group).daily?.rolloverHour, 0);
  assert.equal(groupStatus(policy, 'g', group).mode, 'auto');
  policy.profiles[0].mode = 'remind_only';
  assert.equal(groupStatus(policy, 'g', group).limited, true);
  policy.profiles[0].mode = 'disabled';
  assert.equal(groupStatus(policy, 'g', group).mode, 'disabled');
  policy.profiles[0].mode = 'auto';
  policy.autoEnabled = false;
  assert.equal(groupStatus(policy, 'g', group).mode, 'remind_only');
  assert.equal(groupStatus(policy, 'g', group).limited, false);
  policy.groupOverrides.g = { preset: 'disabled' };
  assert.equal(groupStatus(policy, 'g', group).mode, 'disabled');
});

test('multiple coordinators preview each draft mode and actual daily idle minimum independently', () => {
  const policy = defaultSuccessionPolicy();
  policy.groupOverrides.g = { preset: 'lightweight_daily', dailyIdleMinutes: 2 };
  policy.quietWindowMinutes = 15;
  const group = {
    groupId: 'g',
    groupTitle: 'Daily',
    active: true,
    coordinators: [
      { sessionId: 'a', agent: 'codex', model: 'gpt' },
      { sessionId: 'b', agent: 'agy', model: 'Neon' },
    ],
  };
  const preview = () => groupStatus(policy, 'g', group);
  assert.equal(preview().mode, 'partial');
  assert.deepEqual(
    preview().coordinators.map((c) => [c.mode, c.idleMinutes]),
    [
      ['remind_only', 15],
      ['auto', 5],
    ],
  );
  assert.equal(preview().daily?.idleMinutes, 2);
  policy.profiles.find((p) => p.id === 'codex-default')!.mode = 'auto';
  assert.equal(preview().mode, 'auto');
  policy.autoEnabled = false;
  assert.equal(preview().mode, 'remind_only');
  policy.profiles[0].mode = 'disabled';
  assert.equal(preview().mode, 'mixed');
  policy.groupOverrides.g.preset = 'disabled';
  assert.equal(preview().mode, 'disabled');
});

test('the picker requires explicit selection for duplicate names and rejects partial searches even after blur', () => {
  const groups = [
    { groupId: 'alpha-101', groupTitle: '周报汇总', active: true, agent: 'agy' },
    { groupId: 'bravo-202', groupTitle: '周报汇总', active: true, agent: 'codex' },
    { groupId: 'weekly', groupTitle: '周报审核', active: true },
  ];
  const pick = (query: string, selected = '') => groupPickerOptions(groups, query, selected);
  assert.equal(pick('周报汇总').id, undefined);
  assert.equal(pick('周报汇总', 'bravo-202').id, 'bravo-202');
  assert.equal(pick('周报').id, undefined);
  assert.equal(pick('周报审').id, undefined);
  assert.equal(pick('alpha-').id, undefined);
  assert.equal(pick('codex').id, undefined);
  assert.equal(pick('周报审核').id, 'weekly');
  assert.equal(pick('alpha-101').id, 'alpha-101');
  assert.equal(pick('  custom-id  ').id, 'custom-id');
  assert.equal(pick('__proto__').id, undefined);
  assert.equal(pick('').id, undefined);
});

test('edited rhythm and memory settings reach built-in auto profiles without overwriting custom values', () => {
  const original = defaultSuccessionPolicy();
  original.profiles[1].graceMinutes = 70;
  const draft = {
    ...original,
    distillBeforeCutover: false,
    graceMinutes: 8,
    quietWindowMinutes: 0,
  };
  const saved = mergePolicyPatch(original, policyPatch(original, draft), original.updatedAt);
  const profile = resolveSuccessionProfile(saved, { agent: 'agy', model: 'neon' });
  assert.equal(profile.graceMinutes, 8);
  assert.equal(profile.quietWindowMinutes, 0);
  assert.equal(profile.distillBeforeCutover, false);
  assert.equal(saved.profiles[1].graceMinutes, 70);
  assert.deepEqual(policyPatch(original, original).profiles, original.profiles);
});

test('fractional 万字, k chars, K tokens and MB round-trip to exact integer counts', () => {
  assert.equal(toStoredUnits(15.0001, charUnit(false).scale), 150001);
  assert.equal(toStoredUnits(150.001, charUnit(true).scale), 150001);
  assert.equal(toStoredUnits(0.1, charUnit(false).scale), 1000);
  assert.equal(toStoredUnits(320.123, 1000), 320123);
  assert.equal(toStoredUnits(1.5, MB), 1572864);
  for (const scale of [MB, 10000, 1000]) {
    assert.equal(toStoredUnits(1234567 / scale, scale), 1234567);
  }
});

test('history local dates, verification counts and failures stay readable in both languages', () => {
  const now = new Date(2026, 11, 29, 23, 50);
  assert.equal(historyTime(new Date(2026, 11, 29, 22, 4).toISOString(), false, now), '今天 22:04');
  assert.equal(historyTime(new Date(2026, 11, 28, 22, 4).toISOString(), true, now), '12-28 22:04');
  const receipt = {
    fromSessionId: 'old',
    toSessionId: 'new',
    verifiedAt: now.toISOString(),
    ok: true,
    checks: Array.from({ length: 8 }, () => ({
      verifierId: 'v',
      name: 'test',
      ok: true,
      remainingCount: 0,
    })),
  };
  const completed = { status: 'completed' as const, verificationReceipt: receipt };
  assert.equal(historyStatus(completed, false).text, '已完成 · 8/8');
  receipt.checks[0].ok = false;
  assert.match(historyStatus(completed, false).text, /核验异常/);
  assert.equal(historyStatus({ status: 'skipped' }, false).text, '已跳过');
  assert.equal(historyStatus({ status: 'failed' }, false).text, '换班失败');
  assert.equal(historyStatus({ status: 'cancelled' }, false).text, '已取消');
  const item = {
    reason: 'auto_retirement' as const,
    triggeredReasons: ['活跃上下文达 321k（阈值 320k）', '压后地板 56k'],
  };
  assert.equal(
    triggerText(item, true),
    'Context reached 321K (limit 320K) · After compression 56K',
  );
  assert.equal(triggerText(item, false), '上下文达 321K（上限 320K） · 压缩后占用 56K');
});

test('degradation notes explain known cases and never surface raw reasons or suffixes', () => {
  for (const [reason, phrase] of [
    ['distill_timeout_fail_open', '超时'],
    ['skip_read_only:private', '只读'],
    ['skip_last_failure', '上一轮'],
    ['skip_state_running', '仍在处理'],
    ['skip_state_waiting-input', '等待回复'],
    ['skip_state_waiting-approval', '审批'],
    ['skip_state_unknown', '原会话'],
    ['distill_turn_failed', '出错'],
    ['turn.interrupted', '中断'],
    ['turn.failed', '出错'],
    ['distill_send_failed:private', '未能发出'],
    ['skip_unreadable:private', '无法读取'],
    ['new_internal_code:private', '未完成'],
  ]) {
    assert.ok(degradedNote(reason, false).includes(phrase));
    assert.doesNotMatch(degradedNote(reason, false), /_|private/);
    assert.doesNotMatch(degradedNote(reason, true), /_|private|[\u4e00-\u9fff]/);
  }
  const skipped = { distillStatus: 'degraded' as const, fallbackSummaryUsed: false };
  assert.equal(historyDegradation(skipped, false)?.badge, '记忆未整理');
  assert.equal(historyDegradation(skipped, true)?.badge, 'Memory skipped');
  const partial = { ...skipped, degradedReason: 'distill_pending' };
  assert.equal(historyDegradation(partial, false)?.badge, '部分待核实');
  assert.equal(historyDegradation(partial, true)?.badge, 'Review pending');
  assert.match(historyDegradation(partial, false)!.note, /已保存/);
  assert.doesNotMatch(historyDegradation(skipped, false)!.note, /已改用/);
  assert.equal(historyDegradation({ distillStatus: 'degraded' }, false)?.badge, '摘要兜底');
});

test('failureNote formats known handover error codes in ZH/EN and never leaks stacks or raw codes', () => {
  for (const [code, zhPhrase, enPhrase] of [
    ['pier_mcp_unavailable', 'Pier MCP', 'Pier MCP'],
    ['succession_create_failed', '创建新一代主控', 'next-generation'],
    ['permission_mode_unavailable', '权限模式', 'permission mode'],
    ['delivery_unknown', '尚未确认', 'unconfirmed'],
    ['rate_limited', '限流', 'rate limit'],
    ['timeout', '超时', 'timed out'],
  ] as const) {
    const zh = failureNote(
      { errorCode: code, errorMessage: 'raw_internal /tmp/stack.ts:42' },
      false,
    );
    const en = failureNote(
      { errorCode: code, errorMessage: 'raw_internal /tmp/stack.ts:42' },
      true,
    );
    assert.ok(zh.includes(zhPhrase), `${code} ZH should mention ${zhPhrase}`);
    assert.ok(en.includes(enPhrase), `${code} EN should mention ${enPhrase}`);
    assert.doesNotMatch(zh, /_|\/tmp\/|stack\.ts/);
    assert.doesNotMatch(en, /_|\/tmp\/|stack\.ts|[\u4e00-\u9fff]/);
  }

  const unknownZh = failureNote(
    {
      errorCode: 'unexpected_internal_boom',
      errorMessage: 'Error: secret=sk-123456\n    at /private/app/foo.ts:99:1',
    },
    false,
  );
  const unknownEn = failureNote(
    {
      errorCode: 'unexpected_internal_boom',
      errorMessage: 'Error: secret=sk-123456\n    at /private/app/foo.ts:99:1',
    },
    true,
  );
  assert.doesNotMatch(unknownZh, /sk-123456|\/private\/app\/|unexpected_internal_boom/);
  assert.doesNotMatch(
    unknownEn,
    /sk-123456|\/private\/app\/|unexpected_internal_boom|[\u4e00-\u9fff]/,
  );

  // P1-3: actionErrorNote only uses whitelisted error codes and never renders raw Error.message
  const leaked = new Error('HTTP 502 Bad Gateway at /var/lib/pier/secret.key?token=abc_secret_999');
  const safeZh = actionErrorNote(leaked, false);
  const safeEn = actionErrorNote(leaked, true);
  assert.doesNotMatch(safeZh, /502|\/var\/lib|secret\.key|abc_secret_999/);
  assert.doesNotMatch(safeEn, /502|\/var\/lib|secret\.key|abc_secret_999|[\u4e00-\u9fff]/);
  const knownErr = Object.assign(new Error('raw /internal/path'), { code: 'forbidden' });
  assert.match(actionErrorNote(knownErr, false), /无权/);
  assert.doesNotMatch(actionErrorNote(knownErr, false), /\/internal\/path/);
});

test('distillation defaults to five minutes and respects shorter policy overrides', () => {
  assert.equal(defaultSuccessionPolicy().distillTimeoutMs, 300_000);
  assert.equal(policyPatchSchema.parse({ distillTimeoutMs: 60_000 }).distillTimeoutMs, 60_000);
  assert.ok(policyPatchSchema.safeParse({ distillTimeoutMs: 300_000 }).success);
  assert.ok(!policyPatchSchema.safeParse({ distillTimeoutMs: 300_001 }).success);
});
