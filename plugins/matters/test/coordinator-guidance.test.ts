import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCoordinatorColdStartPrompt } from '../src/cold-start.ts';
import { formatMatterEnvelope } from '../src/model.ts';
import { DEFAULT_PILOT_BEHAVIOR } from '../src/intake.ts';
import { DEFAULT_ROLE_PROMPTS } from '../src/prompts.ts';
import { matterTools } from '../src/tools.ts';

test('coordinator weighs preferences and existing work before opening a child', () => {
  for (const hasMcp of [true, false]) {
    const hint = formatMatterEnvelope('', {
      matterId: 'root',
      matterTitle: 'Test',
      role: 'coordinator',
      hasMcp,
    });
    assert.match(hint, /保持轻量可响应[\s\S]*默认委派子会话异步执行[\s\S]*并行派发/);
    assert.match(hint, /matter_context[\s\S]*preferences|pier matter show/);
    assert.match(hint, /重调研\/写码、隔离目录或切设备模型时/);
    assert.match(hint, /持续可见或协作接管的交付用事项会话[\s\S]*subagent/);
    assert.doesNotMatch(hint, /必须用|严禁|仅允许|主控直办/);
    if (hasMcp) {
      assert.match(hint, /matter_dispatch[\s\S]*session_send[\s\S]*matter_assign/);
      assert.match(
        hint,
        /matter_session_note[\s\S]*workState="done" 仅用于已完结成员，勿用于主控会话/,
      );
    } else {
      assert.match(
        hint,
        /pier matter dispatch[\s\S]*pier send --as-agent[\s\S]*pier matter assign/,
      );
      assert.match(hint, /pier matter note[\s\S]*--state done 仅用于已完结成员，勿用于主控会话/);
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

test('default coordinators separate in-context replies from new external actions', () => {
  for (const prompt of [DEFAULT_ROLE_PROMPTS.coordinator, DEFAULT_PILOT_BEHAVIOR]) {
    assert.match(prompt, /原对话或原话题.*脱敏.*无需.*请示/);
    assert.match(prompt, /主动外发.*另行核对授权/);
    assert.doesNotMatch(prompt, /花钱、对外发消息|付费、对外发送/);
  }
});
