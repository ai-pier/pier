import { memo, useMemo, useRef, type MouseEvent, type ReactNode } from 'react';

export interface LineRange {
  start: number;
  end: number;
}

interface Token {
  type: 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'key';
  text: string;
}

const keywordsByLang: Readonly<Record<string, ReadonlySet<string>>> = {
  js: new Set([
    'async',
    'await',
    'break',
    'case',
    'catch',
    'class',
    'const',
    'continue',
    'default',
    'delete',
    'else',
    'enum',
    'export',
    'extends',
    'false',
    'finally',
    'for',
    'from',
    'function',
    'if',
    'implements',
    'import',
    'in',
    'instanceof',
    'interface',
    'let',
    'new',
    'null',
    'of',
    'private',
    'protected',
    'public',
    'readonly',
    'return',
    'static',
    'super',
    'switch',
    'this',
    'throw',
    'true',
    'try',
    'type',
    'typeof',
    'undefined',
    'var',
    'void',
    'while',
    'yield',
  ]),
  py: new Set([
    'and',
    'as',
    'assert',
    'async',
    'await',
    'break',
    'class',
    'continue',
    'def',
    'del',
    'elif',
    'else',
    'except',
    'False',
    'finally',
    'for',
    'from',
    'if',
    'import',
    'in',
    'is',
    'lambda',
    'None',
    'not',
    'or',
    'pass',
    'raise',
    'return',
    'True',
    'try',
    'while',
    'with',
    'yield',
  ]),
  go: new Set([
    'break',
    'case',
    'chan',
    'const',
    'continue',
    'default',
    'defer',
    'else',
    'false',
    'for',
    'func',
    'go',
    'if',
    'import',
    'interface',
    'map',
    'nil',
    'package',
    'range',
    'return',
    'select',
    'struct',
    'switch',
    'true',
    'type',
    'var',
  ]),
  rust: new Set([
    'as',
    'async',
    'await',
    'break',
    'const',
    'continue',
    'crate',
    'else',
    'enum',
    'extern',
    'false',
    'fn',
    'for',
    'if',
    'impl',
    'in',
    'let',
    'loop',
    'match',
    'mod',
    'move',
    'mut',
    'pub',
    'ref',
    'return',
    'self',
    'Self',
    'static',
    'struct',
    'super',
    'trait',
    'true',
    'type',
    'unsafe',
    'use',
    'where',
    'while',
  ]),
  bash: new Set([
    'case',
    'do',
    'done',
    'elif',
    'else',
    'esac',
    'export',
    'fi',
    'for',
    'function',
    'if',
    'in',
    'local',
    'return',
    'set',
    'then',
    'until',
    'while',
  ]),
};

function resolveKeywordGroup(language: string): ReadonlySet<string> | undefined {
  switch (language) {
    case 'typescript':
    case 'tsx':
    case 'javascript':
    case 'jsx':
    case 'java':
    case 'csharp':
    case 'swift':
    case 'kotlin':
    case 'c':
    case 'cpp':
      return keywordsByLang.js;
    case 'python':
      return keywordsByLang.py;
    case 'go':
      return keywordsByLang.go;
    case 'rust':
      return keywordsByLang.rust;
    case 'bash':
      return keywordsByLang.bash;
    default:
      return undefined;
  }
}

function usesHashComments(language: string): boolean {
  return (
    language === 'python' ||
    language === 'bash' ||
    language === 'yaml' ||
    language === 'toml' ||
    language === 'ruby' ||
    language === 'dockerfile' ||
    language === 'makefile' ||
    language === 'dotenv'
  );
}

