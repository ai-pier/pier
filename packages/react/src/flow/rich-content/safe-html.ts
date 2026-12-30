import { closes, fenceRun, type Fence } from './chunks.ts';

export interface SafeHtmlMdastNode {
  type: string;
  value?: string;
  url?: string;
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
  children?: SafeHtmlMdastNode[];
}

interface RemarkParserLike {
  parse?: (value: string) => SafeHtmlMdastNode;
}

type DetailsBlockToken =
  | { kind: 'openDetails'; open: boolean; raw: string }
  | { kind: 'closeDetails'; raw: string }
  | { kind: 'openSummary'; raw: string }
  | { kind: 'closeSummary'; raw: string }
  | { kind: 'fragment'; text: string };

interface DetailsFrame {
  open: boolean;
  rawOpener: string;
  openerOriginal: SafeHtmlMdastNode | null;
  openerNodeCount: number;
  openerSummaryPartCount: number;
  nodes: SafeHtmlMdastNode[];
  hasSummary: boolean;
  inSummary: boolean;
  summaryRawOpener: string;
  summaryParts: Array<{ kind: 'text'; text: string } | { kind: 'node'; node: SafeHtmlMdastNode }>;
}

interface InlineFrame {
  tag: string;
  raw: string;
  children: SafeHtmlMdastNode[];
}

const MAX_PARSE_DEPTH = 8;
const INLINE_SENTINEL = 'PIER_SAFE_HTML_INLINE_SENTINEL ';

const HAS_DETAILS_OR_SUMMARY_RE = /<\/?(?:details|summary)\b/i;

// Strict no-attribute (or boolean `open` only on `<details>`) allowlist.
// Anything with arbitrary attributes (event handlers, style, class, id, etc.) is rejected
// and stays escaped literal text in react-markdown.
const OPEN_DETAILS_AT_START_RE =
  /^<details(?:\s+open(?:\s*=\s*(?:""|''|"open"|'open'|"true"|'true'|open|true))?)?\s*>/i;
const CLOSE_DETAILS_AT_START_RE = /^<\/details\s*>/i;
const OPEN_SUMMARY_AT_START_RE = /^<summary\s*>/i;
const CLOSE_SUMMARY_AT_START_RE = /^<\/summary\s*>/i;
const FULL_CLOSE_DETAILS_RE = /^\s*<\/details\s*>\s*$/i;

const BR_TAG_RE = /^<br\s*\/?>$/i;
const OPEN_INLINE_RE = /^<(sup|sub|kbd|mark|b|strong|i|em|del|s|ins|u|code)\s*>$/i;
const CLOSE_INLINE_RE = /^<\/(sup|sub|kbd|mark|b|strong|i|em|del|s|ins|u|code)\s*>$/i;

const BLOCK_CONTAINERS = new Set(['root', 'blockquote', 'listItem']);
const SKIP_INLINE_CONTAINERS = new Set(['code', 'inlineCode', 'html']);

function hasClosingBackticks(text: string, from: number, len: number): boolean {
  let i = from;
  while (i < text.length) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    let end = i;
    while (end < text.length && text[end] === '`') end++;
    if (end - i === len) return true;
    i = end;
  }
  return false;
}

function isCloseDetailsBoundary(raw: string, afterPos: number): boolean {
  let i = afterPos;
  while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
  if (i >= raw.length || raw[i] === '\n' || raw[i] === '\r') return true;
  const rest = raw.slice(i);
  return OPEN_DETAILS_AT_START_RE.test(rest) || CLOSE_DETAILS_AT_START_RE.test(rest);
}

/**
 * Tokenize a CommonMark block-level `html` node that begins with an allowlisted
 * `<details>` / `</details>` / `<summary>` / `</summary>` delimiter.
 *
 * Returns `null` for non-matching HTML blocks (e.g. `<script>`, `<div>`, or
 * `<details onclick="...">`) so they stay untouched as escaped literal text.
 */
