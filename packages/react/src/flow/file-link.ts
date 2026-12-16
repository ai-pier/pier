export interface FileLinkRef {
  path: string;
  name: string;
  startLine?: number;
  endLine?: number;
  rawHref: string;
}

export type FileLinkIconKind = 'html' | 'code' | 'markdown' | 'image' | 'file';

const lineAnchorPattern = /^#L(\d+)(?:-L?(\d+))?$/i;

const imageExtensions = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.ico',
]);

const htmlExtensions = new Set(['.html', '.htm']);

const markdownExtensions = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst']);

const codeExtensions = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '.jsonc',
  '.css',
  '.scss',
  '.less',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.h',
  '.cpp',
  '.cc',
  '.cxx',
  '.hpp',
  '.sh',
  '.bash',
  '.zsh',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.svg',
  '.sql',
  '.graphql',
  '.gql',
  '.vue',
  '.svelte',
  '.diff',
  '.patch',
]);

const codeFileNames = new Set(['dockerfile', 'makefile']);

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
  return parsed;
}

/**
 * Safely parse a local `file://` URI (POSIX or Windows) with optional `#L10` / `#L10-L20` line anchors.
 * Rejects non-file protocols, non-localhost remote hosts, malformed encodings, NUL bytes, and bare roots.
 */
export function parseFileLink(href: unknown): FileLinkRef | undefined {
  if (typeof href !== 'string') return undefined;
  const raw = href.trim();
  if (!/^file:/i.test(raw)) return undefined;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'file:') return undefined;
  if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return undefined;

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  if (!decodedPathname || decodedPathname.includes('\0')) return undefined;

  // Handle Windows drive URIs like file:///C:/Users/dev/app.ts or file:///C%3A/Users/dev/app.ts
  let normalizedPath = decodedPathname;
  if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(1);
  }
  // Normalize backslashes for consistent display and segment extraction
  normalizedPath = normalizedPath.replace(/\\/g, '/');

  // Strip trailing slashes (except root "/" or drive root "C:/")
  while (
    normalizedPath.length > 1 &&
    normalizedPath.endsWith('/') &&
    !/^[A-Za-z]:\/$/.test(normalizedPath)
  ) {
    normalizedPath = normalizedPath.slice(0, -1);
  }

  if (normalizedPath === '/' || /^[A-Za-z]:\/?$/.test(normalizedPath)) return undefined;

  const segments = normalizedPath.split('/').filter(Boolean);
  const name = segments.at(-1);
  if (!name) return undefined;

  let startLine: number | undefined;
  let endLine: number | undefined;
  if (url.hash) {
    const match = lineAnchorPattern.exec(url.hash);
    if (match) {
      const first = parsePositiveInt(match[1]);
      const second = parsePositiveInt(match[2]);
      if (first !== undefined) {
        if (second !== undefined) {
          startLine = Math.min(first, second);
          endLine = Math.max(first, second);
        } else {
          startLine = first;
        }
      }
    }
  }

  return {
    path: normalizedPath,
    name,
    ...(startLine !== undefined && { startLine }),
    ...(endLine !== undefined && { endLine }),
    rawHref: raw,
  };
}

export function formatLineSuffix(startLine?: number, endLine?: number): string {
  if (!startLine || startLine < 1) return '';
  if (endLine && endLine > startLine) return `:${startLine}-${endLine}`;
  return `:${startLine}`;
}

export function formatFileLinkLabel(
  ref: Pick<FileLinkRef, 'name' | 'startLine' | 'endLine'>,
): string {
  return ref.name + formatLineSuffix(ref.startLine, ref.endLine);
}

export function classifyFileLinkIcon(name: string): FileLinkIconKind {
  const lower = name.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  if (htmlExtensions.has(ext)) return 'html';
  if (imageExtensions.has(ext)) return 'image';
  if (markdownExtensions.has(ext)) return 'markdown';
  if (codeExtensions.has(ext) || codeFileNames.has(lower)) return 'code';
  return 'file';
}