function tokenizeLine(line: string, language: string): Token[] {
  if (!line || language === 'plaintext') {
    return [{ type: 'plain', text: line }];
  }

  if (language === 'json') {
    const tokens: Token[] = [];
    const regex =
      /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(line)) !== null) {
      if (match.index > last) {
        tokens.push({ type: 'plain', text: line.slice(last, match.index) });
      }
      if (match[1] !== undefined) {
        tokens.push({ type: match[2] ? 'key' : 'string', text: match[1] });
        if (match[2]) tokens.push({ type: 'plain', text: match[2] });
      } else if (match[3] !== undefined) {
        tokens.push({ type: 'keyword', text: match[3] });
      } else {
        tokens.push({ type: 'number', text: match[0] });
      }
      last = regex.lastIndex;
    }
    if (last < line.length) tokens.push({ type: 'plain', text: line.slice(last) });
    return tokens;
  }

  const keywords = resolveKeywordGroup(language);
  const hashComment = usesHashComments(language);
  const slashComment = !hashComment && language !== 'yaml' && language !== 'toml';
  const tokens: Token[] = [];
  let i = 0;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ type: 'plain', text: line.slice(plainStart, end) });
    }
  };

  while (i < line.length) {
    const ch = line[i];

    // Single-line comment
    if ((slashComment && ch === '/' && line[i + 1] === '/') || (hashComment && ch === '#')) {
      flushPlain(i);
      tokens.push({ type: 'comment', text: line.slice(i) });
      return tokens;
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === '`') {
      flushPlain(i);
      const quote = ch;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ type: 'string', text: line.slice(i, j) });
      i = j;
      plainStart = i;
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9' && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxXoObB._]/.test(line[j])) j++;
      flushPlain(i);
      tokens.push({ type: 'number', text: line.slice(i, j) });
      i = j;
      plainStart = i;
      continue;
    }

    // Identifiers & keywords
    if (keywords && /[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j++;
      const word = line.slice(i, j);
      if (keywords.has(word)) {
        flushPlain(i);
        tokens.push({ type: 'keyword', text: word });
        plainStart = j;
      }
      i = j;
      continue;
    }

    i++;
  }

  flushPlain(line.length);
  return tokens.length ? tokens : [{ type: 'plain', text: line }];
}

function findLineNumberFromNode(node: Node | null): number | undefined {
  let cursor: Node | null = node;
  while (cursor) {
    if (cursor instanceof HTMLElement && cursor.dataset.line) {
      const num = Number.parseInt(cursor.dataset.line, 10);
      if (Number.isFinite(num) && num >= 1) return num;
    }
    cursor = cursor.parentNode;
  }
  return undefined;
}

export interface CodeViewerProps {
  content: string;
  language: string;
  selectedRange: LineRange | null;
  onSelectRange(range: LineRange | null): void;
  locale: 'zh' | 'en';
}

