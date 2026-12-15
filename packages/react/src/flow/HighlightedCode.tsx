import { useEffect, useRef, useState } from 'react';
import type { HLJSApi } from 'highlight.js';

export function HighlightedCode({
  code,
  language,
  settled,
}: {
  code: string;
  language: string;
  settled: boolean;
}) {
  const target = useRef<HTMLElement>(null);
  const [engine, setEngine] = useState<HLJSApi>();
  useEffect(() => {
    if (!language || !settled || engine || !target.current) return;
    let mounted = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        observer.disconnect();
        void import('highlight.js/lib/common')
          .then(({ default: hljs }) => {
            if (mounted) setEngine(hljs);
          })
          .catch(() => {
            /* The original code is readable while coloring is unavailable. */
          });
      },
      { rootMargin: '200px' },
    );
    observer.observe(target.current);
    return () => {
      mounted = false;
      observer.disconnect();
    };
  }, [language, settled, engine]);
  // highlight.js escapes all input in its HTML renderer; only its own syntax spans become markup.
  if (settled && engine?.getLanguage(language)) {
    const html = engine.highlight(code, { language, ignoreIllegals: true }).value;
    return <code ref={target} className="hljs" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  return <code ref={target}>{code}</code>;
}
