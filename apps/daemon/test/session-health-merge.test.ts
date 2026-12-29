import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionSuccessionRegistry } from '../src/session-target-redirect.ts';

test('readSessionHealth merges all registered health providers with fail-safe isolation', async () => {
  const warnings: Array<{ fields: Record<string, unknown>; message: string }> = [];
  const registry = createSessionSuccessionRegistry((fields, message) => {
    warnings.push({ fields, message });
  });

  // Provider 1: runtime usage provider (notice level, context + disk + later createdAt)
  registry.healthProviders.push({
    pluginId: 'usage',
    item: async (sessionId) => ({
      sessionId,
      level: 'notice',
      activeContextTokens: 110_000,
      contextWindowTokens: 200_000,
      postCompactFloorTokens: 32_000,
      compactionCount: 1,
      humanTurns: 12,
      callCount: 40,
      diskBytes: 12 * 1024 * 1024,
      totalChars: 90_000,
      agent: 'agy',
      sessionCreatedAt: '2026-12-24T09:00:00.000Z',
      observedAt: '2026-12-25T08:00:00.000Z',
      externalInputObserved: false,
      reasons: ['活跃上下文达 110k', '已压缩 1 次'],
    }),
  });

  // Provider 2: throwing provider (must warn and not block provider 3)
  registry.healthProviders.push({
    pluginId: 'broken-provider',
    item: async () => {
      throw new Error('provider boom');
    },
  });

  // Provider 3: external channel signal provider (retire_recommended, externalInputObserved=true, higher counts, earlier createdAt, newer observedAt)
  registry.healthProviders.push({
    pluginId: 'channel-signals',
    item: async (sessionId) => ({
      sessionId,
      level: 'retire_recommended',
      activeContextTokens: 999_999, // first valid value (110_000) must win
      contextWindowTokens: 1_000_000, // first valid value (200_000) must win
      postCompactFloorTokens: 88_000, // first valid value (32_000) must win
      agent: 'other-agent', // first valid value ('agy') must win
      compactionCount: 2,
      humanTurns: 25,
      callCount: 20, // max(40, 20) = 40
      diskBytes: 5 * 1024 * 1024, // max(12MB, 5MB) = 12MB
      totalChars: 180_000,
      distinctScopes: 7,
      externalInputObserved: true,
      sessionCreatedAt: '2026-12-23T22:30:00.000Z',
      observedAt: '2026-12-25T09:15:00.000Z',
      reasons: ['已压缩 1 次', '跨群来源达 7 个'],
    }),
  });

  const merged = await registry.readSessionHealth('sess-1');
  assert.ok(merged);
  assert.equal(merged.sessionId, 'sess-1');
  assert.equal(merged.level, 'retire_recommended');
  assert.equal(merged.activeContextTokens, 110_000);
  assert.equal(merged.contextWindowTokens, 200_000);
  assert.equal(merged.postCompactFloorTokens, 32_000);
  assert.equal(merged.agent, 'agy');
  assert.equal(merged.compactionCount, 2);
  assert.equal(merged.humanTurns, 25);
  assert.equal(merged.callCount, 40);
  assert.equal(merged.diskBytes, 12 * 1024 * 1024);
  assert.equal(merged.totalChars, 180_000);
  assert.equal(merged.distinctScopes, 7);
  assert.equal(merged.externalInputObserved, true);
  assert.equal(merged.sessionCreatedAt, '2026-12-23T22:30:00.000Z');
  assert.equal(merged.observedAt, '2026-12-25T09:15:00.000Z');
  assert.deepEqual(merged.reasons, ['活跃上下文达 110k', '已压缩 1 次', '跨群来源达 7 个']);

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]!.fields.plugin, 'broken-provider');
  assert.equal(warnings[0]!.message, 'pier.plugin.session_health_provider_failed');
});

test('readSessionHealth returns undefined when all providers return undefined or throw', async () => {
  const registry = createSessionSuccessionRegistry(() => {});
  registry.healthProviders.push({
    pluginId: 'empty',
    item: async () => undefined,
  });
  assert.equal(await registry.readSessionHealth('missing'), undefined);
});

test('verifySessionSuccession preserves zero-leak ok status while attaching distillStatus and degradedReason', async () => {
  const registry = createSessionSuccessionRegistry(() => {});
  registry.successionVerifiers.push({
    pluginId: 'matters',
    item: async () => [{ name: 'old_demoted', ok: true, remainingCount: 0 }],
  });

  const receipt = await registry.verifySessionSuccession({
    fromSessionId: 'old-1',
    toSessionId: 'new-2',
    groupId: 'g-1',
    distillStatus: 'degraded',
    degradedReason: 'distill_timeout_fail_open',
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.checks.length, 1);
  assert.equal(receipt.distillStatus, 'degraded');
  assert.equal(receipt.degradedReason, 'distill_timeout_fail_open');
});
