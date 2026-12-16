import { useState, type ReactNode } from 'react';
import { appBase } from '../environment.ts';
import type { UiLocale } from '../i18n.tsx';
import { Icon } from '../Icon.tsx';
import type { ThemeMode } from '../orchestration.ts';
import { mdFilenameToSlug, type DocSlug } from './catalog.ts';
import { MermaidBlock } from './MermaidBlock.tsx';

export interface TocHeading {
  id: string;
  level: 2 | 3;
  text: string;
}

export function slugifyHeading(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[`*_~[\]()<>]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  );
}

export function extractToc(markdown: string): TocHeading[] {
  const headings: TocHeading[] = [];
  const counts = new Map<string, number>();
  let inCode = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const match = /^(#{2,3})\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const level = match[1].length as 2 | 3;
    const text = match[2]
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    const base = slugifyHeading(text);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    headings.push({ id: seen ? `${base}-${seen}` : base, level, text });
  }
  return headings;
}

function CopyCodeBlock({ code, lang, locale }: { code: string; lang: string; locale: UiLocale }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="docs-code-wrap">
      <div className="docs-code-head">
        <span>{lang || 'text'}</span>
        <button
          type="button"
          className="docs-copy-btn"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            });
          }}
        >
          <Icon name={copied ? 'check' : 'copy'} size={12} />
          <span>
            {copied ? (locale === 'en' ? 'Copied' : '已复制') : locale === 'en' ? 'Copy' : '复制'}
          </span>
        </button>
      </div>
      <pre className="docs-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function resolveHref(
  rawHref: string,
  onNavigateDoc: (slug: DocSlug, hash?: string) => void,
): { href: string; external: boolean; onClick?: (e: React.MouseEvent) => void } {
  const href = rawHref.trim();
  if (/^https?:\/\//i.test(href)) {
    return { href, external: true };
  }
  if (href.startsWith('#')) {
    return {
      href,
      external: false,
      onClick: (e) => {
        e.preventDefault();
        const target = document.getElementById(href.slice(1));
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    };
  }
  const [pathPart, hashPart] = href.split('#');
  const filename = pathPart.split('/').pop() ?? '';
  const mapped = mdFilenameToSlug[filename];
  if (mapped) {
    return {
      href: `#docs/${mapped}${hashPart ? `#${hashPart}` : ''}`,
      external: false,
      onClick: (e) => {
        e.preventDefault();
        onNavigateDoc(mapped, hashPart);
      },
    };
  }
  const cleanRel = pathPart.replace(/^(?:\.\.\/)+/, '').replace(/^\.\//, '');
  return {
    href: `https://github.com/ai-pier/pier/blob/main/${cleanRel}${hashPart ? `#${hashPart}` : ''}`,
    external: true,
  };
}

function renderInline(
  text: string,
  onNavigateDoc: (slug: DocSlug, hash?: string) => void,
  keyPrefix = 'in',
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern =
    /(`[^`]+`|!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*|(?<![\p{L}\p{N}_])_((?:[^_\n]|(?<=[\p{L}\p{N}])_(?=[\p{L}\p{N}]))+)_(?![\p{L}\p{N}_]))/gu;
  let last = 0;
  let idx = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;
    if (token.startsWith('`')) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('![')) {
      const alt = match[2];
      const rawSrc = match[3];
      const imgFile = rawSrc.split('/').pop() ?? '';
      const src = /^https?:\/\//i.test(rawSrc) ? rawSrc : `${appBase()}images/${imgFile}`;
      nodes.push(<img key={key} src={src} alt={alt} className="docs-inline-img" />);
    } else if (token.startsWith('[')) {
      const label = match[4];
      const target = resolveHref(match[5], onNavigateDoc);
      nodes.push(
        <a
          key={key}
          href={target.href}
          target={target.external ? '_blank' : undefined}
          rel={target.external ? 'noopener noreferrer' : undefined}
          onClick={target.onClick}
        >
          {renderInline(label, onNavigateDoc, `${key}-l`)}
        </a>,
      );
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{renderInline(match[6], onNavigateDoc, `${key}-b`)}</strong>);
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key}>{renderInline(match[7], onNavigateDoc, `${key}-i`)}</em>);
    } else if (token.startsWith('_')) {
      nodes.push(<em key={key}>{renderInline(match[8], onNavigateDoc, `${key}-u`)}</em>);
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode && trimmed[i - 1] !== '\\') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

