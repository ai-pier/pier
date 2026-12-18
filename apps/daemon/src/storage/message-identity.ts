import { parsePeerMessageEnvelope } from '@ai-pier/core';

/** A rename or an unavailable directory must not change the identity of a submitted send. */
export function messageIdentity(raw: string) {
  const { text, meta } = parsePeerMessageEnvelope(raw);
  return meta ? [meta.fromSessionId, meta.replyMode, text] : raw;
}