function tokenizeDetailsHtmlBlock(raw: string): DetailsBlockToken[] | null {
  if (!HAS_DETAILS_OR_SUMMARY_RE.test(raw)) return null;

  const leading = /^\s*/.exec(raw)?.[0].length ?? 0;
  const head = raw.slice(leading);
  if (
    !OPEN_DETAILS_AT_START_RE.test(head) &&
    !CLOSE_DETAILS_AT_START_RE.test(head) &&
    !OPEN_SUMMARY_AT_START_RE.test(head) &&
    !CLOSE_SUMMARY_AT_START_RE.test(head)
  ) {
    return null;
  }

  const tokens: DetailsBlockToken[] = [];
  let fragStart = -1;
  let fence: Fence | null = null;
  let inCodeSpan = 0;
  let atLineStart = true;
  let checkedLineFence = false;
  let lineStartPos = 0;
  let hasBlockTagOnLine = false;
  let afterBlockTag: 'none' | 'openDetails' | 'closeDetails' | 'closeSummary' = 'none';
  let inSummary = false;

  const flushFragment = (end: number) => {
    if (fragStart >= 0 && end > fragStart) {
      tokens.push({ kind: 'fragment', text: raw.slice(fragStart, end) });
    }
    fragStart = -1;
  };

  for (let pos = 0; pos < raw.length; ) {
    if (!checkedLineFence && inCodeSpan === 0) {
      checkedLineFence = true;
      const nl = raw.indexOf('\n', pos);
      const lineEnd = nl < 0 ? raw.length : nl;
      const line = raw.slice(pos, lineEnd).replace(/\r$/, '');
      const run = fenceRun(line);
      if (fence) {
        if (fragStart < 0) fragStart = lineStartPos;
        if (run && closes(fence, run)) fence = null;
        pos = nl < 0 ? raw.length : nl + 1;
        atLineStart = true;
        checkedLineFence = false;
        lineStartPos = pos;
        hasBlockTagOnLine = false;
        afterBlockTag = 'none';
        continue;
      }
      if (run && !(run.marker === '`' && run.rest.includes('`'))) {
        if (fragStart < 0) fragStart = lineStartPos;
        fence = run;
        pos = nl < 0 ? raw.length : nl + 1;
        atLineStart = true;
        checkedLineFence = false;
        lineStartPos = pos;
        hasBlockTagOnLine = false;
        afterBlockTag = 'none';
        continue;
      }
    }

    const ch = raw[pos];
    if (ch === '\n') {
      pos++;
      atLineStart = true;
      checkedLineFence = false;
      lineStartPos = pos;
      hasBlockTagOnLine = false;
      afterBlockTag = 'none';
      continue;
    }
    if (ch === '\r') {
      pos++;
      continue;
    }
    if (inCodeSpan === 0 && ch === '\\' && pos + 1 < raw.length) {
      if (fragStart < 0) fragStart = atLineStart && !hasBlockTagOnLine ? lineStartPos : pos;
      pos += 2;
      atLineStart = false;
      afterBlockTag = 'none';
      continue;
    }
    if (ch === '`') {
      let end = pos;
      while (end < raw.length && raw[end] === '`') end++;
      const len = end - pos;
      if (inCodeSpan === 0) {
        if (hasClosingBackticks(raw, end, len)) inCodeSpan = len;
      } else if (len === inCodeSpan) {
        inCodeSpan = 0;
      }
      if (fragStart < 0) fragStart = atLineStart && !hasBlockTagOnLine ? lineStartPos : pos;
      pos = end;
      atLineStart = false;
      afterBlockTag = 'none';
      continue;
    }

    if (inCodeSpan === 0 && ch === '<') {
      const rest = raw.slice(pos);

      if (inSummary || atLineStart) {
        const closeSummary = CLOSE_SUMMARY_AT_START_RE.exec(rest);
        if (closeSummary) {
          flushFragment(pos);
          tokens.push({ kind: 'closeSummary', raw: closeSummary[0] });
          pos += closeSummary[0].length;
          inSummary = false;
          atLineStart = false;
          hasBlockTagOnLine = true;
          afterBlockTag = 'closeSummary';
          continue;
        }
      }

      if (!inSummary && (atLineStart || afterBlockTag === 'openDetails')) {
        const openSummary = OPEN_SUMMARY_AT_START_RE.exec(rest);
        if (openSummary) {
          flushFragment(pos);
          tokens.push({ kind: 'openSummary', raw: openSummary[0] });
          pos += openSummary[0].length;
          inSummary = true;
          atLineStart = false;
          hasBlockTagOnLine = true;
          afterBlockTag = 'none';
          continue;
        }
      }

      if (
        !inSummary &&
        (atLineStart || afterBlockTag === 'closeDetails' || afterBlockTag === 'closeSummary')
      ) {
        const openDetails = OPEN_DETAILS_AT_START_RE.exec(rest);
        if (openDetails) {
          flushFragment(pos);
          tokens.push({
            kind: 'openDetails',
            open: /\s+open\b/i.test(openDetails[0]),
            raw: openDetails[0],
          });
          pos += openDetails[0].length;
          atLineStart = false;
          hasBlockTagOnLine = true;
          afterBlockTag = 'openDetails';
          continue;
        }
      }

      if (!inSummary) {
        const closeDetails = CLOSE_DETAILS_AT_START_RE.exec(rest);
        if (
          closeDetails &&
          (atLineStart ||
            afterBlockTag === 'closeDetails' ||
            afterBlockTag === 'closeSummary' ||
            isCloseDetailsBoundary(raw, pos + closeDetails[0].length))
        ) {
          flushFragment(pos);
          tokens.push({ kind: 'closeDetails', raw: closeDetails[0] });
          pos += closeDetails[0].length;
          atLineStart = false;
          hasBlockTagOnLine = true;
          afterBlockTag = 'closeDetails';
          continue;
        }
      }
    }

    if (ch !== ' ' && ch !== '\t') {
      if (fragStart < 0) fragStart = atLineStart && !hasBlockTagOnLine ? lineStartPos : pos;
      atLineStart = false;
      afterBlockTag = 'none';
    } else if (inSummary && fragStart < 0) {
      fragStart = pos;
    }
    pos++;
  }

  flushFragment(raw.length);
  return tokens;
}

