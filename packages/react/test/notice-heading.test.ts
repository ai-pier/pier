import assert from 'node:assert/strict';
import test from 'node:test';
import {
  noticeStatusLabel,
  noticeStatusLabels,
  resolveNoticeHeading,
} from '../src/flow/notice-heading.ts';

// Synthetic fixtures only. The Codex outcome contract keeps the complete
// state phrase in title/text (also the standalone plain-text summary) while
// `status` owns the chip; the shared heading decomposes the exact phrases.
// The same strings are the frozen Pier <= 0.15.8 payload shape. No real data.
const failedOutcome = { title: '本轮执行失败', status: 'failed' as const };
const interruptedOutcome = { title: '本轮已中断', status: 'interrupted' as const };

test('status labels are the single canonical state wording', () => {
  assert.equal(noticeStatusLabel('failed'), '失败');
  assert.equal(noticeStatusLabel('interrupted'), '已中断');
  assert.equal(noticeStatusLabels.completed, '已完成');
  assert.equal(noticeStatusLabels.running, '执行中');
  assert.equal(noticeStatusLabels.unknown, '状态未知');
});

test('full failed outcome phrase is decomposed into subject plus status chip', () => {
  assert.deepEqual(resolveNoticeHeading(failedOutcome), {
    label: '本轮执行',
    status: 'failed',
    decomposed: true,
  });
});

test('full interrupted outcome phrase is decomposed into subject plus status chip', () => {
  assert.deepEqual(resolveNoticeHeading(interruptedOutcome), {
    label: '本轮执行',
    status: 'interrupted',
    decomposed: true,
  });
});

test('quota exhaustion is a failed outcome with quota detail and needs no text guessing', () => {
  // Quota is carried by status=failed plus the structured error detail; the
  // heading factorization is identical to a generic failure.
  const heading = resolveNoticeHeading({ title: '本轮执行失败', status: 'failed' });
  assert.equal(heading.label, '本轮执行');
  assert.equal(heading.status, 'failed');
  assert.equal(heading.decomposed, true);
});

test('neutral subject title from any producer stays verbatim and is not marked decomposed', () => {
  assert.deepEqual(resolveNoticeHeading({ title: '本轮执行', status: 'failed' }), {
    label: '本轮执行',
    status: 'failed',
    decomposed: false,
  });
});

test('composed title with a mismatched explicit status is preserved verbatim', () => {
  const mismatch = resolveNoticeHeading({ title: '本轮执行失败', status: 'interrupted' });
  assert.equal(mismatch.label, '本轮执行失败');
  assert.equal(mismatch.decomposed, false);
  assert.equal(mismatch.status, 'interrupted');
});

test('non-exact titles containing state words are never suffix-trimmed or inferred', () => {
  for (const title of ['执行失败原因分析', '本轮执行失败详情', '失败复盘', '已中断的任务']) {
    const heading = resolveNoticeHeading({ title, status: 'failed' });
    assert.equal(heading.label, title, `title must stay verbatim: ${title}`);
    assert.equal(heading.decomposed, false);
  }
});

test('unambiguous custom notices without status keep their label', () => {
  const compacted = resolveNoticeHeading({ title: 'Codex 已压缩上下文' });
  assert.deepEqual(compacted, {
    label: 'Codex 已压缩上下文',
    status: undefined,
    decomposed: false,
  });

  const hook = resolveNoticeHeading({ title: 'Hook 提示' });
  assert.equal(hook.label, 'Hook 提示');
  assert.equal(hook.status, undefined);
});

test('custom notice with an independent label and status keeps both semantics', () => {
  const custom = resolveNoticeHeading({ title: 'API 请求被限流', status: 'failed' });
  assert.deepEqual(custom, {
    label: 'API 请求被限流',
    status: 'failed',
    decomposed: false,
  });
});

test('notice without any status is unchanged', () => {
  const plain = resolveNoticeHeading({ title: '子 Agent 活动' });
  assert.equal(plain.label, '子 Agent 活动');
  assert.equal(plain.status, undefined);
  assert.equal(plain.decomposed, false);
});
