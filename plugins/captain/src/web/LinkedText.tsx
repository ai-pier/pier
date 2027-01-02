import { Fragment, useMemo } from 'react';
import { cleanMarkdownPreservingLinks, parseSafeRichTextSegments } from '../markdown-text.ts';

export interface LinkedTextProps {
  text: string;
}

/**
 * Renders decision-card prose with safe external `https://` / `http://` links.
 * Any unsafe protocol (`javascript:`, `data:`, `vbscript:`) is stripped to inert plain text.
 */
export function LinkedText({ text }: LinkedTextProps) {
  const segments = useMemo(
    () => parseSafeRichTextSegments(cleanMarkdownPreservingLinks(text)),
    [text],
  );

  return (
    <>
      {segments.map((seg, idx) =>
        seg.kind === 'link' ? (
          <a
            key={idx}
            className="pier-cap-inline-link"
            href={seg.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => event.stopPropagation()}
          >
            {seg.label}
          </a>
        ) : (
          <Fragment key={idx}>{seg.text}</Fragment>
        ),
      )}
    </>
  );
}
