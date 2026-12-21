import assert from 'node:assert/strict';
import test from 'node:test';
import { CLI_NOT_INSTALLED_CODE, type SourceIssue } from '../../core/src/index.ts';
import { resolveSidebarSourceGuidance } from '../src/sidebar/source-notice-guidance.ts';

test('delivery_unknown and broker disconnect issues use accurate unavailable guidance in zh and en', () => {
  for (const code of [
    'delivery_unknown',
    'broker_detached',
    'runtime_unavailable',
    'source_unavailable',
  ]) {
    const issues: SourceIssue[] = [
      {
        agent: 'codex',
        code,
        message: '运行时托管连接已中断，请核对原会话。',
        severity: 'error',
      },
    ];
    const zh = resolveSidebarSourceGuidance(issues, 'zh');
    const en = resolveSidebarSourceGuidance(issues, 'en');

    assert.doesNotMatch(zh, /已有会话仍可正常使用/);
    assert.match(zh, /受影响来源的会话在连接恢复前暂时无法打开/);
    assert.match(zh, /刷新|运行时/);

    assert.doesNotMatch(en, /Existing sessions remain available/);
    assert.match(
      en,
      /Sessions from affected sources cannot be opened until the connection recovers/,
    );
    assert.match(en, /Refresh|Runtimes/);
  }
});

test('non-disconnect partial degradation distinguishes healthy sources from affected sources', () => {
  const issues: SourceIssue[] = [
    {
      agent: 'acp-opencode',
      code: 'source_timeout',
      message: 'OpenCode 目录扫描超时。',
      severity: 'error',
    },
  ];
  const zh = resolveSidebarSourceGuidance(issues, 'zh');
  const en = resolveSidebarSourceGuidance(issues, 'en');

  assert.doesNotMatch(zh, /已有会话仍可正常使用/);
  assert.match(zh, /其他正常来源的会话仍可正常使用/);
  assert.match(zh, /受影响来源/);

  assert.doesNotMatch(en, /Existing sessions remain available/);
  assert.match(en, /Sessions from other healthy sources remain available/);
  assert.match(en, /affected sources/);
});

test('warning-only issues never trigger disconnect unavailable guidance', () => {
  const issues: SourceIssue[] = [
    {
      agent: 'claude',
      code: CLI_NOT_INSTALLED_CODE,
      message: '未检测到本机 Claude Code CLI，安装后即可使用。',
      severity: 'warning',
    },
    {
      agent: 'codex',
      code: 'delivery_unknown',
      message: 'warning override',
      severity: 'warning',
    },
  ];
  const zh = resolveSidebarSourceGuidance(issues, 'zh');
  assert.doesNotMatch(zh, /连接恢复前暂时无法打开/);
});
