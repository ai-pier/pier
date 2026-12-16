import { join } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  normalizeLineEndings,
  syncAssetKeyPattern,
  type MemoryPayload,
  type RulePayload,
} from '../model.ts';
import { atomicWriteFile, safeReadFile, safeRemoveFile } from './index.ts';

export const PIER_SYNC_BEGIN = '<!-- pier-sync:begin -->';
export const PIER_SYNC_END = '<!-- pier-sync:end -->';

const ITEM_START_RE =
  /^<!-- pier-sync:item kind=(memory|rule) key=([a-z0-9][a-z0-9._-]{0,63})(?: title=([^\n>]*))? -->$/;
const ITEM_END = '<!-- /pier-sync:item -->';

export interface ManagedMarkdownItem {
  kind: 'memory' | 'rule';
  key: string;
  title?: string;
  content: string;
}

export interface ParsedManagedMarkdown {
  hasBlock: boolean;
  before: string;
  block: string | null;
  after: string;
  items: ManagedMarkdownItem[];
}

export interface MarkdownRollbackSnapshot {
  kind: 'markdown-block' | 'markdown-dir';
  filePath: string;
  fileExistedBefore: boolean;
  beforeManagedBlock: string | null;
  afterManagedBlock: string | null;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) return count;
    count++;
    pos = idx + needle.length;
  }
}

function decodeAttrTitle(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return raw.trim();
  }
}

function encodeAttrTitle(title?: string): string {
  if (!title?.trim()) return '';
  return ` title=${encodeURIComponent(title.trim())}`;
}

export function parseManagedMarkdown(rawText: string): ParsedManagedMarkdown {
  // Locate markers directly on rawText so unmanaged prefix/suffix bytes (indentation, CRLF) stay untouched!
  const beginCount = countOccurrences(rawText, PIER_SYNC_BEGIN);
  const endCount = countOccurrences(rawText, PIER_SYNC_END);

  if (beginCount === 0 && endCount === 0) {
    return { hasBlock: false, before: rawText, block: null, after: '', items: [] };
  }
  if (beginCount !== 1 || endCount !== 1) {
    throw new PierError(
      'corrupt_managed_block',
      '检测到重复或成对缺失的 pier-sync 标记，已停止写入以避免损坏手写内容。',
      409,
    );
  }

  const beginIdx = rawText.indexOf(PIER_SYNC_BEGIN);
  const endIdx = rawText.indexOf(PIER_SYNC_END);
  if (endIdx < beginIdx) {
    throw new PierError(
      'corrupt_managed_block',
      '检测到顺序错乱的 pier-sync 标记，已停止写入。',
      409,
    );
  }

  const blockEnd = endIdx + PIER_SYNC_END.length;
  const before = rawText.slice(0, beginIdx);
  const rawBlock = rawText.slice(beginIdx, blockEnd);
  const block = normalizeLineEndings(rawBlock);
  const after = rawText.slice(blockEnd);

  const inner = normalizeLineEndings(rawText.slice(beginIdx + PIER_SYNC_BEGIN.length, endIdx));
  const lines = inner.split('\n');
  const items: ManagedMarkdownItem[] = [];

  let active: { kind: 'memory' | 'rule'; key: string; title?: string; lines: string[] } | null =
    null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!active) {
      if (!trimmed) continue;
      const startMatch = ITEM_START_RE.exec(trimmed);
      if (!startMatch) {
        throw new PierError(
          'corrupt_managed_block',
          'pier-sync 托管区块内包含无法识别的条目结构，已停止同步。',
          409,
        );
      }
      active = {
        kind: startMatch[1] as 'memory' | 'rule',
        key: startMatch[2],
        title: decodeAttrTitle(startMatch[3]),
        lines: [],
      };
    } else if (trimmed === ITEM_END) {
      const content = active.lines.join('\n').trimEnd();
      if (
        items.some((existing) => existing.kind === active!.kind && existing.key === active!.key)
      ) {
        throw new PierError(
          'corrupt_managed_block',
          `pier-sync 托管区块内存在重复条目 ${active.kind}:${active.key}。`,
          409,
        );
      }
      items.push({
        kind: active.kind,
        key: active.key,
        ...(active.title ? { title: active.title } : {}),
        content,
      });
      active = null;
    } else {
      if (ITEM_START_RE.test(trimmed)) {
        throw new PierError(
          'corrupt_managed_block',
          'pier-sync 托管区块内存在嵌套或未闭合的条目。',
          409,
        );
      }
      active.lines.push(line);
    }
  }

  if (active) {
    throw new PierError('corrupt_managed_block', 'pier-sync 托管区块内存在未闭合的条目。', 409);
  }

  return { hasBlock: true, before, block, after, items };
}

export function renderManagedMarkdownBlock(items: readonly ManagedMarkdownItem[]): string | null {
  if (items.length === 0) return null;
  const sorted = [...items].sort((a, b) =>
    a.kind === b.kind ? a.key.localeCompare(b.key) : a.kind.localeCompare(b.kind),
  );
  const parts: string[] = [PIER_SYNC_BEGIN];
  for (const item of sorted) {
    if (!syncAssetKeyPattern.test(item.key)) {
      throw new PierError('invalid_request', `非法资产 key：${item.key}`, 400);
    }
    const body = normalizeLineEndings(item.content).trimEnd();
    if (
      body.includes(PIER_SYNC_BEGIN) ||
      body.includes(PIER_SYNC_END) ||
      body.includes('<!-- pier-sync:item ') ||
      body.includes(ITEM_END)
    ) {
      throw new PierError(
        'corrupt_managed_block',
        `资产 ${item.kind}:${item.key} 的正文包含保留的 pier-sync 标记，已拒绝写入以避免破坏区块结构。`,
        400,
      );
    }
    parts.push(
      `<!-- pier-sync:item kind=${item.kind} key=${item.key}${encodeAttrTitle(item.title)} -->`,
    );
    parts.push(body);
    parts.push(ITEM_END);
  }
  parts.push(PIER_SYNC_END);
  const rendered = parts.join('\n');
  parseManagedMarkdown(rendered);
  return rendered;
}

