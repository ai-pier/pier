import assert from 'node:assert/strict';
import test from 'node:test';
import type { QuotaOverviewItem, QuotaWindow } from '@ai-pier/core';
import { summarizeQuotaOverview, type QuotaOverviewSnapshot } from '@ai-pier/sdk';
import {
  buildWorldQuotaViewModel,
  formatQuotaPercent,
  formatQuotaResetText,
} from '../src/quota-view-model.ts';

function makeSnapshot(
  items: readonly QuotaOverviewItem[],
  now: number,
  locale: 'zh' | 'en' = 'zh',
): QuotaOverviewSnapshot {
  const summary = summarizeQuotaOverview(items, now, locale);
  return {
    ...summary,
    phase: 'ready',
    items,
    quotaAvailable: items.length > 0,
    quotaHasProvider: true,
    supportedChannelCount: items.reduce((sum, item) => sum + item.views.length, 0),
    paused: false,
    now,
  };
}

test('merges Agy App + Agy CLI into one Agy card, prioritizes Weekly 79.6%, separates Codex, hides unsupported views, and fixes resetting text', () => {
  const now = Date.parse('2026-12-26T00:25:00Z');
  const observedAt = '2026-12-26T00:20:00Z';
  const agyWindows: readonly QuotaWindow[] = [
    {
      id: 'Gemini Models:gemini-weekly',
      label: 'Gemini Models · Weekly Limit Remaining',
      modelMatch: { kind: 'group', groupId: 'Gemini Models', modelIds: ['gemini-pro'] },
      metric: { kind: 'percent', usedPercent: 20.4, remainingPercent: 79.6 },
      resetsAt: '2026-12-31T14:41:58Z',
      observedAt,
      source: 'active',
    },
    {
      id: 'Gemini Models:gemini-5h',
      label: 'Gemini Models · Five Hour Limit Remaining',
      modelMatch: { kind: 'group', groupId: 'Gemini Models', modelIds: ['gemini-pro'] },
      metric: { kind: 'percent', usedPercent: 1.6, remainingPercent: 98.4 },
      resetsAt: '2026-12-25T20:41:58Z', // already past -> resetInMs === 0
      observedAt,
      source: 'active',
    },
    {
      id: 'Claude and GPT models:3p-weekly',
      label: 'Claude and GPT models · Weekly Limit Remaining',
      modelMatch: {
        kind: 'group',
        groupId: 'Claude and GPT models',
        modelIds: ['claude-sonnet'],
      },
      metric: { kind: 'percent', usedPercent: 77.8, remainingPercent: 22.2 },
      resetsAt: '2026-12-31T17:23:05Z',
      observedAt,
      source: 'active',
    },
    {
      id: 'Claude and GPT models:3p-5h',
      label: 'Claude and GPT models · Five Hour Limit Remaining',
      modelMatch: {
        kind: 'group',
        groupId: 'Claude and GPT models',
        modelIds: ['claude-sonnet'],
      },
      metric: { kind: 'percent', usedPercent: 0, remainingPercent: 100 },
      observedAt,
      source: 'active',
    },
  ];

  const items: QuotaOverviewItem[] = [
    {
      deviceId: 'dev-1',
      status: 'ready',
      views: [
        // Unsupported proxy provider view -> must be hidden from main cards
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'agy-app.bind1',
            owner: { kind: 'provider', providerId: 'custom-proxy-codex' },
            quotaScopeId: 'scope-proxy-1',
            accountGeneration: 'gen-1',
          },
          capabilities: { passive: false, active: 'unsupported' },
          current: { kind: 'unavailable', reason: 'unsupported' },
          freshness: 'stale',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:23:00Z',
        },
        // Agy App view
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'agy-app.bind1',
            owner: { kind: 'runtime', agent: 'agy-app' },
            quotaScopeId: 'scope-agy-shared',
            accountGeneration: 'gen-2',
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'agy-app.bind1',
                owner: { kind: 'runtime', agent: 'agy-app' },
                quotaScopeId: 'scope-agy-shared',
                accountGeneration: 'gen-2',
              },
              label: 'Agy App',
              observedAt: '2026-12-26T00:20:00Z',
              completeness: 'complete',
              windows: agyWindows,
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:23:00Z',
        },
        // Agy CLI view (same shared quotaScopeId -> MUST merge with Agy App!)
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'agy.bind2',
            owner: { kind: 'runtime', agent: 'agy' },
            quotaScopeId: 'scope-agy-shared',
            accountGeneration: 'gen-2',
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'agy.bind2',
                owner: { kind: 'runtime', agent: 'agy' },
                quotaScopeId: 'scope-agy-shared',
                accountGeneration: 'gen-2',
              },
              label: 'Agy CLI',
              observedAt: '2026-12-26T00:21:00Z',
              completeness: 'complete',
              windows: agyWindows,
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:23:00Z',
        },
        // Codex runtime view -> MUST stay completely separate from Agy!
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'codex.bind3',
            owner: { kind: 'runtime', agent: 'codex' },
            quotaScopeId: 'scope-codex-1',
            accountGeneration: 'gen-3',
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'codex.bind3',
                owner: { kind: 'runtime', agent: 'codex' },
                quotaScopeId: 'scope-codex-1',
                accountGeneration: 'gen-3',
              },
              label: 'Codex',
              observedAt: '2026-12-26T00:22:00Z',
              completeness: 'complete',
              windows: [
                {
                  id: 'codex-5h',
                  label: '5h Window',
                  modelMatch: { kind: 'all' },
                  metric: { kind: 'percent', usedPercent: 10, remainingPercent: 90 },
                  resetsAt: '2026-12-26T04:00:00Z',
                  observedAt,
                  source: 'active',
                },
                {
                  id: 'codex-weekly',
                  label: 'Weekly Limit',
                  modelMatch: { kind: 'all' },
                  metric: { kind: 'percent', usedPercent: 35, remainingPercent: 65 },
                  resetsAt: '2026-12-30T00:00:00Z',
                  observedAt,
                  source: 'active',
                },
              ],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:23:00Z',
        },
      ],
    },
    // Second device with empty unavailable Agy & Codex placeholders -> suppressed because dev-1 has live data
    {
      deviceId: 'dev-2',
      status: 'ready',
      views: [
        {
          target: {
            deviceId: 'dev-2',
            sourceBindingId: 'agy-app.other',
            owner: { kind: 'runtime', agent: 'agy-app' },
            quotaScopeId: 'scope-other-agy',
            accountGeneration: 'gen-4',
          },
          capabilities: { passive: false, active: 'supported' },
          current: { kind: 'unavailable', reason: 'not-observed' },
          freshness: 'stale',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:23:00Z',
        },
        {
          target: {
            deviceId: 'dev-2',
            sourceBindingId: 'codex.other',
            owner: { kind: 'runtime', agent: 'codex' },
            quotaScopeId: 'scope-other-codex',
            accountGeneration: 'gen-5',
          },
          capabilities: { passive: false, active: 'supported' },
          current: { kind: 'unavailable', reason: 'not-observed' },
          freshness: 'stale',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:23:00Z',
        },
      ],
    },
  ];

  const vm = buildWorldQuotaViewModel(makeSnapshot(items, now, 'zh'), false);

  // Unsupported proxy view hidden cleanly
  assert.equal(vm.hiddenUnsupportedCount, 1);

  // Exactly 2 distinct runtime cards: Agy (merged App+CLI) & Codex (separate!)
  assert.equal(vm.cards.length, 2);
  assert.deepEqual(
    vm.cards.map((c) => c.title),
    ['Agy', 'Codex'],
  );
  assert.equal(vm.runtimeTabs.length, 2);

  // Verify Agy merged card
  const agy = vm.cards[0]!;
  assert.deepEqual(agy.mergedSources, ['App', 'CLI']);
  assert.equal(agy.primaryPercent, 79.6);
  assert.equal(agy.primaryIsWeekly, true);
  assert.equal(agy.pools.length, 2);
  assert.equal(agy.pools[0]!.label, 'Gemini Models');
  assert.equal(agy.pools[0]!.headlinePercent, 79.6);
  assert.equal(agy.pools[0]!.windows[0]!.horizon, 'weekly');
  assert.equal(agy.pools[0]!.windows[0]!.horizonLabel, '周额度');
  assert.equal(agy.pools[0]!.windows[1]!.horizon, 'five_hour');
  // Must NOT produce '即将重置后重置'!
  assert.equal(agy.pools[0]!.windows[1]!.resetText, '即将重置');
  assert.equal(agy.pools[1]!.label, 'Claude and GPT models');
  assert.equal(agy.pools[1]!.headlinePercent, 22.2);
  assert.equal(agy.secondaryPools.length, 1);
  assert.equal(agy.secondaryPools[0]!.percent, 22.2);
  assert.equal(agy.secondaryPools[0]!.tone, 'warn');

  // Verify Codex separate card: Weekly sorted first & used as primaryPercent (65%, not 5h 90%)
  const codex = vm.cards[1]!;
  assert.equal(codex.runtimeKey, 'runtime:codex');
  assert.equal(codex.primaryPercent, 65);
  assert.equal(codex.primaryIsWeekly, true);
  assert.equal(codex.pools.length, 1);
  assert.equal(codex.pools[0]!.windows[0]!.horizon, 'weekly');
  assert.equal(codex.pools[0]!.windows[1]!.horizon, 'five_hour');

  // Verify per-runtime HUD chips distinguish Agy (79.6%) and Codex (65%) separately
  assert.equal(vm.hudChips.length, 2);
  assert.equal(vm.hudChips[0]!.title, 'Agy');
  assert.equal(vm.hudChips[0]!.percent, 79.6);
  assert.equal(vm.hudChips[0]!.isWeekly, true);
  assert.equal(vm.hudChips[1]!.title, 'Codex');
  assert.equal(vm.hudChips[1]!.percent, 65);
  assert.equal(vm.hudChips[1]!.isWeekly, true);
});

