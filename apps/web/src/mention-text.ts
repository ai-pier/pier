import { sessionMentionLimits, type Session, type SessionMention } from '@ai-pier/core';
import { centerDeviceName } from './DeviceBadge.tsx';
import type { ActiveMentionRange } from './mention-candidates.ts';

export function cleanMentionTitle(raw: string): string {
  return (raw || '未命名会话')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, sessionMentionLimits.titleChars);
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

export function sessionToMention(session: Session): SessionMention {
  return {
    sessionId: session.id,
    title: cleanMentionTitle(session.title || session.id),
    agent: session.agent,
    deviceName: session.device?.name ?? centerDeviceName,
    ...(session.cwd && { cwd: session.cwd }),
    mode: 'auto',
  };
}
