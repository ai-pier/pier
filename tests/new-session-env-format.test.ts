import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeProviderId } from '../packages/core/src/index.ts';
import {
  formatCompactCwd,
  formatExecutionPresetDisplay,
  formatMatterSummaryLabel,
  isNativePresetProvider,
} from '../apps/web/src/home-env-format.ts';

test('formatCompactCwd renders trailing project folder names without blind prefix truncation', () => {
  assert.equal(formatCompactCwd(''), '');
  assert.equal(formatCompactCwd('   '), '');
  assert.equal(formatCompactCwd('/'), '/');
  assert.equal(formatCompactCwd('///'), '/');
  assert.equal(formatCompactCwd('/workspace'), '/workspace');
  assert.equal(formatCompactCwd('/usr/src'), '/usr/src');

  // POSIX home directories and direct children
  assert.equal(formatCompactCwd('/home/alice'), '~');
  assert.equal(formatCompactCwd('/Users/alice/'), '~');
  assert.equal(formatCompactCwd('/data00/home/alice'), '~');
  assert.equal(formatCompactCwd('/home/alice/olh-collection'), '~/olh-collection');
  assert.equal(formatCompactCwd('/Users/alice/agent-dialogue-github/'), '~/agent-dialogue-github');
  assert.equal(formatCompactCwd('/data00/home/alice/project'), '~/project');

  // Deeper POSIX paths focus on the trailing project directory
  assert.equal(
    formatCompactCwd('/home/alice/work/team/agent-dialogue-github'),
    '…/agent-dialogue-github',
  );
  assert.equal(formatCompactCwd('/var/lib/workspaces/demo-service'), '…/demo-service');

  // Explicit home parameter
  assert.equal(formatCompactCwd('/srv/u/bob', '/srv/u/bob'), '~');
  assert.equal(formatCompactCwd('/srv/u/bob/repo', '/srv/u/bob'), '~/repo');
  assert.equal(formatCompactCwd('/srv/u/bob/a/repo', '/srv/u/bob'), '…/repo');

  // Tilde-prefixed inputs
  assert.equal(formatCompactCwd('~'), '~');
  assert.equal(formatCompactCwd('~/repo'), '~/repo');
  assert.equal(formatCompactCwd('~/work/repo'), '…/repo');

  // Windows paths
  assert.equal(formatCompactCwd('C:\\'), 'C:\\');
  assert.equal(formatCompactCwd('C:\\repo'), 'C:\\repo');
  assert.equal(formatCompactCwd('C:\\Users\\dev\\repo'), '…\\repo');
  assert.equal(formatCompactCwd('D:\\work\\team\\service\\'), '…\\service');
  assert.equal(formatCompactCwd('C:\\Users\\dev', 'C:\\Users\\dev'), '~');

  // Relative paths
  assert.equal(formatCompactCwd('my-app'), 'my-app');
  assert.equal(formatCompactCwd('a/b/my-app'), '…/my-app');
});

test('formatMatterSummaryLabel strips redundant prefix next to matter icon', () => {
  assert.equal(formatMatterSummaryLabel('事项：Design System Polish'), 'Design System Polish');
  assert.equal(formatMatterSummaryLabel('事项: AI Pier'), 'AI Pier');
  assert.equal(formatMatterSummaryLabel('Matter: Design System Polish'), 'Design System Polish');
  assert.equal(formatMatterSummaryLabel('独立会话'), '独立会话');
  assert.equal(formatMatterSummaryLabel('AI Pier · 主控'), 'AI Pier · 主控');
  assert.equal(formatMatterSummaryLabel('   '), '');
});

test('formatExecutionPresetDisplay omits redundant native provider labels and keeps proxy channel names', () => {
  assert.equal(isNativePresetProvider(undefined), true);
  assert.equal(isNativePresetProvider(''), true);
  assert.equal(isNativePresetProvider(nativeProviderId), true);
  assert.equal(isNativePresetProvider('relay'), false);

  // Native preset with stale persisted providerLabel must still strip "原生（默认）"
  const nativeZh = formatExecutionPresetDisplay(
    {
      providerId: nativeProviderId,
      providerLabel: '原生（默认）',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    },
    { runtime: 'Codex', permission: '完全访问', isEn: false },
  );
  assert.equal(nativeZh.provider, undefined);
  assert.equal(nativeZh.summary, 'gemini-4-neon · 很高 · 完全访问');
  assert.doesNotMatch(nativeZh.summary, /原生/);
  assert.equal(nativeZh.title, 'Codex · gemini-4-neon · 很高 · 完全访问');

  // Native preset with omitted providerId and English persisted label
  const nativeEn = formatExecutionPresetDisplay(
    {
      providerLabel: 'Native (default)',
      modelLabel: 'Claude Sonnet',
      effort: 'high',
    },
    { runtime: 'Claude Code', permission: 'Full access', isEn: true },
  );
  assert.equal(nativeEn.provider, undefined);
  assert.equal(nativeEn.summary, 'Claude Sonnet · High · Full access');
  assert.doesNotMatch(nativeEn.summary, /Native/);

  // Native preset without model falls back to runtime name
  const nativeNoModel = formatExecutionPresetDisplay(
    { providerId: nativeProviderId },
    { runtime: 'Codex', permission: '完全访问', isEn: false },
  );
  assert.equal(nativeNoModel.summary, 'Codex · 完全访问');

  // Proxy preset preserves provider channel name upfront
  const proxyZh = formatExecutionPresetDisplay(
    {
      providerId: 'relay-gateway',
      providerLabel: 'Relay Gateway',
      model: 'gpt-6.2',
      effort: 'high',
    },
    { runtime: 'Codex', isEn: false },
  );
  assert.equal(proxyZh.provider, 'Relay Gateway');
  assert.equal(proxyZh.summary, 'Relay Gateway · gpt-6.2 · 高');
  assert.equal(proxyZh.title, 'Codex · Relay Gateway · gpt-6.2 · 高');

  // Proxy preset without providerLabel falls back to providerId
  const proxyFallback = formatExecutionPresetDisplay(
    {
      providerId: 'relay',
      modelLabel: 'Atlas Relay',
    },
    { runtime: 'Sample', permission: '只读', isEn: false, unavailableReason: '不可用' },
  );
  assert.equal(proxyFallback.provider, 'relay');
  assert.equal(proxyFallback.summary, 'relay · Atlas Relay · 只读');
  assert.equal(proxyFallback.title, 'Sample · relay · Atlas Relay · 只读 · 不可用');
});