test('formats quota percentages and reset labels cleanly in zh and en without duplicate suffix', () => {
  assert.equal(formatQuotaPercent(79.6), '79.6%');
  assert.equal(formatQuotaPercent(100), '100%');
  assert.equal(formatQuotaPercent(22.2), '22.2%');
  assert.equal(formatQuotaResetText({ resetInMs: 0, resetLabel: '即将重置' }, false), '即将重置');
  assert.equal(
    formatQuotaResetText({ resetInMs: 0, resetLabel: 'resetting' }, true),
    'Resetting soon',
  );
  assert.equal(
    formatQuotaResetText({ resetInMs: 3600_000, resetLabel: '1小时00分' }, false),
    '1小时00分后重置',
  );
  assert.equal(
    formatQuotaResetText({ resetInMs: 3600_000, resetLabel: '1h 00m' }, true),
    'Resets in 1h 00m',
  );
});

test('R1 P1-2: merged sibling view without windows or active=supported is NOT double-counted in hiddenUnsupportedCount', () => {
  const now = Date.parse('2026-12-26T00:30:00Z');
  const observedAt = '2026-12-26T00:25:00Z';
  const items: QuotaOverviewItem[] = [
    {
      deviceId: 'dev-1',
      status: 'ready',
      views: [
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'agy-app.bind1',
            owner: { kind: 'runtime', agent: 'agy-app' },
            quotaScopeId: 'scope-agy-shared',
            accountGeneration: 'gen-2',
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'agy-app.bind1',
                owner: { kind: 'runtime', agent: 'agy-app' },
                quotaScopeId: 'scope-agy-shared',
                accountGeneration: 'gen-2',
              },
              label: 'Agy App',
              observedAt,
              completeness: 'complete',
              windows: [
                {
                  id: 'Gemini Models:gemini-weekly',
                  label: 'Gemini Models · Weekly Limit Remaining',
                  modelMatch: { kind: 'group', groupId: 'Gemini Models', modelIds: ['gemini-pro'] },
                  metric: { kind: 'percent', usedPercent: 20, remainingPercent: 80 },
                  resetsAt: '2026-12-31T14:41:58Z',
                  observedAt,
                  source: 'active',
                },
              ],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
          fetchedAt: observedAt,
        },
        // Same-pool sibling without windows and without active='supported' -> merged into agy-app account.owners
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'agy.bind2',
            owner: { kind: 'runtime', agent: 'agy' },
            quotaScopeId: 'scope-agy-shared',
            accountGeneration: 'gen-2',
          },
          capabilities: { passive: false, active: 'experimental' },
          current: { kind: 'unavailable', reason: 'not-observed' },
          freshness: 'stale',
          connectivity: 'online',
          fetchedAt: observedAt,
        },
      ],
    },
  ];

  const vm = buildWorldQuotaViewModel(makeSnapshot(items, now, 'zh'), false);
  assert.equal(vm.cards.length, 1);
  assert.deepEqual(vm.cards[0]!.mergedSources, ['App', 'CLI']);
  assert.equal(vm.hiddenUnsupportedCount, 0);
});