function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function applyManagedMarkdownBlock(
  currentFileText: string | null,
  nextBlock: string | null,
): { nextText: string | null; beforeBlock: string | null; afterBlock: string | null } {
  if (currentFileText === null) {
    if (nextBlock === null) {
      return { nextText: null, beforeBlock: null, afterBlock: null };
    }
    return { nextText: nextBlock + '\n', beforeBlock: null, afterBlock: nextBlock };
  }

  const eol = detectEol(currentFileText);
  const formatBlockForEol = (block: string) =>
    eol === '\r\n' ? block.replace(/\n/g, '\r\n') : block;

  const parsed = parseManagedMarkdown(currentFileText);
  if (parsed.hasBlock) {
    if (nextBlock === null) {
      // Surgically remove ONLY the managed block and the separator added around it.
      // NEVER touch leading indentation, trailing whitespace, or CRLF outside the block!
      let before = parsed.before;
      let after = parsed.after;
      if (before.length === 0) {
        after = after.replace(/^\r?\n/, '');
        return {
          nextText: after,
          beforeBlock: parsed.block,
          afterBlock: null,
        };
      }
      if (after.length === 0 || /^\r?\n$/.test(after)) {
        if (before.endsWith('\r\n\r\n')) {
          before = before.slice(0, -2);
        } else if (before.endsWith('\n\n')) {
          before = before.slice(0, -1);
        }
        return {
          nextText: before,
          beforeBlock: parsed.block,
          afterBlock: null,
        };
      }
      after = after.replace(/^\r?\n/, '');
      return {
        nextText: before + after,
        beforeBlock: parsed.block,
        afterBlock: null,
      };
    }

    const nextText = parsed.before + formatBlockForEol(nextBlock) + parsed.after;
    return {
      nextText,
      beforeBlock: parsed.block,
      afterBlock: nextBlock,
    };
  }

  if (nextBlock === null) {
    return { nextText: currentFileText, beforeBlock: null, afterBlock: null };
  }

  const sep =
    currentFileText.length === 0
      ? ''
      : currentFileText.endsWith(eol + eol)
        ? ''
        : currentFileText.endsWith(eol)
          ? eol
          : eol + eol;
  return {
    nextText: currentFileText + sep + formatBlockForEol(nextBlock) + eol,
    beforeBlock: null,
    afterBlock: nextBlock,
  };
}

export async function writeManagedMarkdownFile(
  allowedBaseDir: string,
  filePath: string,
  items: readonly ManagedMarkdownItem[],
  kind: 'markdown-block' | 'markdown-dir' = 'markdown-block',
): Promise<MarkdownRollbackSnapshot> {
  const existing = await safeReadFile(allowedBaseDir, filePath);
  const nextBlock = renderManagedMarkdownBlock(items);
  const { nextText, beforeBlock, afterBlock } = applyManagedMarkdownBlock(existing, nextBlock);

  if (nextText === null || (existing === null && nextText === '')) {
    await safeRemoveFile(allowedBaseDir, filePath);
  } else if (kind === 'markdown-dir' && afterBlock === null && nextText.trim() === '') {
    await safeRemoveFile(allowedBaseDir, filePath);
  } else {
    await atomicWriteFile(allowedBaseDir, filePath, nextText);
  }

  return {
    kind,
    filePath,
    fileExistedBefore: existing !== null,
    beforeManagedBlock: beforeBlock,
    afterManagedBlock: afterBlock,
  };
}

export async function rollbackManagedMarkdownFile(
  allowedBaseDir: string,
  snapshot: MarkdownRollbackSnapshot,
): Promise<void> {
  const current = await safeReadFile(allowedBaseDir, snapshot.filePath);
  const currentParsed = current !== null ? parseManagedMarkdown(current) : null;
  const currentBlock = currentParsed?.block ?? null;

  if (currentBlock !== snapshot.afterManagedBlock) {
    throw new PierError(
      'rollback_conflict',
      `文件 ${snapshot.filePath} 的受管区块在应用后被手工修改，已拒绝覆盖回滚。`,
      409,
    );
  }

  const { nextText } = applyManagedMarkdownBlock(current, snapshot.beforeManagedBlock);
  if (
    !snapshot.fileExistedBefore &&
    snapshot.beforeManagedBlock === null &&
    (nextText === null || nextText.trim() === '')
  ) {
    await safeRemoveFile(allowedBaseDir, snapshot.filePath);
    return;
  }
  if (nextText !== null) {
    await atomicWriteFile(allowedBaseDir, snapshot.filePath, nextText);
  }
}

export function agyManagedRuleFilePath(
  rulesDir: string,
  kind: 'memory' | 'rule',
  key: string,
): string {
  if (!syncAssetKeyPattern.test(key)) {
    throw new PierError('invalid_request', `非法资产 key：${key}`, 400);
  }
  return join(rulesDir, `pier-sync-${kind}-${key}.md`);
}

export function payloadToMarkdownItem(
  kind: 'memory' | 'rule',
  key: string,
  payload: MemoryPayload | RulePayload,
): ManagedMarkdownItem {
  return {
    kind,
    key,
    ...(payload.title?.trim() ? { title: payload.title.trim() } : {}),
    content: payload.content,
  };
}
