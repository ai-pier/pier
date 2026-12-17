import { decodeXML, escapeUTF8 } from 'entities';

export const peerMessageReplyModes = ['send-back', 'caller-waits', 'none'] as const;
export type PeerMessageReplyMode = (typeof peerMessageReplyModes)[number];
export interface PeerMessageMeta {
  fromSessionId?: string;
  fromTitle?: string;
  fromAgent?: string;
  fromDevice?: string;
  replyMode?: PeerMessageReplyMode;
}

export const peerSessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const limits = { fromSessionId: 200, fromTitle: 160, fromAgent: 24, fromDevice: 128 };
const fields = Object.keys(limits) as (keyof typeof limits)[];
const reserved = /<pier-(?:peer-message|[a-z0-9-]+-events)(?=[\s/>])/;
const close = '</pier-peer-message>';

function inline(value: string, max: number) {
  const clean = value.replace(/[\s\p{Cc}\p{Cs}\p{Bidi_Control}\uFFFE\uFFFF]+/gu, ' ').trim();
  return Array.from(clean).slice(0, max).join('').trimEnd();
}

function header(meta: PeerMessageMeta): string {
  const mode = meta.replyMode ?? 'caller-waits';
  const attrs: string[] = [];
  for (const key of fields) {
    const value = inline(meta[key] ?? '', limits[key]);
    if (value) attrs.push(`${key}="${escapeUTF8(value)}"`);
  }
  attrs.push(`replyMode="${mode}"`);
  let hint: string;
  switch (mode) {
    case 'send-back':
      if (!meta.fromSessionId || !peerSessionIdPattern.test(meta.fromSessionId))
        throw new TypeError('send-back requires a valid fromSessionId');
      hint = `请将结果回传给来源会话一次。调用 session_send（sessionId=fromSessionId，replyMode=none）或 pier send ${meta.fromSessionId} --as-agent --reply-mode none --text "结果"。`;
      break;
    case 'caller-waits':
      hint = '发送方正在等待本轮结束后用 session_read 读取结果。直接在本会话作答，无需回传。';
      break;
    case 'none':
      hint = '这是单向通知或回执，正常处理即可。切勿自动回传，以免循环。';
      break;
    default:
      throw new TypeError('Invalid replyMode');
  }
  return `<pier-peer-message ${attrs.join(' ')}>\n跨会话消息。${hint}\n${close}`;
}

/** A self-contained prefix. The following prompt, including any trailing references, stays verbatim. */
export function formatPeerMessageEnvelope(text: string, meta: PeerMessageMeta): string {
  if (reserved.test(text)) return text;
  return header(meta) + (text ? '\n\n' + text : '');
}

/** Only consume the bounded, canonical header at offset zero. Never search the body for metadata. */
export function parsePeerMessageEnvelope(raw: string): { text: string; meta?: PeerMessageMeta } {
  if (!raw.startsWith('<pier-peer-message ')) return { text: raw };
  const firstLine = raw.slice(0, 4096).split('\n', 1)[0];
  const meta: PeerMessageMeta = {};
  for (const [, key, value] of firstLine.matchAll(/ (\w+)="([^"]*)"/g)) {
    if (key === 'replyMode') {
      meta.replyMode = peerMessageReplyModes.find((mode) => mode === value);
    } else if (Object.hasOwn(limits, key)) {
      meta[key as keyof typeof limits] = decodeXML(value);
    }
  }
  if (
    !meta.replyMode ||
    (meta.replyMode === 'send-back' && !peerSessionIdPattern.test(meta.fromSessionId ?? ''))
  )
    return { text: raw };
  const prefix = header(meta);
  if (raw === prefix) return { text: '', meta };
  if (!raw.startsWith(prefix + '\n\n')) return { text: raw };
  return { text: raw.slice(prefix.length + 2), meta };
}
