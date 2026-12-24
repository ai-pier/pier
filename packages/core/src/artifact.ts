import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, normalize } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import {
  findContainingAllowedDirs,
  hasSensitiveSegmentUnder,
  isRootArtifactPath,
  readDirectoryArtifact,
} from './artifact-directory.ts';
import {
  artifactLimits,
  classifyArtifactMetadata,
  findBareFileUriMatches,
  parseFileLink,
  PierError,
  stripPathLineSuffix,
  type Message,
  type SessionArtifact,
  type SessionFileArtifactKind,
} from './index.ts';

export { artifactLimits };

const windowsDrivePattern = /^[A-Za-z]:[\\/]/;
const controlCharPattern = /[\u0000-\u001f\u007f]/;
const pdfMagicHeader = Buffer.from('%PDF-', 'ascii');
const skipBareFileParents = new Set(['code', 'inlineCode', 'link', 'linkReference', 'html']);

interface MdastNode {
  type: string;
  url?: string;
  value?: string;
  identifier?: string;
  children?: MdastNode[];
}

function toPlatformArtifactPath(parsedPath: string): string {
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

/**
 * Normalize a requested artifact path or `file://` URI, stripping line/column anchors
 * (`#L10-L20`, `:42`, `:42:8`, `:10-20`).
 */
export function normalizeArtifactPathInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || controlCharPattern.test(trimmed)) {
    throw new PierError('invalid_artifact_path', '产物路径格式无效。', 400);
  }
  if (/^file:/i.test(trimmed)) {
    const parsed = parseFileLink(trimmed);
    if (!parsed) {
      throw new PierError('invalid_artifact_path', '无效的 file:// 产物链接。', 400);
    }
    return toPlatformArtifactPath(parsed.path);
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    throw new PierError('invalid_artifact_path', '产物路径必须为绝对路径或 file:// 链接。', 400);
  }
  const stripped = stripPathLineSuffix(trimmed);
  if (stripped.invalidHash) {
    throw new PierError('invalid_artifact_path', '产物路径锚点格式无效。', 400);
  }
  const withoutAnchor = stripped.path;
  if (
    !withoutAnchor ||
    controlCharPattern.test(withoutAnchor) ||
    withoutAnchor.replace(/\\/g, '/').split('/').includes('..')
  ) {
    throw new PierError('invalid_artifact_path', '产物路径格式无效。', 400);
  }
  const isWin = windowsDrivePattern.test(withoutAnchor);
  if (!isWin && !isAbsolute(withoutAnchor)) {
    throw new PierError('invalid_artifact_path', '产物路径必须为绝对路径或 file:// 链接。', 400);
  }
  const normalized = toPlatformArtifactPath(withoutAnchor);
  if (normalized === '/' || /^[A-Za-z]:[\\/]?$/.test(normalized)) {
    throw new PierError('invalid_artifact_path', '产物路径不能为根目录。', 400);
  }
  return normalized;
}

/**
 * Extract all local absolute file paths referenced inside a Markdown message using the
 * CommonMark + GFM AST (`mdast-util-from-markdown` + `mdast-util-gfm`) so link extraction
 * matches `react-markdown` + `remark-gfm` + `remarkBareFileLinks` identically:
 * - Inline links & images (`[label](/abs/path)`, `[label](/tmp/a\(1\).pdf)`, `<...>`, multiline)
 * - Reference links & images (`[label][id]` + `[id]: /abs/path`)
 * - Autolinks (`<file:///path>`)
 * - Bare `file://` URIs in non-code text nodes
 */