function stripSentinelPrefix(nodes: SafeHtmlMdastNode[]): SafeHtmlMdastNode[] {
  if (!nodes.length) return nodes;
  const first = nodes[0];
  if (first.type === 'text' && typeof first.value === 'string') {
    if (first.value === INLINE_SENTINEL) return nodes.slice(1);
    if (first.value.startsWith(INLINE_SENTINEL)) {
      return [{ ...first, value: first.value.slice(INLINE_SENTINEL.length) }, ...nodes.slice(1)];
    }
  }
  return nodes;
}

function parseInlineMarkdown(
  parser: RemarkParserLike | undefined,
  text: string,
  depth: number,
): SafeHtmlMdastNode[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (!parser?.parse || depth >= MAX_PARSE_DEPTH) {
    return [{ type: 'text', value: trimmed }];
  }

  const parsed = parser.parse(trimmed);
  if (parsed.children?.length === 1 && parsed.children[0].type === 'paragraph') {
    const inline = parsed.children[0].children ?? [];
    return transformInlineList(inline);
  }

  // Prevent leading list/heading/quote markers (e.g. `<summary>1. 核查依据</summary>`)
  // from turning into block elements inside `<summary>`.
  const singleLine = trimmed.replace(/\s*\r?\n\s*/g, ' ');
  const guarded = parser.parse(INLINE_SENTINEL + singleLine);
  const para = guarded.children?.[0];
  if (para?.type === 'paragraph' && Array.isArray(para.children)) {
    return transformInlineList(stripSentinelPrefix(para.children));
  }
  return [{ type: 'text', value: trimmed }];
}

function parseBlockFragment(
  parser: RemarkParserLike | undefined,
  text: string,
  depth: number,
): SafeHtmlMdastNode[] {
  const cleaned = text.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
  if (!cleaned.trim()) return [];
  if (!parser?.parse || depth >= MAX_PARSE_DEPTH) {
    return [{ type: 'paragraph', children: [{ type: 'text', value: cleaned }] }];
  }
  const subTree = parser.parse(cleaned);
  transformBlockContainer(subTree, parser, depth + 1);
  return subTree.children ?? [];
}

function transformInlineList(children: SafeHtmlMdastNode[]): SafeHtmlMdastNode[] {
  const stack: InlineFrame[] = [];
  const output: SafeHtmlMdastNode[] = [];
  const target = () => (stack.length ? stack[stack.length - 1].children : output);

  for (const child of children) {
    if (child.type === 'html' && typeof child.value === 'string') {
      const trimmed = child.value.trim();
      if (BR_TAG_RE.test(trimmed)) {
        target().push({ type: 'break' });
        continue;
      }
      const openMatch = OPEN_INLINE_RE.exec(trimmed);
      if (openMatch) {
        stack.push({ tag: openMatch[1].toLowerCase(), raw: child.value, children: [] });
        continue;
      }
      const closeMatch = CLOSE_INLINE_RE.exec(trimmed);
      if (closeMatch) {
        const tag = closeMatch[1].toLowerCase();
        let matchIdx = -1;
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].tag === tag) {
            matchIdx = i;
            break;
          }
        }
        if (matchIdx >= 0) {
          // Unwind any unclosed inner inline tags back into the matched frame as literal HTML.
          const unclosed: InlineFrame[] = [];
          while (stack.length - 1 > matchIdx) {
            unclosed.push(stack.pop()!);
          }
          const matched = stack.pop()!;
          for (let i = unclosed.length - 1; i >= 0; i--) {
            matched.children.push(
              { type: 'html', value: unclosed[i].raw },
              ...unclosed[i].children,
            );
          }
          target().push({
            type: 'safeHtmlInline',
            data: { hName: matched.tag, hProperties: {} },
            children: matched.children,
          });
          continue;
        }
      }
      target().push(child);
      continue;
    }

    if (Array.isArray(child.children) && !SKIP_INLINE_CONTAINERS.has(child.type)) {
      child.children = transformInlineList(child.children);
    }
    target().push(child);
  }

  // Roll back any unclosed inline tags so they stay verbatim literal text.
  for (const frame of stack) {
    output.push({ type: 'html', value: frame.raw }, ...frame.children);
  }
  return output;
}

