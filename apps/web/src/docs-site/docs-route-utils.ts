import type { UiLocale } from '../i18n.tsx';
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

const DOCS_VERSION_PATTERN = /^[a-z0-9_-]{4,64}$/i;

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

export function readDocsVersionMeta(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const raw = document
    .querySelector<HTMLMetaElement>('meta[name="pier-docs-version"]')
    ?.content?.trim();
  return raw && DOCS_VERSION_PATTERN.test(raw) ? raw : undefined;
}

export function withDocsVersionQuery(url: string, version?: string): string {
  if (!version) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}v=${encodeURIComponent(version)}`;
}

export function isHiddenDocHash(hash: string, hiddenDocSlugs?: readonly DocSlug[]): boolean {
  if (!hiddenDocSlugs?.length) return false;
  const match = /^#?docs\/([a-z0-9-]+)/i.exec(hash);
  return Boolean(match && hiddenDocSlugs.includes(match[1].toLowerCase()));
}

export function replaceUrlForHiddenDoc(base: string, locale: UiLocale, fallbackSlug: DocSlug) {
  if (typeof history === 'undefined') return;
  try {
    history.replaceState(null, '', `${base}?lang=${locale}#docs/${fallbackSlug}`);
  } catch (err) {
    console.warn('[docs-site] history.replaceState failed while normalizing hidden doc URL:', err);
  }
}

export function formatDocMismatchMessage({
  slug,
  isEn,
  overlayFailed,
  overlayError,
}: {
  slug: DocSlug;
  isEn: boolean;
  overlayFailed: boolean;
  overlayError: string;
}): string {
  if (overlayFailed) {
    return isEn
      ? `Documentation overlay failed to load (${overlayError || 'unavailable'}) and "${slug}" is missing from the loaded bundle. Reload the page to synchronize site assets.`
      : `文档覆盖配置加载失败（${overlayError || '不可用'}），且已加载的文档包中不存在「${slug}」。请刷新页面以同步最新站点资源。`;
  }
  return isEn
    ? `Documentation catalog and bundle are out of sync ("${slug}" is missing from the loaded bundle). Reload the page to fetch the latest version.`
    : `文档目录与已加载的文档包版本不一致（「${slug}」未包含在当前文档包中）。请刷新页面同步最新版本。`;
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
