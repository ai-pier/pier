import type { ArchViewId } from './arch-types.ts';
import { isArchViewId } from './ArchitectureInteractive.tsx';
import {
  docBySlug,
  resolveDocSlugAlias,
  sanitizeImagesBaseUrl,
  type DocNavItem,
  type DocSlug,
} from './catalog.ts';

export interface RouteState {
  page: 'home' | 'docs' | 'architecture';
  slug: DocSlug;
  archTab: ArchViewId;
  anchor?: string;
}

export function hasDocsOverlayMeta(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.querySelector<HTMLMetaElement>('meta[name="pier-docs-overlay"]')?.content === '1'
  );
}

export function readImagesBaseMeta(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  return sanitizeImagesBaseUrl(
    document.querySelector<HTMLMetaElement>('meta[name="pier-images-base"]')?.content,
  );
}

export function parseHashRoute(
  knownDocs: ReadonlyMap<DocSlug, DocNavItem> = docBySlug,
  allowPendingSlug = false,
  hiddenDocSlugs?: readonly DocSlug[],
): RouteState {
  const raw = location.hash.replace(/^#/, '');
  if (!raw || raw === 'home' || raw === '/') {
    return { page: 'home', slug: 'quick-start', archTab: 'layers' };
  }
  const archMatch = /^architecture(?:\/([a-z0-9-]+))?$/i.exec(raw);
  if (archMatch) {
    const candidate = archMatch[1]?.toLowerCase();
    return {
      page: 'architecture',
      slug: 'architecture',
      archTab: isArchViewId(candidate) ? candidate : 'layers',
    };
  }
  const match = /^docs\/([a-z0-9-]+)(?:#(.+))?$/i.exec(raw);
  if (match) {
    const rawSlug = match[1].toLowerCase() as DocSlug;
    const resolvedSlug = allowPendingSlug ? rawSlug : resolveDocSlugAlias(rawSlug, knownDocs);
    if (knownDocs.has(resolvedSlug) || allowPendingSlug) {
      return { page: 'docs', slug: resolvedSlug, archTab: 'layers', anchor: match[2] };
    }
    if (hiddenDocSlugs?.includes(rawSlug)) {
      const firstVisibleSlug = knownDocs.keys().next().value as DocSlug | undefined;
      if (firstVisibleSlug) {
        return { page: 'docs', slug: firstVisibleSlug, archTab: 'layers' };
      }
    }
  }
  return { page: 'home', slug: 'quick-start', archTab: 'layers' };
}
