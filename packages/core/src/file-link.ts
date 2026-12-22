export { classifyFileLinkIcon, type FileLinkIconKind } from './file-types.ts';

export interface FileLinkRef {
  path: string;
  name: string;
  startLine?: number;
  endLine?: number;
  rawHref: string;
}

export interface BareFileUriMatch {
  start: number;
  end: number;
  matched: string;
  trailing: string;
}

const lineAnchorPattern = /^#L(\d+)(?:-L?(\d+))?$/i;
const trailingLineRangePattern = /:([1-9]\d*)-([1-9]\d*)$/;
const trailingLineColPattern = /:([1-9]\d*):([1-9]\d*)$/;
const trailingLineSinglePattern = /:([1-9]\d*)$/;
const windowsDrivePathPattern = /^[A-Za-z]:[\\/]/;
const uriSchemePattern = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const controlCharPattern = /[\u0000-\u001f\u007f]/;
const likelyFileExtensionPattern = /^[^./].*\.[A-Za-z][A-Za-z0-9]{0,11}$/;
const dotEnvNamePattern = /^\.env(?:\..+)?$/i;
const bareFileUriPattern = /file:\/\/[^\s<>"'`)\]]+/gi;
const trailingPunctuationPattern = /[.,;:!?'"`)\]}。，；）】]$/;

const knownPosixRoots = new Set([
  'home',
  'users',
  'tmp',
  'var',
  'opt',
  'etc',
  'workspace',
  'workspaces',
  'srv',
  'mnt',
  'private',
  'root',
  'volumes',
  'media',
  'usr',
  'proc',
  'run',
]);

const knownFileNames = new Set([
  'dockerfile',
  'makefile',
  'rakefile',
  'gemfile',
  'procfile',
  'justfile',
  'vagrantfile',
  'jenkinsfile',
  'readme',
  'license',
  'changelog',
  'authors',
  'contributing',
  'codeowners',
]);

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
  return parsed;
}

function normalizeLineRange(
  firstRaw: string | undefined,
  secondRaw?: string | undefined,
): { startLine?: number; endLine?: number } {
  const first = parsePositiveInt(firstRaw);
  const second = parsePositiveInt(secondRaw);
  if (first === undefined) return {};
  if (second !== undefined) {
    return {
      startLine: Math.min(first, second),
      endLine: Math.max(first, second),
    };
  }
  return { startLine: first };
}

function hasTraversalSegment(pathText: string): boolean {
  const segments = pathText.replace(/\\/g, '/').split('/');
  return segments.some((seg) => seg === '..');
}

function isKnownPosixRoot(segment: string): boolean {
  const lower = segment.toLowerCase();
  return knownPosixRoots.has(lower) || /^data\d*$/i.test(lower);
}

function isLikelyFileName(name: string): boolean {
  if (likelyFileExtensionPattern.test(name)) return true;
  if (dotEnvNamePattern.test(name)) return true;
  return knownFileNames.has(name.toLowerCase());
}

/**
 * Strip optional `#L10-L20` or `:10` / `:10:2` / `:10-20` line suffixes from a path.
 * Only strips `:line` suffixes occurring inside the final path segment (never touches Windows `C:`).
 */
export function stripPathLineSuffix(input: string): {
  path: string;
  startLine?: number;
  endLine?: number;
  invalidHash?: boolean;
} {
  let pathPart = input;
  let startLine: number | undefined;
  let endLine: number | undefined;

  const hashIdx = pathPart.indexOf('#');
  if (hashIdx >= 0) {
    const hash = pathPart.slice(hashIdx);
    const match = lineAnchorPattern.exec(hash);
    if (!match) {
      return { path: input, invalidHash: true };
    }
    const range = normalizeLineRange(match[1], match[2]);
    startLine = range.startLine;
    endLine = range.endLine;
    pathPart = pathPart.slice(0, hashIdx);
  }

  if (startLine === undefined) {
    const lastSep = Math.max(pathPart.lastIndexOf('/'), pathPart.lastIndexOf('\\'));
    const prefix = lastSep >= 0 ? pathPart.slice(0, lastSep + 1) : '';
    const tail = lastSep >= 0 ? pathPart.slice(lastSep + 1) : pathPart;

    let rangeMatch = trailingLineRangePattern.exec(tail);
    if (rangeMatch && rangeMatch.index > 0) {
      const range = normalizeLineRange(rangeMatch[1], rangeMatch[2]);
      startLine = range.startLine;
      endLine = range.endLine;
      pathPart = prefix + tail.slice(0, rangeMatch.index);
    } else {
      rangeMatch = trailingLineColPattern.exec(tail);
      if (rangeMatch && rangeMatch.index > 0) {
        const range = normalizeLineRange(rangeMatch[1]);
        startLine = range.startLine;
        endLine = range.endLine;
        pathPart = prefix + tail.slice(0, rangeMatch.index);
      } else {
        rangeMatch = trailingLineSinglePattern.exec(tail);
        if (rangeMatch && rangeMatch.index > 0) {
          const range = normalizeLineRange(rangeMatch[1]);
          startLine = range.startLine;
          endLine = range.endLine;
          pathPart = prefix + tail.slice(0, rangeMatch.index);
        }
      }
    }
  }

  return {
    path: pathPart,
    ...(startLine !== undefined && { startLine }),
    ...(endLine !== undefined && { endLine }),
  };
}

function finalizeNormalizedPath(
  rawPath: string,
  options: { requirePosixHeuristic: boolean; isWindows: boolean },
): { path: string; name: string } | undefined {
  if (!rawPath || controlCharPattern.test(rawPath)) return undefined;
  if (hasTraversalSegment(rawPath)) return undefined;

  let normalizedPath = rawPath.replace(/\\/g, '/');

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
  if (segments.some((seg) => seg === '..')) return undefined;

  const name = segments.at(-1);
  if (!name) return undefined;

  if (options.isWindows) {
    if (segments.length < 2) return undefined;
    return { path: normalizedPath, name };
  }

  if (options.requirePosixHeuristic) {
    if (segments.length < 2) return undefined;
    if (!isKnownPosixRoot(segments[0]) && !isLikelyFileName(name)) return undefined;
  }

  return { path: normalizedPath, name };
}

function parseFileUriLink(raw: string): FileLinkRef | undefined {
  // Reject raw ".." before URL parser silently collapses traversal segments.
  const withoutHashOrQuery = raw.split(/[?#]/, 1)[0];
  if (hasTraversalSegment(withoutHashOrQuery)) return undefined;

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
  if (!decodedPathname || controlCharPattern.test(decodedPathname)) return undefined;
  if (hasTraversalSegment(decodedPathname)) return undefined;

  // Handle Windows drive URIs like file:///C:/Users/dev/app.ts or file:///C%3A/Users/dev/app.ts
  let pathCandidate = decodedPathname;
  let isWindows = false;
  if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(pathCandidate)) {
    pathCandidate = pathCandidate.slice(1);
    isWindows = true;
  }

  let startLine: number | undefined;
  let endLine: number | undefined;
  if (url.hash) {
    const match = lineAnchorPattern.exec(url.hash);
    if (match) {
      const range = normalizeLineRange(match[1], match[2]);
      startLine = range.startLine;
      endLine = range.endLine;
    }
  }

  if (startLine === undefined) {
    const stripped = stripPathLineSuffix(pathCandidate);
    if (stripped.startLine !== undefined) {
      pathCandidate = stripped.path;
      startLine = stripped.startLine;
      endLine = stripped.endLine;
    }
  }

  const finalized = finalizeNormalizedPath(pathCandidate, {
    requirePosixHeuristic: false,
    isWindows,
  });
  if (!finalized) return undefined;

  return {
    path: finalized.path,
    name: finalized.name,
    ...(startLine !== undefined && { startLine }),
    ...(endLine !== undefined && { endLine }),
    rawHref: raw,
  };
}

function decodePercentSequencesIfPresent(value: string): string | undefined {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Safely parse a local `file://` URI or bare absolute local path (POSIX or Windows)
 * with optional `#L10` / `#L10-L20` or `:42` / `:42:8` / `:10-20` line anchors.
 *
 * Strictly rejects web URLs, protocol-relative URLs (`//example.com/...`), non-file schemes,
 * query strings, NUL/control characters, `..` traversal, bare roots (`/` or `C:/`), and
 * single-segment / non-file web routes like `/settings`, `/login`, or `/api/sessions`.
 */
export function parseFileLink(href: unknown): FileLinkRef | undefined {
  if (typeof href !== 'string') return undefined;
  const raw = href.trim();
  if (!raw || controlCharPattern.test(raw)) return undefined;

  if (/^file:/i.test(raw)) {
    return parseFileUriLink(raw);
  }

  // Reject protocol-relative URLs (//example.com/foo) and UNC paths (\\server\share)
  if (raw.startsWith('//') || raw.startsWith('\\\\')) return undefined;
  // Reject query strings on bare paths (web routes/endpoints)
  if (raw.includes('?')) return undefined;

  const isWindows = windowsDrivePathPattern.test(raw);
  const isPosix = !isWindows && raw.startsWith('/');
  if (!isWindows && !isPosix) {
    if (uriSchemePattern.test(raw)) return undefined;
    return undefined;
  }

  const stripped = stripPathLineSuffix(raw);
  if (stripped.invalidHash) return undefined;

  if (hasTraversalSegment(stripped.path)) return undefined;
  const decoded = decodePercentSequencesIfPresent(stripped.path);
  if (!decoded) return undefined;

  const finalized = finalizeNormalizedPath(decoded, {
    requirePosixHeuristic: isPosix,
    isWindows,
  });
  if (!finalized) return undefined;

  return {
    path: finalized.path,
    name: finalized.name,
    ...(stripped.startLine !== undefined && { startLine: stripped.startLine }),
    ...(stripped.endLine !== undefined && { endLine: stripped.endLine }),
    rawHref: raw,
  };
}

function trimBareFileTrailingPunctuation(raw: string): { matched: string; trailing: string } {
  let candidate = raw;
  let trailing = '';
  while (candidate && trailingPunctuationPattern.test(candidate)) {
    const parsed = parseFileLink(candidate);
    if (parsed && !trailingPunctuationPattern.test(parsed.path)) {
      return { matched: candidate, trailing };
    }
    trailing = candidate.slice(-1) + trailing;
    candidate = candidate.slice(0, -1);
  }
  return { matched: candidate, trailing };
}

/**
 * Shared scanner for bare `file://` URIs inside Markdown plain text nodes.
 * Consumed by both React's `remarkBareFileLinks` plugin and backend AST extraction.
 */
export function findBareFileUriMatches(text: string): BareFileUriMatch[] {
  if (!text || !text.toLowerCase().includes('file://')) return [];
  const matches: BareFileUriMatch[] = [];
  bareFileUriPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = bareFileUriPattern.exec(text)) !== null) {
    const { matched, trailing } = trimBareFileTrailingPunctuation(match[0]);
    if (!parseFileLink(matched)) continue;
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      matched,
      trailing,
    });
  }
  return matches;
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
