import { agentName, type Session } from '@ai-pier/core';
import type { SidebarSearchCommand } from './types.ts';

const MAX_SIDEBAR_COMMAND_MATCHES = 20;

const sessionSearchIndexCache = new WeakMap<Session, { centerLabel: string; text: string }>();
const commandSearchIndexCache = new WeakMap<SidebarSearchCommand, string>();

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

function getCommandSearchText(cmd: SidebarSearchCommand): string {
  const cached = commandSearchIndexCache.get(cmd);
  if (cached !== undefined) return cached;
  const text = [cmd.title, cmd.subtitle ?? '', cmd.group ?? '', cmd.id, cmd.pluginId]
    .join('\0')
    .toLowerCase();
  commandSearchIndexCache.set(cmd, text);
  return text;
}

export function filterSidebarSearchCommands(
  commands: readonly SidebarSearchCommand[] | undefined,
  query: string,
  limit = MAX_SIDEBAR_COMMAND_MATCHES,
): readonly SidebarSearchCommand[] {
  const needle = query.trim().toLowerCase();
  if (!needle || !commands?.length || limit <= 0) return [];
  const out: SidebarSearchCommand[] = [];
  for (const cmd of commands) {
    if (getCommandSearchText(cmd).includes(needle)) {
      out.push(cmd);
      if (out.length >= limit) break;
    }
  }
  return out;
}
