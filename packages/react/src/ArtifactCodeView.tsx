import { useEffect, useMemo, useRef, useState } from 'react';
import type { HLJSApi } from 'highlight.js';

const languageFallbackMap: Readonly<Record<string, string>> = {
  tsx: 'typescript',
  jsx: 'javascript',
  vue: 'xml',
  svelte: 'xml',
  jsonc: 'json',
  toml: 'ini',
  html: 'xml',
  htm: 'xml',
  sh: 'bash',
  zsh: 'bash',
};

function resolveHljsLanguage(engine: HLJSApi, language?: string): string | undefined {
  if (!language) return undefined;
  const lower = language.toLowerCase();
  if (engine.getLanguage(lower)) return lower;
  const fallback = languageFallbackMap[lower];
  if (fallback && engine.getLanguage(fallback)) return fallback;
  return undefined;
}

/**
 * Split syntax-highlighted HTML by newline while closing and reopening active `<span>` tags
 * on every line so multi-line tokens (comments, template strings) produce valid per-line DOM.
 */
function splitHighlightedHtmlByLine(html: string): string[] {
  const rawLines = html.split('\n');
  const openTags: string[] = [];
  const tagPattern = /<\/?span(?:\s+[^>]*)?>/gi;
  return rawLines.map((line) => {
    const prefix = openTags.join('');
    tagPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tagPattern.exec(line)) !== null) {
      const token = match[0];
      if (token.startsWith('</')) {
        openTags.pop();
      } else {
        openTags.push(token);
      }
    }
    const suffix = '</span>'.repeat(openTags.length);
    return prefix + line + suffix;
  });
}

export function ArtifactCodeView({
  content,
  language,
  startLine,
  endLine,
  artifactKey,
}: {
  content: string;
  language?: string;
  startLine?: number;
  endLine?: number;
  artifactKey: string;
}) {
  const [engine, setEngine] = useState<HLJSApi>();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!language || engine) return;
    let active = true;
    void import('highlight.js/lib/common')
      .then(({ default: hljs }) => {
        if (active) setEngine(hljs);
      })
      .catch(() => {
        /* Plain code remains readable if syntax highlighter fails to load. */
      });
    return () => {
      active = false;
    };
  }, [language, engine]);

  const normalized = useMemo(() => content.replace(/\r\n/g, '\n'), [content]);
  const plainLines = useMemo(() => normalized.split('\n'), [normalized]);

  const highlightedLines = useMemo(() => {
    if (!engine) return undefined;
    const resolved = resolveHljsLanguage(engine, language);
    if (!resolved) return undefined;
    try {
      // highlight.js escapes all source characters before emitting its own <span> tokens.
      const html = engine.highlight(normalized, { language: resolved, ignoreIllegals: true }).value;
      return splitHighlightedHtmlByLine(html);
    } catch {
      return undefined;
    }
  }, [engine, language, normalized]);

  const highlightStart = startLine && startLine >= 1 ? startLine : undefined;
  const highlightEnd =
    highlightStart !== undefined
      ? Math.max(highlightStart, endLine && endLine >= 1 ? endLine : highlightStart)
      : undefined;

  useEffect(() => {
    if (!highlightStart || !containerRef.current) return;
    const target = containerRef.current.querySelector<HTMLElement>(
      `[data-line="${highlightStart}"]`,
    );
    if (!target) return;
    const raf = requestAnimationFrame(() => {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => cancelAnimationFrame(raf);
  }, [highlightStart, highlightEnd, artifactKey, plainLines.length]);

  return (
    <div
      ref={containerRef}
      className="pier-artifact-code"
      data-testid="artifact-code-view"
      data-language={language || 'text'}
    >
      <div className="pier-code-lines" role="region" aria-label={language || 'code'}>
        {plainLines.map((line, idx) => {
          const lineNo = idx + 1;
          const isHighlighted =
            highlightStart !== undefined &&
            highlightEnd !== undefined &&
            lineNo >= highlightStart &&
            lineNo <= highlightEnd;
          const htmlLine = highlightedLines?.[idx];
          return (
            <div
              key={lineNo}
              className={'pier-code-line' + (isHighlighted ? ' is-highlighted' : '')}
              data-line={lineNo}
              data-highlighted={isHighlighted ? 'true' : undefined}
            >
              <span className="pier-code-ln" aria-hidden="true">
                {lineNo}
              </span>
              {htmlLine !== undefined ? (
                <code
                  className="pier-code-text hljs"
                  dangerouslySetInnerHTML={{ __html: htmlLine || ' ' }}
                />
              ) : (
                <code className="pier-code-text">{line || ' '}</code>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