export function MarkdownView({
  markdown,
  locale,
  theme = 'light',
  onNavigateDoc,
}: {
  markdown: string;
  locale: UiLocale;
  theme?: ThemeMode;
  onNavigateDoc(slug: DocSlug, hash?: string): void;
}) {
  const lines = markdown.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  const headingCounts = new Map<string, number>();
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // Skip top language/breadcrumb bar line present in repo markdown files
    if (
      i <= 4 &&
      (/^\*\*English\*\*\s*·/.test(line.trim()) ||
        /^\[English\]\([^)]+\)\s*·\s*\*\*简体中文\*\*/.test(line.trim()) ||
        /^\[English Home\]/.test(line.trim()))
    ) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^\s*```([\w-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // consume closing ```
      const codeText = codeLines.join('\n');
      if (lang.toLowerCase() === 'mermaid') {
        blocks.push(
          <MermaidBlock key={`mermaid-${i}`} code={codeText} theme={theme} locale={locale} />,
        );
      } else {
        blocks.push(
          <CopyCodeBlock key={`code-${i}`} code={codeText} lang={lang} locale={locale} />,
        );
      }
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${i}`} />);
      i++;
      continue;
    }

    // Headings
    const heading = /^(#{1,4})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const rawText = heading[2];
      const plain = rawText.replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
      const base = slugifyHeading(plain);
      const seen = headingCounts.get(base) ?? 0;
      headingCounts.set(base, seen + 1);
      const id = seen ? `${base}-${seen}` : base;
      const children = renderInline(rawText, onNavigateDoc, `h-${i}`);
      if (level === 1)
        blocks.push(
          <h1 key={`h-${i}`} id={id}>
            {children}
          </h1>,
        );
      else if (level === 2)
        blocks.push(
          <h2 key={`h-${i}`} id={id}>
            {children}
          </h2>,
        );
      else if (level === 3)
        blocks.push(
          <h3 key={`h-${i}`} id={id}>
            {children}
          </h3>,
        );
      else
        blocks.push(
          <h4 key={`h-${i}`} id={id}>
            {children}
          </h4>,
        );
      i++;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div className="docs-table-wrap" key={`tbl-${i}`}>
          <table>
            <thead>
              <tr>
                {headers.map((cell, ci) => (
                  <th key={ci}>{renderInline(cell, onNavigateDoc, `th-${i}-${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>
                      {renderInline(row[ci] ?? '', onNavigateDoc, `td-${i}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const paragraphs = quoteLines.join('\n').split(/\n\s*\n/);
      blocks.push(
        <blockquote key={`bq-${i}`}>
          {paragraphs.map((p, pi) => (
            <p key={pi}>{renderInline(p.replace(/\n/g, ' '), onNavigateDoc, `bq-${i}-${pi}`)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered or ordered list
    const ulMatch = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    const olMatch = /^(\s*)\d+\.\s+(.+)$/.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        const m = ordered ? /^\s*\d+\.\s+(.+)$/.exec(cur) : /^\s*[-*+]\s+(.+)$/.exec(cur);
        if (m) {
          items.push(m[1]);
          i++;
        } else if (/^\s{2,}\S/.test(cur) && items.length) {
          items[items.length - 1] += ' ' + cur.trim();
          i++;
        } else {
          break;
        }
      }
      const ListTag = ordered ? 'ol' : 'ul';
      blocks.push(
        <ListTag key={`list-${i}`}>
          {items.map((item, li) => (
            <li key={li}>{renderInline(item, onNavigateDoc, `li-${i}-${li}`)}</li>
          ))}
        </ListTag>,
      );
      continue;
    }

    // Standalone HTML image tag (e.g. <img src="..." alt="..." />)
    const htmlImg = /^<img\s+[^>]*src="([^"]+)"[^>]*alt="([^"]*)"[^>]*\/?>$/.exec(line.trim());
    if (htmlImg) {
      const imgFile = htmlImg[1].split('/').pop() ?? '';
      const src = /^https?:\/\//i.test(htmlImg[1]) ? htmlImg[1] : `${appBase()}images/${imgFile}`;
      blocks.push(<img key={`img-${i}`} src={src} alt={htmlImg[2]} className="docs-inline-img" />);
      i++;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,4}\s|>\s?|[-*+]\s|\d+\.\s|[-*_]{3,}\s*$)/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push(<p key={`p-${i}`}>{renderInline(paraLines.join(' '), onNavigateDoc, `p-${i}`)}</p>);
  }

  return <article className="docs-prose">{blocks}</article>;
}