function rollbackSummary(frame: DetailsFrame, parser: RemarkParserLike | undefined, depth: number) {
  if (!frame.inSummary) return;
  frame.nodes.push({ type: 'html', value: frame.summaryRawOpener });
  for (const part of frame.summaryParts) {
    if (part.kind === 'node') {
      frame.nodes.push(part.node);
    } else {
      frame.nodes.push(...parseBlockFragment(parser, part.text, depth));
    }
  }
  frame.inSummary = false;
  frame.summaryRawOpener = '';
  frame.summaryParts = [];
}

function finalizeSummary(frame: DetailsFrame, parser: RemarkParserLike | undefined, depth: number) {
  const inlineChildren: SafeHtmlMdastNode[] = [];
  for (const part of frame.summaryParts) {
    if (part.kind === 'text') {
      inlineChildren.push(...parseInlineMarkdown(parser, part.text, depth));
    } else if (part.node.type === 'paragraph' && Array.isArray(part.node.children)) {
      inlineChildren.push(...transformInlineList(part.node.children));
    } else {
      inlineChildren.push(part.node);
    }
  }
  frame.nodes.push({
    type: 'safeHtmlSummary',
    data: { hName: 'summary', hProperties: {} },
    children: inlineChildren,
  });
  frame.inSummary = false;
  frame.hasSummary = true;
  frame.summaryRawOpener = '';
  frame.summaryParts = [];
}

function buildDetailsNode(frame: DetailsFrame): SafeHtmlMdastNode {
  return {
    type: 'safeHtmlDetails',
    data: {
      hName: 'details',
      hProperties: frame.open
        ? { className: ['markdown-details'], open: true }
        : { className: ['markdown-details'] },
    },
    children: frame.nodes,
  };
}

function consumeTrailingListItemCloseDetails(listNode: SafeHtmlMdastNode): boolean {
  if (listNode.type !== 'list' || !Array.isArray(listNode.children) || !listNode.children.length) {
    return false;
  }
  const lastItem = listNode.children[listNode.children.length - 1];
  if (
    lastItem.type !== 'listItem' ||
    !Array.isArray(lastItem.children) ||
    !lastItem.children.length
  ) {
    return false;
  }
  const lastChild = lastItem.children[lastItem.children.length - 1];
  if (
    lastChild.type === 'html' &&
    typeof lastChild.value === 'string' &&
    FULL_CLOSE_DETAILS_RE.test(lastChild.value)
  ) {
    lastItem.children.pop();
    return true;
  }
  return false;
}

function transformDescendantNode(
  node: SafeHtmlMdastNode,
  parser: RemarkParserLike | undefined,
  depth: number,
) {
  if (!Array.isArray(node.children)) return;
  if (BLOCK_CONTAINERS.has(node.type)) {
    transformBlockContainer(node, parser, depth);
    return;
  }
  if (node.type === 'list' || node.type === 'table' || node.type === 'tableRow') {
    for (const child of node.children) {
      transformDescendantNode(child, parser, depth);
    }
    return;
  }
  if (!SKIP_INLINE_CONTAINERS.has(node.type)) {
    node.children = transformInlineList(node.children);
  }
}

