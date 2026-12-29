import type { ReactNode } from 'react';
import type { UiLocale } from '../i18n.tsx';
import type { DocNavItem, DocSlug } from './catalog.ts';
import { resolveDocActionTarget } from './docs-route-utils.ts';

/**
 * Renders either an internal doc navigation button (when target slug is visible
 * in `visibleDocBySlug`) or a canonical external GitHub link (when a built-in doc
 * is hidden by an overlay), avoiding broken jumps to fallback pages.
 */
export function DocActionLink({
  slug,
  locale,
  visibleDocBySlug,
  onNavigateDoc,
  className,
  testId,
  children,
  externalChildren,
}: {
  slug: DocSlug;
  locale: UiLocale;
  visibleDocBySlug?: ReadonlyMap<DocSlug, DocNavItem>;
  onNavigateDoc: (slug: DocSlug) => void;
  className?: string;
  testId?: string;
  children: ReactNode;
  externalChildren?: ReactNode;
}) {
  const target = resolveDocActionTarget(slug, locale, visibleDocBySlug);
  if (target.kind === 'doc') {
    return (
      <button
        type="button"
        className={className}
        data-testid={testId}
        onClick={() => onNavigateDoc(target.slug)}
      >
        {children}
      </button>
    );
  }
  if (target.kind === 'external') {
    return (
      <a
        href={target.href}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
        data-testid={testId}
      >
        {externalChildren ?? children}
      </a>
    );
  }
  return null;
}
