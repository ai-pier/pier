import { useEffect, useMemo, useState } from 'react';
import {
  classifyFileLinkIcon,
  type FileLinkIconKind,
  type SessionArtifactDirectoryEntry,
  type SessionDirectoryArtifact,
} from '@ai-pier/core';

export interface ArtifactDirectoryViewProps {
  artifact: SessionDirectoryArtifact;
  locale: 'zh' | 'en';
  /** Known sandbox roots observed during navigation so intermediate breadcrumbs stay clickable. */
  knownRoots?: readonly string[];
  /** Navigate to a child directory, parent directory, or breadcrumb ancestor. */
  onNavigateDirectory: (path: string, name: string) => void;
  /** Open a file entry from the directory listing. */
  onOpenEntryFile: (entry: SessionArtifactDirectoryEntry) => void;
}

interface BreadcrumbItem {
  label: string;
  path?: string;
  isCurrent: boolean;
}

function formatByteSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function pathBaseName(targetPath: string): string {
  const cleaned = targetPath.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  return idx >= 0 ? cleaned.slice(idx + 1) || cleaned : cleaned;
}

function isDescendantOrSelf(root: string, target: string): boolean {
  if (target === root) return true;
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const normalizedRoot = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(normalizedRoot);
}

function buildBreadcrumbs(
  artifact: SessionDirectoryArtifact,
  knownRoots: readonly string[],
): BreadcrumbItem[] {
  let matchedRoot: string | undefined;
  for (const root of knownRoots) {
    if (!isDescendantOrSelf(root, artifact.path)) continue;
    if (!matchedRoot || root.length > matchedRoot.length) {
      matchedRoot = root;
    }
  }

  if (matchedRoot) {
    const sep = matchedRoot.includes('\\') && !matchedRoot.includes('/') ? '\\' : '/';
    const items: BreadcrumbItem[] = [
      {
        label: pathBaseName(matchedRoot),
        path: matchedRoot,
        isCurrent: artifact.path === matchedRoot,
      },
    ];
    if (artifact.path !== matchedRoot) {
      const tail = artifact.path.slice(matchedRoot.length).replace(/^[\\/]+/, '');
      const segments = tail.split(/[\\/]+/).filter(Boolean);
      let cursor = matchedRoot.replace(/[\\/]+$/, '');
      for (let i = 0; i < segments.length; i++) {
        cursor = `${cursor}${sep}${segments[i]}`;
        items.push({
          label: segments[i],
          path: cursor,
          isCurrent: i === segments.length - 1,
        });
      }
    }
    return items;
  }

  if (artifact.parentPath) {
    return [
      {
        label: pathBaseName(artifact.parentPath),
        path: artifact.parentPath,
        isCurrent: false,
      },
      {
        label: artifact.name,
        path: artifact.path,
        isCurrent: true,
      },
    ];
  }

  return [
    {
      label: artifact.name,
      path: artifact.path,
      isCurrent: true,
    },
  ];
}

function DirectoryEntryIcon({ kind, name }: { kind: 'directory' | 'file'; name: string }) {
  const iconKind: FileLinkIconKind =
    kind === 'directory' ? 'directory' : classifyFileLinkIcon(name);
  return (
    <svg
      className={`pier-dir-entry-icon is-${iconKind}`}
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {iconKind === 'directory' ? (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      ) : iconKind === 'html' || iconKind === 'code' ? (
        <path d="m8 9-4 3 4 3M16 9l4 3-4 3M13.5 5l-3 14" />
      ) : iconKind === 'image' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m21 16-5-5L6 20" />
        </>
      ) : iconKind === 'pdf' ? (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6M8 15h8M8 18h5" />
        </>
      ) : iconKind === 'markdown' ? (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6M8 13h8M8 17h5" />
        </>
      ) : (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
        </>
      )}
    </svg>
  );
}