function transformBlockContainer(
  container: SafeHtmlMdastNode,
  parser: RemarkParserLike | undefined,
  depth: number,
) {
  if (!Array.isArray(container.children) || !container.children.length) return;

  const stack: DetailsFrame[] = [];
  const output: SafeHtmlMdastNode[] = [];

  const pushBlock = (node: SafeHtmlMdastNode) => {
    const top = stack[stack.length - 1];
    if (top) {
      if (top.inSummary) {
        top.summaryParts.push({ kind: 'node', node });
      } else {
        top.nodes.push(node);
      }
    } else {
      output.push(node);
    }
  };

  const closeTopDetails = () => {
    const frame = stack.pop();
    if (!frame) return;
    if (frame.inSummary) rollbackSummary(frame, parser, depth);
    pushBlock(buildDetailsNode(frame));
  };

  for (const child of container.children) {
    if (child.type === 'html' && typeof child.value === 'string') {
      const tokens = tokenizeDetailsHtmlBlock(child.value);
      if (tokens) {
        const canPreserveOriginal =
          tokens.length > 0 &&
          tokens[0].kind === 'openDetails' &&
          tokens.filter((t) => t.kind === 'openDetails').length === 1 &&
          !tokens.some((t) => t.kind === 'closeDetails');
        let openedPreserveFrame: DetailsFrame | null = null;
        for (const token of tokens) {
          const top = stack[stack.length - 1];
          if (token.kind === 'openDetails') {
            if (top?.inSummary) rollbackSummary(top, parser, depth);
            const frame: DetailsFrame = {
              open: token.open,
              rawOpener: token.raw,
              openerOriginal: canPreserveOriginal ? child : null,
              openerNodeCount: 0,
              openerSummaryPartCount: 0,
              nodes: [],
              hasSummary: false,
              inSummary: false,
              summaryRawOpener: '',
              summaryParts: [],
            };
            stack.push(frame);
            if (canPreserveOriginal) openedPreserveFrame = frame;
          } else if (token.kind === 'openSummary') {
            if (top && !top.hasSummary && !top.inSummary) {
              top.inSummary = true;
              top.summaryRawOpener = token.raw;
              top.summaryParts = [];
            } else {
              pushBlock({ type: 'html', value: token.raw });
            }
          } else if (token.kind === 'closeSummary') {
            if (top?.inSummary) {
              finalizeSummary(top, parser, depth);
            } else {
              pushBlock({ type: 'html', value: token.raw });
            }
          } else if (token.kind === 'closeDetails') {
            if (stack.length > 0) {
              closeTopDetails();
            } else {
              pushBlock({ type: 'html', value: token.raw });
            }
          } else if (token.kind === 'fragment') {
            if (top?.inSummary) {
              top.summaryParts.push({ kind: 'text', text: token.text });
            } else {
              for (const block of parseBlockFragment(parser, token.text, depth)) {
                pushBlock(block);
              }
            }
          }
        }
        if (openedPreserveFrame) {
          openedPreserveFrame.openerNodeCount = openedPreserveFrame.nodes.length;
          openedPreserveFrame.openerSummaryPartCount = openedPreserveFrame.summaryParts.length;
        }
        continue;
      }
    }

    transformDescendantNode(child, parser, depth);

    // Handle indented `</details>` absorbed into the last `listItem` of a list inside an open `<details>`.
    if (
      stack.length > 0 &&
      !stack[stack.length - 1].inSummary &&
      consumeTrailingListItemCloseDetails(child)
    ) {
      pushBlock(child);
      closeTopDetails();
      continue;
    }

    pushBlock(child);
  }

  // Resolve any unclosed `<details>` frames at the end of the container:
  // - If a `<summary>` was already completed (typical during streaming or truncated output),
  //   emit a clean `<details>` element so the disclosure stays stable instead of flashing raw tags.
  // - Otherwise roll back to verbatim literal HTML so a lone `<details>` never swallows the message.
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const parentNodes = stack.length > 0 ? stack[stack.length - 1].nodes : output;
    if (frame.hasSummary && !frame.inSummary) {
      parentNodes.push(buildDetailsNode(frame));
    } else if (frame.openerOriginal) {
      const trailingSummaryNodes: SafeHtmlMdastNode[] = [];
      if (frame.inSummary) {
        for (const part of frame.summaryParts.slice(frame.openerSummaryPartCount)) {
          if (part.kind === 'node') trailingSummaryNodes.push(part.node);
          else trailingSummaryNodes.push(...parseBlockFragment(parser, part.text, depth));
        }
      }
      parentNodes.push(
        frame.openerOriginal,
        ...frame.nodes.slice(frame.openerNodeCount),
        ...trailingSummaryNodes,
      );
    } else {
      if (frame.inSummary) rollbackSummary(frame, parser, depth);
      parentNodes.push({ type: 'html', value: frame.rawOpener }, ...frame.nodes);
    }
  }

  container.children = output;
}

/**
 * Remark plugin that safely upgrades an explicit allowlist of raw HTML tags
 * (`<details>`, `<summary>`, `<br>`, and simple inline text formatting tags)
 * into structured HAST elements while keeping unknown, generic (`Array<string>`),
 * and unsafe (`<script>`, `<img onerror=...>`, etc.) markup as escaped literal text.
 */
export function remarkSafeHtml(this: RemarkParserLike | undefined) {
  const parser = this;
  return (tree: SafeHtmlMdastNode) => {
    transformBlockContainer(tree, parser, 0);
  };
}
