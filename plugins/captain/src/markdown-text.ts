const SAFE_INLINE_HTML_RE =
  /<\/?(?:b|strong|i|em|code|pre|span|a|p|div|li|ul|ol|br|hr|del|s|ins|sub|sup)\b[^>]*>/gi;

export type SafeRichTextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; label: string; href: string };

/**
 * Strictly validates that a URL uses an allowed external web protocol (`https:` or `http:`).
 * Rejects `javascript:`, `data:`, `vbscript:`, `file:`, control chars, and malformed URLs.
 */
export function isSafeExternalHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (!parsed.hostname) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function cleanInlineMarkers(text: string): string {
  let out = text.replace(/`+/g, '');
  for (let pass = 0; pass < 3; pass += 1) {
    const next = out
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '$1')
      .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
      .replace(/(^|[^\p{L}\p{N}_])__([^_\n]+?)__(?=[^\p{L}\p{N}_]|$)/gu, '$1$2')
      .replace(/~~([^~\n]+?)~~/g, '$1')
      .replace(
        /(^|[\s([（【「"'：:])\*([^*\n]+?)\*(?=[\s.,!?;:)\]}）】」"'，。！？；：]|$)/gu,
        '$1$2',
      );
    if (next === out) break;
    out = next;
  }
  return out
    .replace(/\*{2,}/g, '')
    .replace(/~~/g, '')
    .trim();
}

function stripTrailingUrlPunctuation(candidate: string): string {
  let end = candidate.length;
  while (end > 0) {
    const ch = candidate[end - 1];
    if (ch && '.,;:!?，。；：！？、》」】）\'"'.includes(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' || ch === ']') {
      const open = ch === ')' ? '(' : '[';
      const slice = candidate.slice(0, end);
      const opens = slice.split(open).length - 1;
      const closes = slice.split(ch).length - 1;
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return candidate.slice(0, end);
}

function splitBareHttpLinks(text: string, out: SafeRichTextSegment[]): void {
  const bareUrlRe = /https?:\/\/[^\s<>"'「」【】（）《》，。！？；：、]+/gi;
  let lastIdx = 0;
  for (const match of text.matchAll(bareUrlRe)) {
    const idx = match.index ?? 0;
    const rawMatch = match[0];
    const trimmedUrl = stripTrailingUrlPunctuation(rawMatch);
    const safeHref = isSafeExternalHttpUrl(trimmedUrl);
    if (!safeHref) continue;
    if (idx > lastIdx) {
      out.push({ kind: 'text', text: text.slice(lastIdx, idx) });
    }
    out.push({ kind: 'link', label: trimmedUrl, href: safeHref });
    lastIdx = idx + trimmedUrl.length;
  }
  if (lastIdx < text.length) {
    out.push({ kind: 'text', text: text.slice(lastIdx) });
  }
}

/**
 * Linear-time O(n) safe rich-text link parser for decision cards:
 * - Recognizes `[label](https://...)` / `[label](http://...)` Markdown links
 * - Recognizes bare `https://...` / `http://...` URLs
 * - Strictly strips unsafe schemes (`javascript:`, `data:`, `vbscript:`, etc.) to inert plain text
 */
export function parseSafeRichTextSegments(raw: string): SafeRichTextSegment[] {
  if (!raw) return [];
  const out: SafeRichTextSegment[] = [];
  let textBuf = '';
  const flushText = () => {
    if (!textBuf) return;
    splitBareHttpLinks(textBuf, out);
    textBuf = '';
  };

  let i = 0;
  const n = raw.length;
  while (i < n) {
    const isImage = raw[i] === '!' && raw[i + 1] === '[';
    if (!isImage && raw[i] !== '[') {
      textBuf += raw[i];
      i += 1;
      continue;
    }

    const labelStart = isImage ? i + 2 : i + 1;
    let labelEnd = -1;
    let stopAt = n;
    for (let j = labelStart; j < n; j += 1) {
      const ch = raw[j];
      if (ch === '\\' && j + 1 < n) {
        j += 1;
        continue;
      }
      if (ch === ']') {
        labelEnd = j;
        break;
      }
      if (ch === '\n' || ch === '[') {
        stopAt = ch === '[' && j > labelStart && raw[j - 1] === '!' ? j - 1 : j;
        break;
      }
    }

    if (labelEnd < 0 || raw[labelEnd + 1] !== '(') {
      const end = labelEnd < 0 ? stopAt : labelEnd + 1;
      textBuf += raw.slice(i, end);
      i = end;
      continue;
    }

    let depth = 1;
    let k = labelEnd + 2;
    while (k < n && depth > 0) {
      const ch = raw[k];
      if (ch === '\n') break;
      if (ch === '\\' && k + 1 < n) {
        k += 2;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      k += 1;
    }

    const rawLabel = raw.slice(labelStart, labelEnd);
    const cleanLabel = cleanInlineMarkers(rawLabel) || rawLabel.trim();

    if (depth === 0) {
      const rawUrl = raw.slice(labelEnd + 2, k - 1).trim();
      const safeHref = isImage ? undefined : isSafeExternalHttpUrl(rawUrl);
      if (safeHref) {
        flushText();
        out.push({ kind: 'link', label: cleanLabel || safeHref, href: safeHref });
      } else {
        // Unsafe scheme (e.g. javascript:, data:, vbscript:) or image: neutralize to inert label text.
        textBuf += cleanLabel;
      }
      i = k;
      continue;
    }

    const urlPart = raw.slice(labelEnd + 2, k).trim();
    if (/^(?:https?:\/\/|mailto:|javascript:|data:|vbscript:|\/|\.{1,2}\/)/i.test(urlPart)) {
      textBuf += cleanLabel;
      i = k;
      continue;
    }

    textBuf += raw.slice(i, labelEnd + 1);
    i = labelEnd + 1;
  }

  flushText();
  return out;
}

/**
 * Strictly linear-time O(n) single-pass stripper for Markdown links and images:
 * - `![alt](url)` -> `alt`
 * - `[label](url)` -> `label` (supports balanced parentheses in URLs)
 * - truncated `[label](https://...` -> `label`
 * - `[label][ref]` -> `label`
 *
 * Stopping label scan at inner `[` lets a second pass cleanly unwrap nested forms
 * like `[![alt](img)](link)` while guaranteeing every character is visited O(1) times.
 */
function stripMarkdownLinksOnce(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;

  while (i < n) {
    const isImage = text[i] === '!' && text[i + 1] === '[';
    if (!isImage && text[i] !== '[') {
      out += text[i];
      i += 1;
      continue;
    }

    const labelStart = isImage ? i + 2 : i + 1;
    let labelEnd = -1;
    let stopAt = n;

    for (let j = labelStart; j < n; j += 1) {
      const ch = text[j];
      if (ch === '\\' && j + 1 < n) {
        j += 1;
        continue;
      }
      if (ch === ']') {
        labelEnd = j;
        break;
      }
      if (ch === '\n' || ch === '[') {
        stopAt = ch === '[' && j > labelStart && text[j - 1] === '!' ? j - 1 : j;
        break;
      }
    }

    if (labelEnd < 0) {
      out += text.slice(i, stopAt);
      i = stopAt;
      continue;
    }

    const label = text.slice(labelStart, labelEnd);
    const nextCh = text[labelEnd + 1];

    if (nextCh === '(') {
      let depth = 1;
      let k = labelEnd + 2;
      while (k < n && depth > 0) {
        const ch = text[k];
        if (ch === '\n') break;
        if (ch === '\\' && k + 1 < n) {
          k += 2;
          continue;
        }
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        k += 1;
      }
      if (depth === 0) {
        out += label;
        i = k;
        continue;
      }
      const urlPart = text.slice(labelEnd + 2, k).trim();
      if (/^(?:https?:\/\/|mailto:|\/|\.{1,2}\/)/i.test(urlPart)) {
        out += label;
        i = k;
        continue;
      }
    }

    if (nextCh === '[') {
      let refEnd = -1;
      for (let j = labelEnd + 2; j < n; j += 1) {
        const ch = text[j];
        if (ch === '\n' || ch === '[') break;
        if (ch === ']') {
          refEnd = j;
          break;
        }
      }
      if (refEnd >= 0) {
        out += label;
        i = refEnd + 1;
        continue;
      }
    }

    out += text.slice(i, labelEnd + 1);
    i = labelEnd + 1;
  }

  return out;
}

/**
 * Strip raw Markdown syntax from decision card questions, evidence lines, and
 * digest summaries while keeping readable human text intact (including truncated
 * strings with unclosed `**` / `` ` `` / `[label](url` markers).
 */
export function cleanMarkdownText(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n?/g, '\n');

  // 1. Remove fenced code block delimiters while keeping inner text compact.
  text = text.replace(/^[ \t]*```[a-z0-9_+-]*[ \t]*$/gim, '');
  text = text.replace(/```[a-z0-9_+-]*/gi, '');

  // 2. Replace safe inline HTML line breaks & wrappers.
  text = text.replace(/<br\s*\/?>/gi, ' ');
  text = text.replace(SAFE_INLINE_HTML_RE, '');

  // 3. Images `![alt](url)` -> `alt`; Links `[label](url)` -> `label` (strict O(n)).
  for (let pass = 0; pass < 3; pass += 1) {
    const next = stripMarkdownLinksOnce(text);
    if (next === text) break;
    text = next;
  }

  // 4. Autolinks `<https://...>` -> readable URL without angle brackets.
  text = text.replace(/<(https?:\/\/[^>\s]+)>/gi, '$1');

  // 5. Strip inline code backticks (including stray truncated backticks).
  text = text.replace(/`+/g, '');

  // 6. Line-level Markdown prefixes: headings, blockquotes, list markers, table pipes.
  text = text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (/^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed)) return '';
      if (/^[-*_]{3,}$/.test(trimmed)) return '';
      let cleaned = trimmed
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>+\s*/, '')
        .replace(/^[-*+•]\s+/, '');
      if (cleaned.startsWith('|') && cleaned.endsWith('|')) {
        cleaned = cleaned
          .slice(1, -1)
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(' · ');
      }
      return cleaned;
    })
    .filter(Boolean)
    .join('\n');

  // 7. Paired emphasis / strikethrough markers (`***`, `**`, `__`, `~~`, `*`).
  //    Avoid stripping single underscores inside identifiers like `origin_session_id`.
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '$1')
      .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
      .replace(/(^|[^\p{L}\p{N}_])__([^_\n]+?)__(?=[^\p{L}\p{N}_]|$)/gu, '$1$2')
      .replace(/~~([^~\n]+?)~~/g, '$1')
      .replace(
        /(^|[\s([（【「"'：:])\*([^*\n]+?)\*(?=[\s.,!?;:)\]}）】」"'，。！？；：]|$)/gu,
        '$1$2',
      );
    if (next === text) break;
    text = next;
  }

  // 8. Clean leftover unclosed bold/strike markers (e.g. truncated `(**未 git push…`).
  text = text.replace(/\*{2,}/g, '').replace(/~~/g, '');

  // 9. Unescape common Markdown backslash escapes (`\*`, `\_`, `\[`, `\]`, `` \` ``).
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, '$1');

  // 10. Collapse excess horizontal whitespace while preserving line breaks.
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

  return text.trim();
}

/**
 * Strips raw Markdown formatting (headings, bold, backticks, code fences, inline HTML)
 * while preserving safe `https://` / `http://` Markdown links (`[label](url)`) and bare
 * external URLs so DecisionCard can render clickable links without XSS risk.
 * Unsafe Markdown links (e.g. `javascript:` / `data:` / `vbscript:`) are stripped to plain labels.
 */
export function cleanMarkdownPreservingLinks(raw: string): string {
  if (!raw) return '';
  const tokens: Array<{ label: string; href: string }> = [];
  const placeholderFor = (idx: number) => `\uE000LNK${idx}\uE001`;

  let text = raw.replace(/\r\n?/g, '\n');
  text = text.replace(/^[ \t]*```[a-z0-9_+-]*[ \t]*$/gim, '');
  text = text.replace(/```[a-z0-9_+-]*/gi, '');
  text = text.replace(/<br\s*\/?>/gi, ' ');
  text = text.replace(SAFE_INLINE_HTML_RE, '');
  text = text.replace(/<(https?:\/\/[^>\s]+)>/gi, '$1');

  const segments = parseSafeRichTextSegments(text);
  let tokenized = '';
  for (const seg of segments) {
    if (seg.kind === 'link') {
      const idx = tokens.length;
      tokens.push({ label: seg.label, href: seg.href });
      tokenized += placeholderFor(idx);
    } else {
      tokenized += seg.text;
    }
  }

  let cleaned = cleanMarkdownText(tokenized);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const replacement = token.label === token.href ? token.href : `[${token.label}](${token.href})`;
    cleaned = cleaned.replaceAll(placeholderFor(i), replacement);
  }
  return cleaned.trim();
}
