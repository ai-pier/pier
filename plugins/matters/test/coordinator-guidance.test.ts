import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCoordinatorColdStartPrompt } from '../src/cold-start.ts';
import { formatMatterEnvelope } from '../src/model.ts';
import { matterTools } from '../src/tools.ts';

test('coordinator weighs preferences and existing work before opening a child', () => {
  for (const hasMcp of [true, false]) {
    const hint = formatMatterEnvelope('', {
      matterId: 'root',
      matterTitle: 'Test',
      role: 'coordinator',
      hasMcp,
    });
    assert.match(hint, /统筹推进与验收.*避免.*重活/);
    assert.match(hint, /preferences[\s\S]*用户提及.*优先接力/);
    assert.match(hint, /独立并行.*隔离目录.*可用/);
    assert.match(hint, /持续可见.*优先用事项会话.*subagent/);
    assert.doesNotMatch(hint, /必须用|严禁|仅允许|主控直办/);
    if (hasMcp) {
      assert.match(hint, /session_send.*matter_assign.*归入再续聊.*matter_dispatch/);
      assert.match(hint, /matter_session_note.*workState="done".*仅用于已完结的成员子会话/);
    } else {
      assert.match(hint, /pier send --as-agent.*pier matter assign.*pier matter dispatch/);
      assert.match(hint, /pier matter note.*--state done.*仅用于已完结的成员子会话/);
    }
  }
});

test('dispatch describes reuse through a registered write tool', async () => {
  const dispatch = matterTools.find((tool) => tool.name === 'matter_dispatch');
  assert.ok(dispatch);
  assert.match(dispatch.description, /用户偏好.*session_send.*matter_assign.*新开/);
  const assign = matterTools.find((tool) => tool.name === 'matter_assign');
  assert.ok(assign);
  assert.equal(assign.access, 'read-write');
  const requests: Array<{ method: string; url: string; payload?: unknown }> = [];
  const ctx = {
    access: 'read-write' as const,
    request: async (req: { method: string; url: string; payload?: unknown }) => {
      requests.push(req);
      return { ok: true };
    },
  };
  await assign.handler({ matterId: 'root', sessionId: 'codex.src.1' }, ctx);
  await assign.handler({ matterId: 'root', sessionId: 'codex.src.1', role: 'coordinator' }, ctx);
  await assign.handler(
    { matterId: 'root', sessionId: 'codex.src.1', role: 'member', contextMode: 'collaborate' },
    ctx,
  );
  assert.deepEqual(requests, [
    {
      method: 'POST',
      url: '/api/matters/root/sessions',
      payload: { sessionId: 'codex.src.1' },
    },
    {
      method: 'POST',
      url: '/api/matters/root/sessions',
      payload: { sessionId: 'codex.src.1', role: 'coordinator' },
    },
    {
      method: 'POST',
      url: '/api/matters/root/sessions',
      payload: { sessionId: 'codex.src.1', role: 'member', contextMode: 'collaborate' },
    },
  ]);
  for (const invalid of [
    { matterId: 'root', sessionId: '' },
    { matterId: 'root', sessionId: 'codex.src.1', role: 'admin' },
    { matterId: 'root', sessionId: 'codex.src.1', contextMode: 'verbose' },
  ]) {
    assert.throws(
      () =>
        assign.handler(invalid, {
          access: 'read-write',
          request: async () => assert.fail('invalid assign args reached HTTP'),
        }),
      { code: 'invalid_request' },
    );
  }
});

test('cold start asks about reuse, parallel execution and review in both languages', () => {
  const prompt = (locale: 'zh' | 'en') =>
    buildCoordinatorColdStartPrompt({ title: 'Test', locale });
  assert.match(prompt('zh'), /复用已有会话.*新开？.*并行？\n.*验收？/);
  assert.match(prompt('en'), /resume related sessions.*one per task\?.*worktrees\?\n.*review\?/);
});
