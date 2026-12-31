import type { Agent } from './index.ts';
import type { Receipt } from './adapter.ts';
import type { PeerMessageReplyMode } from './peer-message.ts';
import { parsePeerMessageEnvelope } from './peer-message.ts';
import { parseMentionEnvelope, stripCaptainEnvelope } from './mentions.ts';
import { replyImageLimits } from './replies.ts';

export const queuedMessageSenderKinds = ['user', 'agent', 'cron', 'plugin', 'system'] as const;
export type QueuedMessageSenderKind = (typeof queuedMessageSenderKinds)[number];

export interface QueuedMessageSender {
  kind: QueuedMessageSenderKind;
  label?: string;
  sessionId?: string;
  agent?: Agent;
  deviceName?: string;
  replyMode?: PeerMessageReplyMode;
}

export interface QueuedMessage {
  id: string;
  text: string;
  clientMessageId: string;
  enqueuedAt?: string;
  sender?: QueuedMessageSender;
  source?: 'daemon' | 'native';
  cancellable?: boolean;
  hasImages?: boolean;
  hasSettings?: boolean;
  mentionCount?: number;
}

export interface SessionQueueListResult {
  sessionId: string;
  queueable: boolean;
  items: QueuedMessage[];
}

export interface SessionQueueCancelResult {
  sessionId: string;
  queuedId: string;
  cancelled: boolean;
}

export type SendQueuedMessageNowMode = 'dispatched' | 'steered' | 'interrupt_and_dispatch';

export type SendQueuedMessageNowIntent =
  | { mode: 'direct' }
  | { mode: 'steer'; turnId: string }
  | { mode: 'interrupt'; turnId: string };

export interface SendQueuedMessageNowResult {
  sessionId: string;
  queuedId: string;
  mode: SendQueuedMessageNowMode;
  interruptedTurnId?: string;
  receipt?: Receipt;
}

export const sessionQueueLimits = {
  maxPerSession: 20,
  maxTextPayloadBytes: 256 * 1024,
  maxPayloadBytesWithImages: Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 512 * 1024,
  maxSessionBytes: 32 * 1024 * 1024,
  maxSenderLabelChars: 80,
} as const;

const LEADING_EVENTS_ENVELOPE =
  /^<pier-([a-z0-9-]+)-events(?:\s[^>]*)?>\n([\s\S]*?)\n<\/pier-\1-events>\s*/;
const TRAILING_POINTER_ENVELOPE = /\n*<pier-([a-z0-9-]+)>\n([\s\S]*?)\n<\/pier-\1>\s*$/;

function sanitizeInlineLabel(raw: string, maxChars: number): string {
  const clean = raw.replace(/[\s\p{Cc}\p{Cs}\p{Bidi_Control}\uFFFE\uFFFF]+/gu, ' ').trim();
  return Array.from(clean).slice(0, maxChars).join('').trimEnd();
}

export function normalizeQueuedSenderLabel(label?: string): string | undefined {
  if (typeof label !== 'string') return undefined;
  const clean = sanitizeInlineLabel(label, sessionQueueLimits.maxSenderLabelChars);
  return clean || undefined;
}

function summarizeEventEnvelopeBody(body: string): string {
  const lines = body
    .split('\n')
    .map((line) => line.replace(/<\/?[a-zA-Z][^>]*>/g, '').trim())
    .filter((line) => line.length > 0 && !/^(?:\[hint\]|id=|role=|scope=)/i.test(line));
  return lines[0] ?? '';
}

/**
 * Strip structured Pier prompt envelopes (peer message headers, trailing mentions,
 * leading `<pier-*-events>` blocks, and trailing `<pier-*>` pointer blocks)
 * to produce a clean human-readable preview for queue UI and CLI output.
 */
export function stripQueuedMessagePreview(raw: string): {
  text: string;
  mentionCount: number;
} {
  let body = raw.replace(/\r\n/g, '\n');
  let mentionCount = 0;
  let fallbackEventSummary = '';

  // Converge across arbitrary combinations of leading peer/events headers and
  // trailing mention / generic `<pier-*>` pointer blocks.
  for (let i = 0; i < 6; i++) {
    const before = body;

    const peer = parsePeerMessageEnvelope(body);
    if (peer.meta) body = peer.text;

    const eventsMatch = LEADING_EVENTS_ENVELOPE.exec(body);
    if (eventsMatch) {
      if (!fallbackEventSummary) {
        fallbackEventSummary = summarizeEventEnvelopeBody(eventsMatch[2] ?? '');
      }
      body = body.slice(eventsMatch[0].length).trimStart();
    }

    const mentions = parseMentionEnvelope(body);
    if (mentions.mentions.length > 0) {
      mentionCount += mentions.mentions.length;
      body = mentions.text;
    }

    const captain = stripCaptainEnvelope(body);
    if (captain.stripped) {
      body = captain.text;
    }

    const trailingPointer = TRAILING_POINTER_ENVELOPE.exec(body);
    if (trailingPointer && trailingPointer[1] !== 'mentions') {
      body = body.slice(0, trailingPointer.index).trimEnd();
    }

    if (body === before) break;
  }

  const cleaned = (body.trim() || fallbackEventSummary).replace(/\n{3,}/g, '\n\n').trim();

  return {
    text: cleaned,
    mentionCount,
  };
}