export function extractFileUrlsFromText(text: string): string[] {
  if (!text || (!text.includes('/') && !text.includes('\\'))) return [];

  const found = new Set<string>();
  const addUrl = (raw: string | undefined) => {
    if (!raw) return;
    const parsed = parseFileLink(raw);
    if (parsed) found.add(toPlatformArtifactPath(parsed.path));
  };

  const tree = fromMarkdown(text, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as MdastNode;

  const definitions = new Map<string, string>();
  const referencedIds = new Set<string>();

  const walk = (node: MdastNode, skipBareText: boolean) => {
    if (node.type === 'link' || node.type === 'image') {
      addUrl(node.url);
    } else if (node.type === 'definition' && node.identifier && node.url) {
      const id = node.identifier.toLowerCase();
      if (!definitions.has(id)) definitions.set(id, node.url);
    } else if (
      (node.type === 'linkReference' || node.type === 'imageReference') &&
      node.identifier
    ) {
      referencedIds.add(node.identifier.toLowerCase());
    } else if (node.type === 'text' && !skipBareText && node.value) {
      for (const hit of findBareFileUriMatches(node.value)) {
        addUrl(hit.matched);
      }
    }

    if (!Array.isArray(node.children)) return;
    const nextSkip = skipBareText || skipBareFileParents.has(node.type);
    for (const child of node.children) {
      walk(child, nextSkip);
    }
  };

  walk(tree, false);
  for (const id of referencedIds) {
    addUrl(definitions.get(id));
  }

  return [...found];
}

/** Extract all local file paths referenced across persisted non-user session messages. */
export function extractSessionArtifactReferences(messages: readonly Message[]): string[] {
  const refs = new Set<string>();
  for (const message of messages) {
    if (message.provisional || message.role === 'user') continue;
    if (message.text) {
      for (const path of extractFileUrlsFromText(message.text)) refs.add(path);
    }
    if (
      message.presentation?.kind === 'attachment' &&
      typeof message.presentation.url === 'string'
    ) {
      const parsed = parseFileLink(message.presentation.url);
      if (parsed) refs.add(toPlatformArtifactPath(parsed.path));
    }
  }
  return [...refs];
}

const sensitiveDirSegments = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.codex', '.claude']);
const sensitiveExactFiles = new Set([
  '/etc/passwd',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/master.passwd',
]);
const sensitiveConfigDirFiles: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['.docker', new Set(['config.json'])],
  ['.git', new Set(['config', 'credentials'])],
  ['ai-pier', new Set(['providers.json', 'token', 'devices.db', 'events.db', 'journal.db'])],
  ['.ai-pier', new Set(['providers.json', 'token', 'devices.db', 'events.db', 'journal.db'])],
  ['.gemini', new Set(['oauth_creds.json', 'google_accounts.json', 'settings.json'])],
  ['gh', new Set(['hosts.yml'])],
]);

/** Hard blacklist for credentials, keys, env files, and sensitive system paths. */
export function isSensitiveArtifactPath(filePath: string): boolean {
  const posix = filePath.replace(/\\/g, '/').toLowerCase();
  if (sensitiveExactFiles.has(posix)) return true;
  if (posix.startsWith('/etc/sudoers.d/')) return true;
  if (/^\/proc\/[^/]+\/(?:environ|mem|cmdline)$/.test(posix)) return true;

  const segments = posix.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (sensitiveDirSegments.has(seg)) return true;
    const restrictedFiles = sensitiveConfigDirFiles.get(seg);
    const next = segments[i + 1];
    if (restrictedFiles && next && restrictedFiles.has(next)) return true;
    if (seg.includes('secret') || seg.includes('credential')) return true;
  }

  const name = segments.at(-1) ?? '';
  if (/^\.env(?:\..+)?$/.test(name)) return true;
  if (
    name === '.npmrc' ||
    name === '.netrc' ||
    name === '_netrc' ||
    name === '.pypirc' ||
    name === '.git-credentials' ||
    name === '.pgpass' ||
    name === '.my.cnf' ||
    name === '.htpasswd' ||
    name === 'auth.json'
  ) {
    return true;
  }
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/.test(name)) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|pkcs12)$/.test(name)) return true;

  return false;
}

function formatLimitLabel(kind: SessionFileArtifactKind): string {
  if (kind === 'pdf') return '20 MiB';
  if (kind === 'image') return '5 MiB';
  return '2 MiB';
}

function hasPdfMagic(buffer: Buffer): boolean {
  if (buffer.length < pdfMagicHeader.length) return false;
  const headerSlice = buffer.subarray(0, Math.min(buffer.length, 1024));
  return headerSlice.indexOf(pdfMagicHeader) >= 0;
}

