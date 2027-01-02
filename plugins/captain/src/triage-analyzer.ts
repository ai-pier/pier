import { cleanMarkdownText } from './markdown-text.ts';
import { sanitizeProjectionText } from './redaction.ts';

const POLITE_CLOSING_PATTERNS: readonly RegExp[] = [
  /(?:如果|若)?还有(?:什么|任何|其他)?(?:需要(?:我)?(?:帮忙|协助|处理|做|继续|调整|补充|查看)的?|问题|需求)(?:吗|么)?[？?。!！\s]*$/iu,
  /需要我(?:再|继续)?(?:帮忙|协助|做|处理)(?:什么|别的|其他(?:事情|任务)?)?(?:吗|么)?[？?。!！\s]*$/iu,
  /如(?:果)?有(?:任何|其他)?(?:问题|需要|建议).*?(?:随时)?(?:告诉我|联系我|回复我)[。!！\s]*$/iu,
  /(?:请|可以)?(?:随时)?告诉我(?:下一步|需要做什么)?[。!！\s]*$/iu,
  /(?:is there )?anything else (?:i can|you(?:'d| would) like me to) (?:help(?: you)? with|do)\??\s*$/i,
  /let me know if (?:you need|there(?:'s| is)) anything else[.!?]?\s*$/i,
  /would you like me to help with anything else\??\s*$/i,
  /shall i help with anything else\??\s*$/i,
];

function stripFencedCodeBlocks(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const fences: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^[ \t]*```/.test(lines[i]!)) fences.push(i);
  }
  if (fences.length < 2) return raw;
  const out: string[] = [];
  let f = 0;
  for (let i = 0; i < lines.length; i += 1) {
    while (f + 1 < fences.length && i > fences[f + 1]!) f += 2;
    if (f + 1 < fences.length && i >= fences[f]! && i <= fences[f + 1]!) continue;
    out.push(lines[i]!);
  }
  return out.join('\n');
}

export function stripPoliteClosingQuestions(text: string): string {
  let cleaned = text.trim();
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const pattern of POLITE_CLOSING_PATTERNS) {
      const next = cleaned.replace(pattern, '').trim();
      if (next !== cleaned) {
        cleaned = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return cleaned;
}

export function normalizeQuestionFingerprint(question: string): string {
  return cleanMarkdownText(question)
    .replace(/[（(][^）)]{0,24}(?:推荐|建议|recommended)[^）)]{0,24}[）)]/giu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .slice(0, 160);
}

/**
 * Extracts the first non-empty Markdown-cleaned line outside fenced code blocks.
 * Used strictly for summary / L0 escalation fallback display — NEVER for heuristic
 * text-to-decision classification.
 */
export function extractFirstCleanLine(rawText: string, maxChars = 180): string | undefined {
  const core = stripPoliteClosingQuestions(rawText);
  if (!core) return undefined;
  for (const rawLine of stripFencedCodeBlocks(core).split(/\r?\n/)) {
    const cleaned = cleanMarkdownText(rawLine).trim();
    if (!cleaned) continue;
    const safe = sanitizeProjectionText(cleaned, maxChars, '').trim();
    if (safe) return safe;
  }
  return undefined;
}