test('R1 P2-2: items-free snapshot sums local hidden accounts and SDK unsupportedCount', () => {
  const now = Date.parse('2026-12-26T00:30:00Z');
  const snapshot: QuotaOverviewSnapshot = {
    phase: 'ready',
    items: [],
    accounts: [
      {
        key: 'dev-1|codex.b1|scope-codex-1',
        deviceId: 'dev-1',
        deviceStatus: 'ready',
        owner: { kind: 'runtime', agent: 'codex' },
        owners: [{ kind: 'runtime', agent: 'codex' }],
        label: 'Codex',
        availability: 'available',
        freshness: 'fresh',
        connectivity: 'online',
        exhausted: false,
        remainingPercent: 75,
        windows: [
          {
            id: 'codex-weekly',
            label: 'Weekly Limit',
            remainingPercent: 75,
            usedPercent: 25,
            unlimited: false,
            exhausted: false,
            optional: false,
          },
        ],
      },
      {
        key: 'dev-1|claude.b2|scope-claude-empty',
        deviceId: 'dev-1',
        deviceStatus: 'ready',
        owner: { kind: 'runtime', agent: 'claude' },
        owners: [{ kind: 'runtime', agent: 'claude' }],
        label: 'Claude',
        availability: 'unavailable',
        freshness: 'stale',
        connectivity: 'online',
        exhausted: false,
        windows: [],
      },
    ],
    exhaustedCount: 0,
    unsupportedCount: 2,
    quotaAvailable: true,
    quotaHasProvider: true,
    supportedChannelCount: 2,
    paused: false,
    now,
  };

  const vm = buildWorldQuotaViewModel(snapshot, false);
  assert.equal(vm.cards.length, 1);
  assert.equal(vm.cards[0]!.title, 'Codex');
  assert.equal(vm.hiddenUnsupportedCount, 3);
});
