import type { NativeStreamUpdate } from '@ai-pier/core';
import { z } from 'zod';
import type { EventSessionScope, EventStoreInput } from './storage/event-types.ts';
import { StreamOrderError } from './storage/stream-order.ts';

type StreamWriter = Pick<EventStoreInput, 'stream'>;

// Extension callbacks are untyped at runtime. Snapshot each frame before
// queueing so the adapter cannot mutate a pending write.
const messageId = z.string();
const frameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), messageId, text: z.string().optional() }),
  z.object({ type: z.literal('delta'), messageId, text: z.string() }),
  z.object({ type: z.literal('complete'), messageId, sourceMessageId: z.string() }),
  z.object({ type: z.literal('turnFailed'), turnId: z.string() }),
  z.object({ type: z.literal('interrupted') }),
]);

function storageCode(error: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(code)
    ? code
    : 'stream_write_failed';
}

/**
 * One callback per delivery. The adapter may emit before or after its receipt
 * and cannot await writes. Keep its order across asynchronous transactions
 * without coupling the receipt (or another request) to preview persistence.
 */
export function newSessionStream(
  events: StreamWriter,
  { cwd, agent }: Omit<EventSessionScope, 'id'>,
  requestId: string,
) {
  let tail: Promise<void> | undefined;
  const unavailable = new Map<string, Set<string | undefined>>();
  async function write(id: string, update: NativeStreamUpdate) {
    const messageId = 'messageId' in update ? update.messageId : undefined;
    const stopped = unavailable.get(id);
    const fields = { agent, session: id, operationId: requestId, messageId, update: update.type };
    if (stopped?.has(messageId) || stopped?.has(undefined)) {
      console.error('pier.stream.persistence_stopped', JSON.stringify(fields));
      return;
    }
    try {
      await events.stream({ id, cwd, agent }, requestId, update);
    } catch (error) {
      if (error instanceof StreamOrderError) {
        console.warn(
          'pier.stream.order_rejected',
          JSON.stringify({ ...fields, code: error.reason, state: error.state }),
        );
        return;
      }
      // A failed transaction cannot certify a terminal or a contiguous preview.
      if (stopped) stopped.add(messageId);
      else unavailable.set(id, new Set([messageId]));
      console.error(
        'pier.stream.persistence_failed',
        JSON.stringify({ ...fields, code: storageCode(error) }),
      );
    }
  }
  return (id: string, update: NativeStreamUpdate): void => {
    const frame = frameSchema.safeParse(update);
    if (!frame.success) {
      console.error(
        'pier.stream.invalid_frame',
        JSON.stringify({ agent, session: id, operationId: requestId }),
      );
      return;
    }
    tail = tail ? tail.then(() => write(id, frame.data)) : write(id, frame.data);
  };
}

export function sessionStream(events: StreamWriter, session: EventSessionScope, requestId: string) {
  const stream = newSessionStream(events, session, requestId);
  return (update: NativeStreamUpdate) => stream(session.id, update);
}
