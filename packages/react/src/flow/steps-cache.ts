import type { FileChange } from '@ai-pier/core';
import { diffLines } from './rich-content/diff-lines.ts';
import {
  thinkingPlainText,
  tokenizeThinkingText,
  type ThinkingTextToken,
} from './rich-content/thinking-text.ts';

export interface CachedThinkingTokens {
  readonly tokens: readonly ThinkingTextToken[];
  readonly plainText: string;
}

const MAX_THINKING_CACHE_ENTRIES = 512;
const MAX_THINKING_CACHE_TEXT_LEN = 32_768;

const thinkingCache = new Map<string, CachedThinkingTokens>();
const diffContentCache = new WeakMap<FileChange, string | null>();

/**
 * Returns tokenized thinking text + plain text summary with bounded LRU caching
 * keyed by exact text content so re-renders never re-tokenize unchanged thoughts.
 */
export function tokenizeThinkingTextCached(text: string): CachedThinkingTokens {
  const hit = thinkingCache.get(text);
  if (hit) {
    thinkingCache.delete(text);
    thinkingCache.set(text, hit);
    return hit;
  }
  const tokens = tokenizeThinkingText(text);
  const entry: CachedThinkingTokens = {
    tokens,
    plainText: thinkingPlainText(tokens),
  };
  if (text.length <= MAX_THINKING_CACHE_TEXT_LEN) {
    if (thinkingCache.size >= MAX_THINKING_CACHE_ENTRIES) {
      const oldest = thinkingCache.keys().next().value;
      if (oldest !== undefined) thinkingCache.delete(oldest);
    }
    thinkingCache.set(text, entry);
  }
  return entry;
}

/**
 * Computes and caches unified diff text for a FileChange object.
 * Only invoked when a file diff disclosure is opened; closed diffs pay zero cost.
 */
export function resolveFileChangeDiff(change: FileChange): string | undefined {
  if (change.diff !== undefined) return change.diff;
  if (change.before === undefined || change.after === undefined) return undefined;
  const cached = diffContentCache.get(change);
  if (cached !== undefined) return cached ?? undefined;
  const ops = diffLines(change.before.split('\n'), change.after.split('\n'), 8000, 350);
  const computed = ops
    ? ops.map((op) => ({ same: ' ', add: '+', del: '-' })[op.kind] + op.text).join('\n')
    : null;
  diffContentCache.set(change, computed);
  return computed ?? undefined;
}
