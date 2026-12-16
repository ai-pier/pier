import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateQuestionResponse, type PendingQuestion } from '../src/index.ts';

const pending: PendingQuestion = {
  key: 'request',
  turnId: 'turn',
  blocking: true,
  skip: 'decline',
  questions: [
    {
      id: 'choice',
      title: 'Pick one',
      options: [
        { label: 'First', value: '1' },
        { label: 'Second', value: '2' },
      ],
      allowCustom: false,
    },
    { id: 'notes', title: 'Notes', allowCustom: true, required: false },
  ],
};

test('only current, complete answers using native option values are accepted', () => {
  const submit = (answers: Record<string, string[]>) =>
    validateQuestionResponse(pending, { key: pending.key, action: 'submit', answers });
  assert.equal(submit({ choice: ['1'] }), pending);
  assert.equal(submit({ choice: ['2'], notes: ['Hello'] }), pending);
  assert.throws(
    () =>
      validateQuestionResponse(
        { ...pending, questions: [pending.questions[1]] },
        { key: pending.key, action: 'submit', answers: {} },
      ),
    { code: 'invalid_request' },
  );
  for (const answers of [
    {},
    { choice: [] },
    { choice: ['First'] },
    { choice: ['1', '2'] },
    { choice: ['1'], notes: ['  '] },
    { choice: ['1'], unknown: ['hello'] },
  ] as Record<string, string[]>[]) {
    assert.throws(() => submit(answers), { code: 'invalid_request' });
  }
  const skip = { key: pending.key, action: 'skip' } as const;
  assert.equal(validateQuestionResponse(pending, skip), pending);
  assert.throws(() => validateQuestionResponse(undefined, skip), { code: 'question_stale' });
  assert.throws(() => validateQuestionResponse(pending, { ...skip, key: 'old' }), {
    code: 'question_stale',
  });
  for (const mode of ['local', 'none'] as const)
    assert.throws(() => validateQuestionResponse({ ...pending, skip: mode }, skip), {
      code: 'invalid_request',
    });
});
