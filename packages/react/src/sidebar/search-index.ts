import { agentName, type Session } from '@ai-pier/core';

const sessionSearchIndexCache = new WeakMap<Session, { centerLabel: string; text: string }>();

/**
 * Pre-built lowercased search haystack cached per immutable `Session` reference.
 * NUL separators prevent false matches across adjacent field boundaries.
 */
export function getSessionSearchText(session: Session, centerLabel: string): string {
  const cached = sessionSearchIndexCache.get(session);
  if (cached && cached.centerLabel === centerLabel) return cached.text;
  const text = [
    session.title ?? '',
    session.cwd ?? '',
    session.id ?? '',
    session.nativeId ?? '',
    agentName(session.agent, session.agentLabel),
    session.device?.name ?? centerLabel,
  ]
    .join('\0')
    .toLowerCase();
  sessionSearchIndexCache.set(session, { centerLabel, text });
  return text;
}

export function matchesSessionSearch(
  session: Session,
  needle: string,
  centerLabel: string,
  partitionLabelLower?: string,
): boolean {
  if (!needle) return true;
  if (getSessionSearchText(session, centerLabel).includes(needle)) return true;
  return partitionLabelLower !== undefined && partitionLabelLower.includes(needle);
}
