import assert from 'node:assert/strict';
import test from 'node:test';
import {
  noticeStatusLabel,
  noticeStatusLabels,
  resolveNoticeHeading,
} from '../src/flow/notice-heading.ts';

// Synthetic fixtures only. They reproduce the frozen 0.15.8 producer payload
// shape and the corrected future producer chain; no real session data.
const legacyFailed = { title: '本轮执行失败', status: 'failed' as const };
const legacyInterrupted = { title: '本轮已中断', status: 'interrupted' as const };
const nextFailed = { title: '本轮执行', status: 'failed' as const };
const nextInterrupted = { title: '本轮执行', status: 'interrupted' as const };

test('status labels are the single canonical state wording', () => {
  assert.equal(noticeStatusLabel('failed'), '失败');
  assert.equal(noticeStatusLabel('interrupted'), '已中断');
  assert.equal(noticeStatusLabels.completed, '已完成');
  assert.equal(noticeStatusLabels.running, '执行中');
  assert.equal(noticeStatusLabels.unknown, '状态未知');
});

test('future outcome chain keeps the orthogonal subject label and machine status', () => {
  assert.deepEqual(resolveNoticeHeading(nextFailed), {
    label: '本轮执行',
    status: 'failed',
    legacy: false,
  });
  assert.deepEqual(resolveNoticeHeading(nextInterrupted), {
    label: '本轮执行',
    status: 'interrupted',
    legacy: false,
  });
});

test('quota exhaustion is a failed outcome with quota detail and needs no text guessing', () => {
  // Quota is carried by status=failed plus the structured error detail; the
  // heading factorization is identical to a generic failure.
  const quota = { title: '本轮执行', status: 'failed' as const };
  const heading = resolveNoticeHeading(quota);
  assert.equal(heading.label, '本轮执行');
  assert.equal(heading.status, 'failed');
  assert.equal(heading.legacy, false);
});

test('frozen 0.15.8 failed payload is normalized at the single legacy boundary', () => {
  assert.deepEqual(resolveNoticeHeading(legacyFailed), {
    label: '本轮执行',
    status: 'failed',
    legacy: true,
  });
});

test('frozen 0.15.8 interrupted payload is normalized at the single legacy boundary', () => {
  assert.deepEqual(resolveNoticeHeading(legacyInterrupted), {
    label: '本轮执行',
    status: 'interrupted',
    legacy: true,
  });
});

test('legacy title with a mismatched explicit status is preserved verbatim', () => {
  const mismatch = resolveNoticeHeading({ title: '本轮执行失败', status: 'interrupted' });
  assert.equal(mismatch.label, '本轮执行失败');
  assert.equal(mismatch.legacy, false);
  assert.equal(mismatch.status, 'interrupted');
});

test('non-exact titles containing state words are never suffix-trimmed or inferred', () => {
  for (const title of ['执行失败原因分析', '本轮执行失败详情', '失败复盘', '已中断的任务']) {
    const heading = resolveNoticeHeading({ title, status: 'failed' });
    assert.equal(heading.label, title, `title must stay verbatim: ${title}`);
    assert.equal(heading.legacy, false);
  }
});

test('unambiguous custom notices without status keep their label', () => {
  const compacted = resolveNoticeHeading({ title: 'Codex 已压缩上下文' });
  assert.deepEqual(compacted, { label: 'Codex 已压缩上下文', status: undefined, legacy: false });

  const hook = resolveNoticeHeading({ title: 'Hook 提示' });
  assert.equal(hook.label, 'Hook 提示');
  assert.equal(hook.status, undefined);
});

test('custom notice with an independent label and status keeps both semantics', () => {
  const custom = resolveNoticeHeading({ title: 'API 请求被限流', status: 'failed' });
  assert.deepEqual(custom, { label: 'API 请求被限流', status: 'failed', legacy: false });
});

test('notice without any status is unchanged', () => {
  const plain = resolveNoticeHeading({ title: '子 Agent 活动' });
  assert.equal(plain.label, '子 Agent 活动');
  assert.equal(plain.status, undefined);
  assert.equal(plain.legacy, false);
});
