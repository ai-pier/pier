import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractSessionTitleFromPrompt,
  formatPeerMessageEnvelope,
  sanitizeDefaultSessionTitle,
  stripPierEnvelopes,
  type Adapter,
  type NativeSession,
} from '../src/index.ts';
import { PierService } from '../src/service.ts';

test('stripPierEnvelopes and sanitizeDefaultSessionTitle remove all Pier system envelopes and pick the real task line', () => {
  const cases: Array<{ name: string; raw: string; expected: string }> = [
    {
      name: 'leading <pier-matter-context> block before task prompt',
      raw: [
        '<pier-matter-context>',
        '[memory_refs]',
        '- current-wave-v01659 (v0.16.59): 交接现场',
        '</pier-matter-context>',
        '',
        '请修复登录态过期导致回调失败的问题',
        '补充说明：需要覆盖 SQLite 和 Postgres。',
      ].join('\n'),
      expected: '请修复登录态过期导致回调失败的问题',
    },
    {
      name: 'flattened single-line <pier-matter-context> from runtime title extraction',
      raw: '<pier-matter-context> [memory_refs] - arch (Arch): strict boundary </pier-matter-context> 实现零入侵回调瘦身',
      expected: '实现零入侵回调瘦身',
    },
    {
      name: 'trailing <pier-matter> envelope after task prompt',
      raw: '优化移动端输入框布局\n\n<pier-matter>\nmatter=AI Pier | id=m1 | role=member\n</pier-matter>',
      expected: '优化移动端输入框布局',
    },
    {
      name: 'leading <pier-route> envelope from captain routing',
      raw: '<pier-route from="captain" requestId="r1">\nroute=matter_lead\n</pier-route>\n\n汇总今日测试报告',
      expected: '汇总今日测试报告',
    },
    {
      name: 'leading <pier-peer-message> envelope',
      raw: formatPeerMessageEnvelope('帮我复核数据库迁移脚本', {
        fromSessionId: 'codex.0123456789abcdef01234567.lead1',
        fromTitle: '主控',
        replyMode: 'none',
      }),
      expected: '帮我复核数据库迁移脚本',
    },
    {
      name: 'stacked peer-message + matter-context + trailing matter pointer',
      raw: formatPeerMessageEnvelope(
        '<pier-matter-context>\n[memory_refs]\n- k1 (T1): body\n</pier-matter-context>\n\n排查慢查询根因\n\n<pier-matter>\nmatter=Core | id=m1 | role=member\n</pier-matter>',
        { fromSessionId: 'codex.0123456789abcdef01234567.lead1', replyMode: 'caller-waits' },
      ),
      expected: '排查慢查询根因',
    },
    {
      name: 'truncated unclosed <pier-matter-context> prefix never leaks XML tag',
      raw: '<pier-matter-context> [memory_refs] - current-wave-v01659 (v0.16.59 波次与交接现场)...',
      expected: '',
    },
    {
      name: 'standalone <pier-matter-events> falls back to structured title without leaking tag',
      raw: '<pier-matter-events requestId="req-1">\n- child=Worker A | sessionId=s1 | delegationId=d1 | status=reviewing\n</pier-matter-events>\n\n提示：详查用 session_read。',
      expected: '提示：详查用 session_read。',
    },
    {
      name: 'plain title with normal angle brackets stays untouched',
      raw: 'Fix <Button variant="primary"> focus ring',
      expected: 'Fix <Button variant="primary"> focus ring',
    },
  ];

  for (const tc of cases) {
    assert.equal(sanitizeDefaultSessionTitle(tc.raw), tc.expected, tc.name);
  }

  assert.equal(
    extractSessionTitleFromPrompt(
      '<pier-matter-context>\n[pack]\nfoo\n</pier-matter-context>\n\n真实任务第一行',
      5,
    ),
    '真实任务…',
  );
  assert.equal(
    stripPierEnvelopes(
      '[自动转投：旧主控]\n<pier-matter-events>\n- child=A\n</pier-matter-events>',
    ),
    '',
  );
});

test('PierService.list and PierService.read sanitize envelope-polluted native session titles', async () => {
  const polluted: NativeSession = {
    nativeId: 'sess-1',
    cwd: '/tmp',
    updatedAt: '2027-01-01T10:00:00.000Z',
    title:
      '<pier-matter-context>\n[memory_refs]\n- wave (Wave): long context\n</pier-matter-context>\n\n修复回调上下文污染',
    activity: { state: 'idle' },
  };
  const clean: NativeSession = {
    nativeId: 'sess-2',
    cwd: '/tmp',
    updatedAt: '2027-01-01T09:00:00.000Z',
    title: '普通独立会话标题',
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [polluted, clean];
    },
    async lookup(nativeId) {
      return nativeId === 'sess-1' ? polluted : clean;
    },
    async read(nativeId) {
      return {
        session: nativeId === 'sess-1' ? polluted : clean,
        access: { mode: 'reply' },
        messages: [],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const service = new PierService([{ adapter, source: 'test-src' }], () => true);
  try {
    const listed = await service.list();
    const s1 = listed.sessions.find((s) => s.nativeId === 'sess-1');
    const s2 = listed.sessions.find((s) => s.nativeId === 'sess-2');
    assert.equal(s1?.title, '修复回调上下文污染');
    assert.equal(s2?.title, '普通独立会话标题');

    const detail = await service.read(s1!.id);
    assert.equal(detail.session.title, '修复回调上下文污染');
  } finally {
    await service.close();
  }
});
