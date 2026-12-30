import { memo, useEffect, useRef, useState } from 'react';
import { getCachedHighlight, highlightCodeAsync } from './highlight-worker.ts';

interface HighlightResult {
  key: string;
  html: string;
}

export const HighlightedCode = memo(function HighlightedCode({
  code,
  language,
  settled,
}: {
  code: string;
  language: string;
  settled: boolean;
}) {
  const target = useRef<HTMLElement>(null);
  const revisionRef = useRef(0);
  const requestKey = settled && language ? `${language.toLowerCase()}\0${code}` : '';
  const syncCached = settled && language ? getCachedHighlight(language, code) : undefined;
  const [result, setResult] = useState<HighlightResult | null>(() =>
    syncCached ? { key: requestKey, html: syncCached } : null,
  );

  useEffect(() => {
    if (!language || !settled || !target.current) return;
    const cached = getCachedHighlight(language, code);
    if (cached !== undefined) {
      if (cached) {
        setResult((prev) => (prev?.key === requestKey ? prev : { key: requestKey, html: cached }));
      }
      return;
    }

    const rev = ++revisionRef.current;
    let cancelled = false;

    const runHighlight = () => {
      void highlightCodeAsync(code, language).then(
        (html) => {
          if (cancelled || revisionRef.current !== rev || !html) return;
          setResult({ key: requestKey, html });
        },
        (err: unknown) => {
          if (!cancelled && typeof console !== 'undefined') {
            console.warn(
              `[HighlightedCode] highlight failed for ${language}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      );
    };

    if (typeof IntersectionObserver === 'undefined') {
      runHighlight();
      return () => {
        cancelled = true;
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        observer.disconnect();
        runHighlight();
      },
      { rootMargin: '200px' },
    );
    observer.observe(target.current);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [code, language, settled, requestKey]);

  const activeHtml =
    settled && language ? (syncCached ?? (result?.key === requestKey ? result.html : null)) : null;

  // highlight.js escapes all input in its HTML renderer; only its own syntax spans become markup.
  if (activeHtml) {
    return <code ref={target} className="hljs" dangerouslySetInnerHTML={{ __html: activeHtml }} />;
  }
  return <code ref={target}>{code}</code>;
});
