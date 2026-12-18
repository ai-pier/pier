import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanSessionTitle,
  isLongEscalationReason,
  stripMarkdownInline,
} from '../src/web/escalation-format.ts';

test('stripMarkdownInline removes bold/italic/code/link markers while keeping text', () => {
  assert.equal(stripMarkdownInline('**Release Gate** Child Worker'), 'Release Gate Child Worker');
  assert.equal(stripMarkdownInline('Use `gateway` and `v1`'), 'Use gateway and v1');
  assert.equal(stripMarkdownInline('[docs](https://example.com/a)'), 'docs');
  assert.equal(stripMarkdownInline('![icon](https://example.com/i.png)'), 'icon');
  assert.equal(stripMarkdownInline('__bold__ and ~~gone~~'), 'bold and gone');
  assert.equal(stripMarkdownInline('*italic* and _under_'), 'italic and under');
});

test('stripMarkdownInline collapses whitespace and trims residual markers', () => {
  assert.equal(stripMarkdownInline('  **  title  **  '), 'title');
  assert.equal(stripMarkdownInline('a\n\t b'), 'a b');
  assert.equal(stripMarkdownInline('unclosed **bold'), 'unclosed bold');
});

test('cleanSessionTitle falls back when the title is empty or marker-only', () => {
  assert.equal(cleanSessionTitle('**Worker**', 'fallback-id'), 'Worker');
  assert.equal(cleanSessionTitle('   ', 'fallback-id'), 'fallback-id');
  assert.equal(cleanSessionTitle(null, 'fallback-id'), 'fallback-id');
  assert.equal(cleanSessionTitle(undefined, 'fallback-id'), 'fallback-id');
});

test('isLongEscalationReason flags long text or multi-line reasons', () => {
  assert.equal(isLongEscalationReason('short reason'), false);
  assert.equal(isLongEscalationReason('x'.repeat(140)), false);
  assert.equal(isLongEscalationReason('x'.repeat(141)), true);
  assert.equal(isLongEscalationReason('line1\nline2'), false);
  assert.equal(isLongEscalationReason('line1\nline2\nline3'), true);
  assert.equal(isLongEscalationReason('line1\r\nline2\r\nline3'), true);
});
