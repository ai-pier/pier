import type { NativeStreamUpdate } from '@ai-pier/core';
import { MAX_LIVE_MESSAGE_BYTES, type EventEmission } from './event-logic.ts';

type Frame = Extract<NativeStreamUpdate, { messageId: string }>;
type StreamState = 'missing' | 'open' | 'completed' | 'interrupted' | 'failed';

// A request stop and a message end must never collide, even for an empty message ID.
export const messageSlot = (messageId: string) => 'message:' + messageId;

export class StreamOrderError extends Error {
  readonly state: StreamState;
  readonly reason: string;

  constructor(frame: Frame, state: StreamState) {
    super(
      frame.type === 'start'
        ? 'Stream message already exists'
        : frame.type === 'delta'
          ? 'Stream delta has no open message'
          : 'Stream completion has no open message',
    );
    this.state = state;
    this.reason =
      frame.type === 'start' && state === 'open' ? 'duplicate_start' : frame.type + '_' + state;
  }
}

export interface StreamProjection {
  changed?: boolean;
  event?: EventEmission;
  error?: StreamOrderError;
}

export function stopProjection(
  requestId: string,
  frame: Exclude<NativeStreamUpdate, Frame>,
  changed: boolean,
): StreamProjection {
  return {
    changed,
    event:
      frame.type === 'turnFailed'
        ? { type: 'turn.failed', turnId: frame.turnId, requestId }
        : { type: 'message.failed', requestId },
  };
}

export function publishedFrame(requestId: string, frame: Frame): StreamProjection {
  return {
    changed: true,
    event: {
      type:
        frame.type === 'start'
          ? 'message.started'
          : frame.type === 'delta'
            ? 'message.delta'
            : 'message.completed',
      requestId,
      messageId: frame.messageId,
    },
  };
}

interface Preview {
  source: unknown;
  interrupted: unknown;
  over_cap: unknown;
}

// A preview owns its state until handoff. Only a request stop, failure before
// start, or handoff needs an end marker independent of the rolling event log.
function storedState(row: Preview | undefined, end: unknown): StreamState {
  if (row) return row.source !== null ? 'completed' : row.interrupted ? 'interrupted' : 'open';
  if (end === undefined) return 'missing';
  if (end === 'completed' || end === 'interrupted' || end === 'failed') return end;
  throw new Error('Invalid persisted stream outcome');
}

type Plan = {
  mutation: { type: 'start'; text: string } | { type: 'interrupt' | 'fail' | 'none' };
  projection: StreamProjection;
};

/** Resolve a start or a conditional write that did not find an eligible row. */
export function planFrame(
  requestId: string,
  frame: Frame,
  broker: boolean,
  row: Preview | undefined,
  end: unknown,
): Plan {
  const state = storedState(row, end);
  if (frame.type === 'start' && state === 'missing')
    return {
      mutation: { type: 'start', text: (frame.text ?? '').slice(0, MAX_LIVE_MESSAGE_BYTES) },
      projection: publishedFrame(requestId, frame),
    };
  if (frame.type !== 'start' && state === 'open') {
    if (frame.type === 'delta' && row?.over_cap)
      return { mutation: { type: 'none' }, projection: {} };
    throw new Error('Open stream update was not persisted');
  }

  // Broker rejection rolls back the cursor. Direct callbacks have no replay:
  // publish the first violation for this message, then report it after commit.
  const error = new StreamOrderError(frame, state);
  if (broker) throw error;
  if (state !== 'missing' && state !== 'open')
    return { mutation: { type: 'none' }, projection: { error } };
  return {
    mutation: { type: state === 'open' ? 'interrupt' : 'fail' },
    projection: {
      error,
      changed: state === 'open',
      event: {
        type: 'message.failed',
        requestId,
        messageId: frame.messageId,
        nativeType: error.reason,
      },
    },
  };
}