function looksBinary(buffer: Buffer): boolean {
  const sampleLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/**
 * Defense-in-depth reader for session-referenced file & directory artifacts:
 * 1) Strict session-message whitelist (exact referenced paths + strictly contained subpaths
 *    inside referenced directories via `path.relative`; never arbitrary cwd probing).
 * 2) Pre- and post-`realpath` sensitive-file hard blacklist across every descending path segment
 *    (blocks symlink evasion and `.env*` / `.git/config` / key / credential paths).
 * 3) Regular-file / directory verification via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstat()`
 *    (strictly blocks FIFOs, sockets, device files, and TOCTOU symlink swaps).
 * 4) Strict bounds (2 MiB text/HTML/MD/code, 5 MiB raster images, 20 MiB PDF, 200 directory entries).
 */
export async function readSessionArtifactFile(
  requestedInput: string,
  referencedPaths: readonly string[],
): Promise<SessionArtifact> {
  const requestedPath = normalizeArtifactPathInput(requestedInput);
  if (isSensitiveArtifactPath(requestedPath)) {
    throw new PierError('artifact_forbidden', '禁止预览敏感文件或密钥路径。', 403);
  }

  const rawRefSet = new Set(referencedPaths);
  const allowedRealPaths = new Set<string>();
  const allowedDirRealPaths = new Set<string>();
  for (const ref of referencedPaths) {
    if (isSensitiveArtifactPath(ref)) continue;
    try {
      const resolved = await realpath(ref);
      if (isRootArtifactPath(resolved) || isSensitiveArtifactPath(resolved)) continue;
      allowedRealPaths.add(resolved);
      const refInfo = await stat(resolved);
      if (refInfo.isDirectory()) {
        allowedDirRealPaths.add(resolved);
      }
    } catch {
      /* Ignore missing or dangling references from older transcript turns. */
    }
  }

  let targetRealPath: string;
  try {
    targetRealPath = await realpath(requestedPath);
  } catch {
    if (rawRefSet.has(requestedPath)) {
      throw new PierError('artifact_not_found', '该产物文件不存在或软链已失效。', 404);
    }
    throw new PierError('artifact_not_referenced', '仅允许预览该会话消息中真实引用过的文件。', 403);
  }

  if (isRootArtifactPath(targetRealPath) || isSensitiveArtifactPath(targetRealPath)) {
    throw new PierError('artifact_forbidden', '禁止预览敏感文件或密钥路径。', 403);
  }

  const exactAllowed = allowedRealPaths.has(targetRealPath);
  const containingDirs = findContainingAllowedDirs(targetRealPath, allowedDirRealPaths);
  if (!exactAllowed && containingDirs.length === 0) {
    throw new PierError('artifact_not_referenced', '仅允许预览该会话消息中真实引用过的文件。', 403);
  }
  if (containingDirs.length > 0) {
    const safeUnderAtLeastOneDir = containingDirs.some(
      (dir) => !hasSensitiveSegmentUnder(dir, targetRealPath, isSensitiveArtifactPath),
    );
    if (!safeUnderAtLeastOneDir) {
      throw new PierError('artifact_forbidden', '禁止预览敏感文件或密钥路径。', 403);
    }
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(targetRealPath, openFlags);
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
    if (code === 'EISDIR') {
      return readDirectoryArtifact(targetRealPath, allowedDirRealPaths, isSensitiveArtifactPath);
    }
    if (code === 'ELOOP' || code === 'ENXIO' || code === 'EOPNOTSUPP') {
      throw new PierError('artifact_not_regular_file', '仅支持预览常规文件或目录。', 403);
    }
    throw new PierError('artifact_unavailable', '无法读取目标产物文件。', 404);
  }

  let isDirectory = false;
  try {
    const info = await handle.stat();
    if (info.isDirectory()) {
      isDirectory = true;
    } else if (!info.isFile()) {
      throw new PierError('artifact_not_regular_file', '仅支持预览常规文件或目录。', 403);
    } else {
      const spec = classifyArtifactMetadata(targetRealPath);
      if (info.size > spec.maxBytes) {
        throw new PierError(
          'artifact_too_large',
          `产物文件超过 ${formatLimitLabel(spec.kind)} 预览上限。`,
          413,
        );
      }

      const chunks: Buffer[] = [];
      let total = 0;
      const chunkBuf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > spec.maxBytes) {
          throw new PierError(
            'artifact_too_large',
            `产物文件超过 ${formatLimitLabel(spec.kind)} 预览上限。`,
            413,
          );
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }
      const data = Buffer.concat(chunks, total);
      const name = basename(targetRealPath);

      if (spec.kind === 'image') {
        return {
          path: targetRealPath,
          name,
          kind: 'image',
          mimeType: spec.mimeType,
          size: data.length,
          dataBase64: data.toString('base64'),
        };
      }

      if (spec.kind === 'pdf') {
        if (!hasPdfMagic(data)) {
          throw new PierError('artifact_invalid_pdf', '目标文件不是有效的 PDF 文档。', 415);
        }
        return {
          path: targetRealPath,
          name,
          kind: 'pdf',
          mimeType: spec.mimeType,
          size: data.length,
          dataBase64: data.toString('base64'),
        };
      }

      if (looksBinary(data)) {
        throw new PierError('artifact_unsupported_binary', '暂不支持预览二进制文件。', 415);
      }

      return {
        path: targetRealPath,
        name,
        kind: spec.kind,
        mimeType: spec.mimeType,
        ...(spec.language && { language: spec.language }),
        size: data.length,
        content: data.toString('utf8'),
      };
    }
  } finally {
    await handle.close();
  }

  if (isDirectory) {
    return readDirectoryArtifact(targetRealPath, allowedDirRealPaths, isSensitiveArtifactPath);
  }
  throw new PierError('artifact_not_regular_file', '仅支持预览常规文件或目录。', 403);
}
