import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, normalize, resolve } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import {
  hasSensitiveSegmentUnder,
  isBroadTopLevelDirectory,
  isPathWithinDirectory,
} from './artifact-directory.ts';
import {
  artifactLimits,
  classifyArtifactMetadata,
  isRootArtifactPath,
  parseFileLink,
} from './index.ts';

const windowsDrivePattern = /^[A-Za-z]:[\\/]/;
const controlCharPattern = /[\u0000-\u001f\u007f]/;
const urlSchemePattern = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_MARKDOWN_PARENTS_TO_SCAN = 20;

interface MdastNode {
  type: string;
  lang?: string | null;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MdastNode[];
}

function toPlatformPath(parsedPath: string): string {
  let result = windowsDrivePattern.test(parsedPath)
    ? process.platform === 'win32'
      ? normalize(parsedPath)
      : parsedPath.replace(/\\/g, '/')
    : normalize(parsedPath);
  while (
    result.length > 1 &&
    (result.endsWith('/') || result.endsWith('\\')) &&
    !/^[A-Za-z]:[\\/]$/.test(result)
  ) {
    result = result.slice(0, -1);
  }
  return result;
}

function decodeRelativeUrlPath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || controlCharPattern.test(trimmed)) return undefined;
  const withoutFragment = trimmed.split(/[?#]/, 1)[0]?.trim() ?? '';
  if (!withoutFragment) return undefined;
  let decoded = withoutFragment;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    decoded = withoutFragment;
  }
  if (!decoded || controlCharPattern.test(decoded)) return undefined;
  if (decoded.startsWith('/') || decoded.startsWith('\\') || urlSchemePattern.test(decoded)) {
    return undefined;
  }
  const segments = decoded.replace(/\\/g, '/').split('/');
  if (segments.some((seg) => seg === '..')) return undefined;
  return decoded;
}

/**
 * Extract raw image/link target URLs declared inside a Markdown document using
 * the exact same CommonMark + GFM AST parser used for session messages.
 */
export function extractMarkdownDeclaredMediaUrls(markdown: string, depth = 0): string[] {
  if (!markdown) return [];
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as MdastNode;

  const urls = new Set<string>();
  const definitions = new Map<string, string>();
  const referencedIds = new Set<string>();

  const walk = (node: MdastNode) => {
    if ((node.type === 'image' || node.type === 'link') && node.url) {
      urls.add(node.url);
    } else if (
      depth === 0 &&
      node.type === 'code' &&
      node.lang?.trim().toLowerCase() === 'carousel' &&
      node.value
    ) {
      for (const nestedUrl of extractMarkdownDeclaredMediaUrls(node.value, 1)) {
        urls.add(nestedUrl);
      }
    } else if (node.type === 'definition' && node.identifier && node.url) {
      const id = node.identifier.toLowerCase();
      if (!definitions.has(id)) definitions.set(id, node.url);
    } else if (
      (node.type === 'imageReference' || node.type === 'linkReference') &&
      node.identifier
    ) {
      referencedIds.add(node.identifier.toLowerCase());
    }
    if (!Array.isArray(node.children)) return;
    for (const child of node.children) {
      walk(child);
    }
  };

  walk(tree);
  for (const id of referencedIds) {
    const target = definitions.get(id);
    if (target) urls.add(target);
  }
  return [...urls];
}

function resolveDeclaredCandidatePath(rawUrl: string, mdDirReal: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || controlCharPattern.test(trimmed)) return undefined;
  if (/^(?:https?|data|mailto|tel|javascript):/i.test(trimmed) || trimmed.startsWith('#')) {
    return undefined;
  }
  const parsed = parseFileLink(trimmed);
  if (parsed) {
    return toPlatformPath(parsed.path);
  }
  const relativePath = decodeRelativeUrlPath(trimmed);
  if (!relativePath) return undefined;
  return toPlatformPath(resolve(mdDirReal, relativePath));
}

async function readBoundedMarkdownText(mdRealPath: string): Promise<string | undefined> {
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(mdRealPath, openFlags);
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > artifactLimits.textBytes) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > artifactLimits.textBytes) return undefined;
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Strictly bounded 1-hop transitive authorization for raster images embedded inside
 * Markdown artifacts that are already explicitly referenced by non-user session messages.
 *
 * Security invariants:
 * - Target MUST be a raster image (`classifyArtifactMetadata(targetRealPath).kind === 'image'`).
 * - Parent MUST be a session-referenced regular Markdown file whose canonical directory is
 *   neither root nor a broad top-level directory (`/tmp`, `/home`, `os.homedir()`, etc.).
 * - Target's canonical `realpath` MUST strictly reside inside the parent Markdown file's
 *   canonical directory (`isPathWithinDirectory`, immune to `..`, sibling prefix collision,
 *   and symlink escape) with zero sensitive intermediate segments.
 * - Target MUST be explicitly declared by URL inside that parent Markdown document's AST,
 *   and the resolved `realpath` of that declared URL MUST match `targetRealPath`.
 */
export async function isAuthorizedMarkdownEmbeddedImage(input: {
  targetRealPath: string;
  allowedMarkdownRealPaths: ReadonlySet<string>;
  broadDirs: ReadonlySet<string>;
  isSensitive: (filePath: string) => boolean;
}): Promise<boolean> {
  const { targetRealPath, allowedMarkdownRealPaths, broadDirs, isSensitive } = input;
  if (allowedMarkdownRealPaths.size === 0) return false;
  if (classifyArtifactMetadata(targetRealPath).kind !== 'image') return false;

  let scanned = 0;
  for (const mdRealPath of allowedMarkdownRealPaths) {
    const mdDirReal = dirname(mdRealPath);
    if (isRootArtifactPath(mdDirReal) || isBroadTopLevelDirectory(mdDirReal, broadDirs)) {
      continue;
    }
    if (!isPathWithinDirectory(mdDirReal, targetRealPath)) continue;
    if (hasSensitiveSegmentUnder(mdDirReal, targetRealPath, isSensitive)) continue;

    scanned += 1;
    if (scanned > MAX_MARKDOWN_PARENTS_TO_SCAN) break;

    const markdown = await readBoundedMarkdownText(mdRealPath);
    if (!markdown) continue;

    const declaredUrls = extractMarkdownDeclaredMediaUrls(markdown);
    for (const rawUrl of declaredUrls) {
      const candidatePath = resolveDeclaredCandidatePath(rawUrl, mdDirReal);
      if (!candidatePath || isSensitive(candidatePath)) continue;
      let candidateReal: string;
      try {
        candidateReal = await realpath(candidatePath);
      } catch {
        continue;
      }
      if (candidateReal !== targetRealPath) continue;
      if (isSensitive(candidateReal)) continue;
      if (!isPathWithinDirectory(mdDirReal, candidateReal)) continue;
      if (hasSensitiveSegmentUnder(mdDirReal, candidateReal, isSensitive)) continue;
      return true;
    }
  }
  return false;
}
