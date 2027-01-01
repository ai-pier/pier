import { PierError } from '@ai-pier/core';
import type { MattersStoreLike } from './store-types.ts';

// Only coordinates overlap with a live native call. On restart, handover checks the
// persisted claim and native history and never assumes a missing promise means success.
const inFlight = new WeakMap<MattersStoreLike, Map<string, Promise<boolean>>>();

export function callbackAttempt(store: MattersStoreLike, requestId: string) {
  return inFlight.get(store)?.get(requestId);
}

export async function runCallbackAttempt(
  store: MattersStoreLike,
  requestId: string,
  send: () => Promise<boolean>,
) {
  const attempts = inFlight.get(store) ?? new Map<string, Promise<boolean>>();
  if (attempts.has(requestId)) throw new PierError('callback_in_flight', '回调正在投递。', 409);
  const pending = Promise.resolve().then(send);
  attempts.set(requestId, pending);
  inFlight.set(store, attempts);
  try {
    return await pending;
  } finally {
    attempts.delete(requestId);
    if (!attempts.size) inFlight.delete(store);
  }
}