export const CodeViewer = memo(function CodeViewer({
  content,
  language,
  selectedRange,
  onSelectRange,
  locale,
}: CodeViewerProps) {
  const anchorRef = useRef<number | null>(null);
  const lines = useMemo(() => (content === '' ? [''] : content.split(/\r?\n/)), [content]);
  const isEn = locale === 'en';

  const handleLineClick = (lineNumber: number, event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (event.shiftKey && anchorRef.current !== null) {
      const start = Math.min(anchorRef.current, lineNumber);
      const end = Math.max(anchorRef.current, lineNumber);
      onSelectRange({ start, end });
      return;
    }
    if (selectedRange && selectedRange.start === lineNumber && selectedRange.end === lineNumber) {
      anchorRef.current = null;
      onSelectRange(null);
      return;
    }
    anchorRef.current = lineNumber;
    onSelectRange({ start: lineNumber, end: lineNumber });
  };

  const handleMouseUp = () => {
    if (typeof window === 'undefined') return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim()) return;
    const a = findLineNumberFromNode(selection.anchorNode);
    const b = findLineNumberFromNode(selection.focusNode);
    if (a !== undefined && b !== undefined) {
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      anchorRef.current = start;
      onSelectRange({ start, end });
    }
  };

  return (
    <div className="pf-code-scroll" data-testid="files-code-viewer" onMouseUp={handleMouseUp}>
      <div className="pf-code-table" role="region" aria-label={isEn ? 'File contents' : '文件内容'}>
        {lines.map((line, index) => {
          const lineNumber = index + 1;
          const isSelected =
            selectedRange !== null &&
            lineNumber >= selectedRange.start &&
            lineNumber <= selectedRange.end;
          const tokens = tokenizeLine(line, language);
          return (
            <div
              key={lineNumber}
              className={`pf-code-row${isSelected ? ' is-selected' : ''}`}
              data-line={lineNumber}
            >
              <button
                type="button"
                className="pf-line-num"
                data-line={lineNumber}
                data-testid={`files-line-num-${lineNumber}`}
                aria-pressed={isSelected}
                title={
                  isEn
                    ? `Select line ${lineNumber} (Shift+Click for range)`
                    : `选中第 ${lineNumber} 行（按住 Shift 点选区间）`
                }
                onClick={(e) => handleLineClick(lineNumber, e)}
              >
                {lineNumber}
              </button>
              <div className="pf-line-text" data-line={lineNumber}>
                {tokens.length === 1 && tokens[0].text === ''
                  ? '\u00A0'
                  : tokens.map((tok, tokIdx) =>
                      tok.type === 'plain' ? (
                        <span key={tokIdx}>{tok.text}</span>
                      ) : (
                        <span key={tokIdx} className={`pf-tok-${tok.type}`}>
                          {tok.text}
                        </span>
                      ),
                    )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(
        <code key={key++} className="pf-md-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (match[2] && match[3]) {
      nodes.push(
        <a
          key={key++}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className="pf-md-link"
        >
          {match[2]}
        </a>,
      );
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

export const MarkdownViewer = memo(function MarkdownViewer({ content }: { content: string }) {
  const blocks = useMemo(() => {
    const lines = content.split(/\r?\n/);
    const out: ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block
      const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(line.trim());
      if (fenceMatch) {
        const fence = fenceMatch[1];
        const lang = fenceMatch[2].trim();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) {
          codeLines.push(lines[i]);
          i++;
        }
        i++;
        out.push(
          <pre key={key++} className="pf-md-pre" data-lang={lang || undefined}>
            <code>{codeLines.join('\n')}</code>
          </pre>,
        );
        continue;
      }

      // Heading
      const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const headingContent = renderInlineMarkdown(headingMatch[2]);
        if (level === 1) out.push(<h1 key={key++}>{headingContent}</h1>);
        else if (level === 2) out.push(<h2 key={key++}>{headingContent}</h2>);
        else if (level === 3) out.push(<h3 key={key++}>{headingContent}</h3>);
        else out.push(<h4 key={key++}>{headingContent}</h4>);
        i++;
        continue;
      }

      // Horizontal rule
      if (/^([-*_])\1{2,}$/.test(line.trim())) {
        out.push(<hr key={key++} />);
        i++;
        continue;
      }

      // Blockquote
      if (/^>\s?/.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        out.push(<blockquote key={key++}>{renderInlineMarkdown(quoteLines.join(' '))}</blockquote>);
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: ReactNode[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(
            <li key={items.length}>
              {renderInlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, ''))}
            </li>,
          );
          i++;
        }
        out.push(<ul key={key++}>{items}</ul>);
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: ReactNode[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(
            <li key={items.length}>
              {renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ''))}
            </li>,
          );
          i++;
        }
        out.push(<ol key={key++}>{items}</ol>);
        continue;
      }

      // Paragraph
      const paraLines: string[] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4}\s+|`{3,}|~{3,}|>\s?|\s*[-*+]\s+|\s*\d+\.\s+)/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      out.push(<p key={key++}>{renderInlineMarkdown(paraLines.join(' '))}</p>);
    }

    return out;
  }, [content]);

  return (
    <div className="pf-md-scroll" data-testid="files-markdown-viewer">
      <article className="pf-md-article">{blocks}</article>
    </div>
  );
});
