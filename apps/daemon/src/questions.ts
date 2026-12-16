import { PierError, type QuestionResponse } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { z } from 'zod';
import type { JournalStoreInput } from './storage/types.ts';

const id = z.string().min(1).max(4096);
const fields = { key: id, requestId: z.uuid() };
const questionSubmission = z.discriminatedUnion('action', [
  z.strictObject({
    ...fields,
    action: z.literal('submit'),
    answers: z.record(id, z.array(z.string().min(1).max(64_000)).min(1)),
  }),
  z.strictObject({ ...fields, action: z.literal('skip') }),
]);

export function parseQuestionSubmission(body: unknown) {
  const parsed = questionSubmission.safeParse(body);
  if (!parsed.success) throw new PierError('invalid_request', '问题回答格式无效。', 400);
  return parsed.data;
}

export async function answerNativeQuestion(
  service: PierService,
  journal: JournalStoreInput,
  session: string,
  requestId: string,
  response: QuestionResponse,
) {
  const { cwd, deliver } = await service.prepareAnswer(session, response, requestId);
  return journal.dispatch(session, JSON.stringify(response), requestId, deliver, {
    cwd,
    kind: 'question',
  });
}
