import {
  sessionMentionLimits,
  type Session,
  type SessionMention,
  type SessionMentionMode,
} from '@ai-pier/core';
import type { ActiveMentionRange } from './mention-candidates.ts';

const defaultMentionDeviceName = '本机';

function truncateUtf16Safe(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let end = maxChars;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return value.slice(0, end).trimEnd();
}

export function cleanMentionTitle(raw: string): string {
  const normalized = (raw || '未命名会话')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateUtf16Safe(normalized || '未命名会话', sessionMentionLimits.titleChars);
}

export function insertMentionIntoText(
  text: string,
  range: ActiveMentionRange | null,
  caret: number,
  title: string,
): { nextText: string; nextCaret: number } {
  const token = `@${cleanMentionTitle(title)} `;
  if (range) {
    const before = text.slice(0, range.start);
    const after = text.slice(range.end);
    return {
      nextText: before + token + after,
      nextCaret: before.length + token.length,
    };
  }
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const after = text.slice(safeCaret);
  const spacer = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  return {
    nextText: before + spacer + token + after,
    nextCaret: before.length + spacer.length + token.length,
  };
}

export function sessionToMention(
  session: Session,
  options?: { mode?: SessionMentionMode; fallbackDeviceName?: boolean },
): SessionMention {
  const rawDeviceName =
    session.device?.name ??
    (options?.fallbackDeviceName === false ? undefined : defaultMentionDeviceName);
  const deviceName =
    rawDeviceName && rawDeviceName.length <= sessionMentionLimits.deviceNameChars
      ? rawDeviceName
      : undefined;
  const cwd =
    session.cwd && session.cwd.length <= sessionMentionLimits.cwdChars ? session.cwd : undefined;
  return {
    sessionId: session.id,
    title: cleanMentionTitle(session.title || session.id),
    agent: session.agent,
    ...(deviceName && { deviceName }),
    ...(cwd && { cwd }),
    mode: options?.mode ?? 'auto',
  };
}