export function ArtifactDirectoryView({
  artifact,
  locale,
  knownRoots = [],
  onNavigateDirectory,
  onOpenEntryFile,
}: ArtifactDirectoryViewProps) {
  const isEn = locale === 'en';
  const [query, setQuery] = useState('');

  useEffect(() => {
    setQuery('');
  }, [artifact.path]);

  const breadcrumbs = useMemo(() => buildBreadcrumbs(artifact, knownRoots), [artifact, knownRoots]);

  const normalizedQuery = query.trim().toLowerCase();
  const filteredEntries = useMemo(() => {
    if (!normalizedQuery) return artifact.entries;
    return artifact.entries.filter((entry) => entry.name.toLowerCase().includes(normalizedQuery));
  }, [artifact.entries, normalizedQuery]);

  const countLabel = normalizedQuery
    ? isEn
      ? `${filteredEntries.length} / ${artifact.entries.length} items`
      : `${filteredEntries.length} / ${artifact.entries.length} 项`
    : artifact.truncated
      ? isEn
        ? `${artifact.entries.length} of ${artifact.totalCount}`
        : `前 ${artifact.entries.length} / ${artifact.totalCount} 项`
      : isEn
        ? `${artifact.totalCount} ${artifact.totalCount === 1 ? 'item' : 'items'}`
        : `${artifact.totalCount} 项`;

  return (
    <div className="pier-artifact-dir" data-testid="artifact-directory-view">
      <div className="pier-dir-header">
        <div className="pier-dir-nav-row">
          {artifact.parentPath && (
            <button
              type="button"
              className="pier-dir-up-btn"
              data-testid="artifact-dir-parent"
              title={
                isEn
                  ? `Go to parent (${artifact.parentPath})`
                  : `返回上级目录 (${artifact.parentPath})`
              }
              aria-label={isEn ? 'Parent directory' : '返回上级目录'}
              onClick={() =>
                onNavigateDirectory(artifact.parentPath!, pathBaseName(artifact.parentPath!))
              }
            >
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M9 14 4 9l5-5" />
                <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
              </svg>
              <span>{isEn ? 'Up' : '上级'}</span>
            </button>
          )}
          <nav
            className="pier-dir-breadcrumbs"
            aria-label={isEn ? 'Directory breadcrumb' : '目录面包屑'}
            data-testid="artifact-dir-breadcrumbs"
          >
            {breadcrumbs.map((crumb, idx) => (
              <span key={`${crumb.path ?? crumb.label}:${idx}`} className="pier-dir-crumb-wrap">
                {idx > 0 && (
                  <span className="pier-dir-crumb-sep" aria-hidden="true">
                    /
                  </span>
                )}
                {crumb.isCurrent || !crumb.path ? (
                  <span
                    className="pier-dir-crumb is-current"
                    aria-current="location"
                    title={crumb.path ?? crumb.label}
                  >
                    {crumb.label}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="pier-dir-crumb is-link"
                    data-testid="artifact-dir-crumb"
                    data-crumb-path={crumb.path}
                    title={crumb.path}
                    onClick={() => onNavigateDirectory(crumb.path!, crumb.label)}
                  >
                    {crumb.label}
                  </button>
                )}
              </span>
            ))}
          </nav>
          <span className="pier-dir-count" data-testid="artifact-dir-count">
            {countLabel}
          </span>
        </div>

        <div className="pier-dir-filter-row">
          <div className="pier-dir-filter-box">
            <svg
              className="pier-dir-filter-icon"
              aria-hidden="true"
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="text"
              className="pier-dir-filter-input"
              data-testid="artifact-dir-filter"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={isEn ? 'Filter by name…' : '筛选文件名或目录…'}
              aria-label={isEn ? 'Filter directory entries' : '筛选目录条目'}
            />
            {query && (
              <button
                type="button"
                className="pier-dir-filter-clear"
                data-testid="artifact-dir-filter-clear"
                aria-label={isEn ? 'Clear filter' : '清空筛选'}
                onClick={() => setQuery('')}
              >
                ×
              </button>
            )}
          </div>
        </div>
      </div>

      {artifact.truncated && (
        <div className="pier-dir-truncated" role="status" data-testid="artifact-dir-truncated">
          {isEn
            ? `Showing the first ${artifact.entries.length} of ${artifact.totalCount} entries.`
            : `目录条目较多，已展示前 ${artifact.entries.length} 项（共 ${artifact.totalCount} 项）。`}
        </div>
      )}

      <div className="pier-dir-body">
        {artifact.entries.length === 0 ? (
          <div className="pier-dir-empty" data-testid="artifact-dir-empty">
            <svg
              aria-hidden="true"
              width="28"
              height="28"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
            <p>{isEn ? 'This directory is empty.' : '该目录为空。'}</p>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="pier-dir-empty" data-testid="artifact-dir-no-match">
            <p>
              {isEn
                ? `No entries match "${query.trim()}".`
                : `未找到包含「${query.trim()}」的文件或目录。`}
            </p>
            <button type="button" className="pier-sp-action-btn" onClick={() => setQuery('')}>
              {isEn ? 'Clear filter' : '清空筛选'}
            </button>
          </div>
        ) : (
          <ul className="pier-dir-list" role="list" data-testid="artifact-dir-list">
            {filteredEntries.map((entry) => {
              const sizeText = entry.kind === 'file' ? formatByteSize(entry.size) : '';
              return (
                <li key={`${entry.kind}:${entry.name}`} className="pier-dir-item">
                  <button
                    type="button"
                    className={`pier-dir-entry is-${entry.kind}`}
                    data-testid="artifact-dir-entry"
                    data-entry-kind={entry.kind}
                    data-entry-name={entry.name}
                    data-entry-path={entry.path}
                    title={entry.path}
                    onClick={() => {
                      if (entry.kind === 'directory') {
                        onNavigateDirectory(entry.path, entry.name);
                      } else {
                        onOpenEntryFile(entry);
                      }
                    }}
                  >
                    <DirectoryEntryIcon kind={entry.kind} name={entry.name} />
                    <span className="pier-dir-entry-name">{entry.name}</span>
                    {entry.kind === 'directory' ? (
                      <svg
                        className="pier-dir-entry-chevron"
                        aria-hidden="true"
                        width="13"
                        height="13"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    ) : (
                      sizeText && <span className="pier-dir-entry-size">{sizeText}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
