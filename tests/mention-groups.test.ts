import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../packages/core/src/index.ts';
import {
  findActiveMentionQuery,
  mentionSections,
  visibleMentions,
} from '../apps/web/src/mention-candidates.ts';
import { matterMentionRanks } from '../plugins/matter-mentions.ts';
import {
  groupMentionCandidates,
  visibleMentionGroups,
} from '../packages/react/src/composer/mention-groups.ts';

const sessions = Array.from(
  { length: 20 },
  (_, index): Session => ({
    id: String(index),
    nativeId: String(index),
    agent: 'codex',
    activity: { state: 'idle' },
    title: 'Record ' + index,
    cwd: '/work',
    updatedAt: new Date(1000 * index).toISOString(),
  }),
);
const base = {
  query: '',
  centerDeviceName: 'Local',
  selectedIds: new Set<string>(),
  standaloneLabel: 'Standalone',
};
test('ordinary and score-only lists retain the 12-result limit, filtering and ranking', () => {
  const flat = mentionSections(sessions, { ...base, excludeSessionId: '19' });
  assert.equal(flat.length, 1);
  assert.equal(flat[0].group, undefined);
  assert.deepEqual(flat[0].sessions, sessions.slice(7, 19).reverse());
  const ranks = new Map([['0', { score: 120, label: 'Pinned', search: 'Priority' }]]);
  assert.equal(mentionSections(sessions, { ...base, ranks })[0].sessions[0].id, '0');
  assert.deepEqual(mentionSections(sessions, { ...base, query: 'priority', ranks })[0].sessions, [
    sessions[0],
  ]);
  assert.deepEqual(mentionSections(sessions, { ...base, query: 'unmatched', ranks }), []);
});

test('matching is done before grouping, with independent IDs for identical names and no global truncation', () => {
  const ranks = matterMentionRanks({
    matters: new Map([
      ['a', { title: 'AI Pier' }],
      ['b', { title: 'AI Pier' }],
    ]),
    bindings: sessions.map(({ id }, i) => ({
      sessionId: id,
      matterId: i < 14 ? 'a' : i < 18 ? 'b' : 'archived',
      role: i === 0 ? 'coordinator' : 'member',
      contextMode: 'organize',
    })),
    currentId: 'a',
    delegated: new Map([
      ['1', 'b'],
      ['2', 'a'],
    ]),
    excludeSessionId: '1',
    isEn: true,
  });
  assert.equal(ranks.get('2')?.label, 'Delegated');
  assert.equal(ranks.get('3')?.label, 'Filed');
  assert.ok(!ranks.has('1') && !ranks.has('18'));
  const context = { ...base, ranks, excludeSessionId: '1', selectedIds: new Set(['0', '13']) };
  const sections = mentionSections(sessions, context);
  assert.deepEqual(
    sections.map((s) => s.group?.id),
    ['a', 'b', ''],
  );
  const collapsed = new Set(['a', '']);
  const { groups, candidates } = visibleMentions(sections, collapsed, false);
  assert.deepEqual(
    groups.map((g) => [g.count, g.expanded]),
    [
      [13, false],
      [4, true],
      [2, false],
    ],
  );
  assert.deepEqual(candidates, sessions.slice(14, 18).reverse());
  const matched = mentionSections(sessions, { ...context, query: 'ai pier' });
  const visible = visibleMentions(matched, collapsed, true);
  assert.deepEqual(visible.candidates, [
    sessions[0],
    ...sessions.slice(2, 14).reverse(),
    ...sessions.slice(14, 18).reverse(),
  ]);
  assert.equal(mentionSections(sessions, { ...context, query: 'Record 19' })[0].group, undefined);
  assert.equal(visibleMentions(sections, new Set(['a', 'b', '']), false).candidates.length, 0);
});

test('inline phrases require a real match and keep the original token boundaries', () => {
  const phrase = (s: string) => 'AI Pier'.includes(s);
  assert.deepEqual(findActiveMentionQuery('see @AI Pier', 12, phrase), {
    start: 4,
    end: 12,
    query: 'AI Pier',
  });
  for (const text of ['@AI Pier ', '@done ', 'x@AI Pier', '@ AI', '@AI\nPier', '@AI\tPier']) {
    assert.equal(findActiveMentionQuery(text, text.length, phrase), null);
  }
  assert.equal(findActiveMentionQuery('@AI ', 4), null);
});

test('embed groupMentionCandidates consumes MentionRank.group, badges, search, and standalone fallback', () => {
  const ranks = matterMentionRanks({
    matters: new Map([
      ['m1', { title: 'Core Release' }],
      ['m2', { title: 'Ops Audit' }],
    ]),
    bindings: [
      { sessionId: '0', matterId: 'm1', role: 'coordinator', contextMode: 'organize' },
      { sessionId: '1', matterId: 'm1', role: 'member', contextMode: 'organize' },
      { sessionId: '2', matterId: 'm2', role: 'member', contextMode: 'organize' },
    ],
    currentId: 'm1',
    delegated: new Map([['1', 'm1']]),
    excludeSessionId: '19',
    isEn: false,
  });
  const sections = groupMentionCandidates(sessions.slice(0, 5), {
    query: '',
    excludeSessionId: '19',
    ranks,
    standaloneLabel: '独立会话',
  });
  assert.deepEqual(
    sections.map((s) => [s.group?.id, s.group?.label, s.sessions.map((item) => item.id)]),
    [
      ['m1', 'Core Release', ['0', '1']],
      ['m2', 'Ops Audit', ['2']],
      ['', '独立会话', ['4', '3']],
    ],
  );
  const { groups, candidates } = visibleMentionGroups(sections, new Set(['m1']), false);
  assert.deepEqual(
    groups.map((g) => [g.group?.id, g.expanded, g.count]),
    [
      ['m1', false, 2],
      ['m2', true, 1],
      ['', true, 2],
    ],
  );
  assert.deepEqual(
    candidates.map((s) => s.id),
    ['2', '4', '3'],
  );
  const searched = groupMentionCandidates(sessions.slice(0, 5), {
    query: 'Ops Audit',
    excludeSessionId: '19',
    ranks,
  });
  assert.deepEqual(
    searched.map((s) => [s.group?.id, s.sessions.map((item) => item.id)]),
    [['m2', ['2']]],
  );
});
