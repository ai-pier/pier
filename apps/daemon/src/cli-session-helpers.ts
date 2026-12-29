import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { InvalidArgumentError } from 'commander';
import {
  disallowedToolNamePattern,
  sessionMentionModes,
  type ReplySettings,
  type SessionMention,
  type SessionMentionMode,
} from '@ai-pier/core';

export function normalizeDirPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '/' || trimmed === '\\') return trimmed;
  return trimmed.replace(/[/\\]+$/, '');
}

export function buildCwdCandidates(filterDir: string): string[] {
  const candidates = new Set<string>();
  const raw = normalizeDirPrefix(filterDir);
  if (raw) candidates.add(raw);
  const resolved = normalizeDirPrefix(resolve(filterDir));
  if (resolved) candidates.add(resolved);
  if (resolved && existsSync(resolved)) {
    try {
      const real = normalizeDirPrefix(realpathSync(resolved));
      if (real) candidates.add(real);
    } catch {
      /* ignore realpath errors */
    }
  }
  return [...candidates];
}

export function matchesCwdFilter(
  sessionCwd: string | undefined,
  candidates: readonly string[],
): boolean {
  if (!sessionCwd) return false;
  const normalized = normalizeDirPrefix(sessionCwd);
  if (!normalized) return false;
  const fold = process.platform === 'win32';
  const target = fold ? normalized.toLowerCase() : normalized;
  for (const rawCandidate of candidates) {
    const candidate = fold ? rawCandidate.toLowerCase() : rawCandidate;
    if (candidate === '/' || candidate === '\\') {
      if (target.startsWith(candidate)) return true;
      continue;
    }
    if (
      target === candidate ||
      target.startsWith(candidate + '/') ||
      target.startsWith(candidate + '\\')
    ) {
      return true;
    }
  }
  return false;
}

export function parseHintOption(
  value: string,
  prev: Record<string, string>,
): Record<string, string> {
  const eq = value.indexOf('=');
  if (eq <= 0) {
    throw new InvalidArgumentError('hint 格式必须为 key=value，且 key 不能为空');
  }
  const key = value.slice(0, eq);
  const val = value.slice(eq + 1);
  if (key.length > 512 || val.length > 512) {
    throw new InvalidArgumentError('hint 键值长度不能超过 512 个字符');
  }
  const next = { ...prev, [key]: val };
  if (Object.keys(next).length > 16) {
    throw new InvalidArgumentError('hint 最多允许 16 个键值');
  }
  return next;
}

export function parseDisallowedToolOption(value: string, prev: string[]): string[] {
  if (!disallowedToolNamePattern.test(value)) {
    throw new InvalidArgumentError(`无效的工具名称: ${value}`);
  }
  return prev.includes(value) ? prev : [...prev, value];
}

export function parseMentionOption(value: string, prev: SessionMention[]): SessionMention[] {
  const trimmed = value.trim();
  if (!trimmed) throw new InvalidArgumentError('提及会话 ID 不能为空');
  const match = /:([a-z]+)$/.exec(trimmed);
  if (match && (sessionMentionModes as readonly string[]).includes(match[1])) {
    const id = trimmed.slice(0, match.index).trim();
    if (!id) throw new InvalidArgumentError('提及会话 ID 不能为空');
    return [...prev, { sessionId: id, mode: match[1] as SessionMentionMode }];
  }
  return [...prev, { sessionId: trimmed, mode: 'auto' }];
}

export function buildCliReplySettings(options: {
  provider?: string;
  model?: string;
  effort?: string;
  serviceTier?: string;
  permissionMode?: string;
  disallowTool?: readonly string[];
}): ReplySettings | undefined {
  const settings: ReplySettings = {
    ...(options.provider && { provider: options.provider }),
    ...(options.model && { model: options.model }),
    ...(options.effort && { effort: options.effort }),
    ...(options.serviceTier && { serviceTier: options.serviceTier }),
    ...(options.permissionMode && { permissionMode: options.permissionMode }),
    ...(options.disallowTool &&
      options.disallowTool.length > 0 && { disallowedTools: [...options.disallowTool] }),
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}
