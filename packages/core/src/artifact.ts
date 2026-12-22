import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute, normalize } from 'node:path';
import {
  artifactLimits,
  extractMarkdownLinkDestinations,
  parseFileLink,
  PierError,
  stripPathLineSuffix,
  type Message,
  type SessionArtifact,
  type SessionArtifactKind,
} from './index.ts';

export { artifactLimits };

const windowsDrivePattern = /^[A-Za-z]:[\\/]/;
const controlCharPattern = /[\u0000-\u001f\u007f]/;
const pdfMagicHeader = Buffer.from('%PDF-', 'ascii');

const imageMimeByExt: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

const codeLanguageByExt: Readonly<Record<string, { language: string; mimeType: string }>> = {
  '.ts': { language: 'typescript', mimeType: 'text/plain' },
  '.mts': { language: 'typescript', mimeType: 'text/plain' },
  '.cts': { language: 'typescript', mimeType: 'text/plain' },
  '.tsx': { language: 'tsx', mimeType: 'text/plain' },
  '.js': { language: 'javascript', mimeType: 'text/plain' },
  '.mjs': { language: 'javascript', mimeType: 'text/plain' },
  '.cjs': { language: 'javascript', mimeType: 'text/plain' },
  '.jsx': { language: 'jsx', mimeType: 'text/plain' },
  '.json': { language: 'json', mimeType: 'application/json' },
  '.jsonc': { language: 'json', mimeType: 'text/plain' },
  '.css': { language: 'css', mimeType: 'text/css' },
  '.scss': { language: 'scss', mimeType: 'text/plain' },
  '.less': { language: 'less', mimeType: 'text/plain' },
  '.py': { language: 'python', mimeType: 'text/plain' },
  '.go': { language: 'go', mimeType: 'text/plain' },
  '.rs': { language: 'rust', mimeType: 'text/plain' },
  '.java': { language: 'java', mimeType: 'text/plain' },
  '.kt': { language: 'kotlin', mimeType: 'text/plain' },
  '.swift': { language: 'swift', mimeType: 'text/plain' },
  '.c': { language: 'c', mimeType: 'text/plain' },
  '.h': { language: 'c', mimeType: 'text/plain' },
  '.cpp': { language: 'cpp', mimeType: 'text/plain' },
  '.cc': { language: 'cpp', mimeType: 'text/plain' },
  '.cxx': { language: 'cpp', mimeType: 'text/plain' },
  '.hpp': { language: 'cpp', mimeType: 'text/plain' },
  '.sh': { language: 'bash', mimeType: 'text/plain' },
  '.bash': { language: 'bash', mimeType: 'text/plain' },
  '.zsh': { language: 'bash', mimeType: 'text/plain' },
  '.yaml': { language: 'yaml', mimeType: 'text/plain' },
  '.yml': { language: 'yaml', mimeType: 'text/plain' },
  '.toml': { language: 'toml', mimeType: 'text/plain' },
  '.xml': { language: 'xml', mimeType: 'text/plain' },
  '.svg': { language: 'xml', mimeType: 'text/plain' },
  '.sql': { language: 'sql', mimeType: 'text/plain' },
  '.graphql': { language: 'graphql', mimeType: 'text/plain' },
  '.gql': { language: 'graphql', mimeType: 'text/plain' },
  '.vue': { language: 'vue', mimeType: 'text/plain' },
  '.svelte': { language: 'svelte', mimeType: 'text/plain' },
  '.diff': { language: 'diff', mimeType: 'text/plain' },
  '.patch': { language: 'diff', mimeType: 'text/plain' },
};

const codeLanguageByName: Readonly<Record<string, { language: string; mimeType: string }>> = {
  dockerfile: { language: 'dockerfile', mimeType: 'text/plain' },
  makefile: { language: 'makefile', mimeType: 'text/plain' },
};

function toPlatformArtifactPath(parsedPath: string): string {
  if (windowsDrivePattern.test(parsedPath)) {
    return process.platform === 'win32' ? normalize(parsedPath) : parsedPath.replace(/\\/g, '/');
  }
  return normalize(parsedPath);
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
 * Extract all local absolute file paths referenced inside a message text string:
 * - `file://` links (Markdown, angle-bracket, or bare)
 * - Bare absolute local paths inside Markdown links `[label](/abs/path)` or `[label](C:/abs/path)`
 */
export function extractFileUrlsFromText(text: string): string[] {
  if (!text) return [];
  const hasFileScheme = text.toLowerCase().includes('file://');
  const hasMarkdownLink = text.includes('](');
  if (!hasFileScheme && !hasMarkdownLink) return [];

  const found = new Set<string>();
  const addCandidate = (raw: string) => {
    let candidate = raw.trim();
    while (candidate && /[.,;:!?'"`)\]}。，；）】]$/.test(candidate)) {
      const parsed = parseFileLink(candidate);
      if (parsed && !/[.,;:!?'"`)\]}。，；）】]$/.test(parsed.path)) {
        found.add(toPlatformArtifactPath(parsed.path));
        return;
      }
      candidate = candidate.slice(0, -1);
    }
    const parsed = parseFileLink(candidate);
    if (parsed) found.add(toPlatformArtifactPath(parsed.path));
  };

  // 1. Markdown links: [label](file:///path#L10-L20), [label](/abs/path:42), [label](</abs/with space.pdf>)
  if (hasMarkdownLink) {
    for (const dest of extractMarkdownLinkDestinations(text)) {
      const parsed = parseFileLink(dest);
      if (parsed) found.add(toPlatformArtifactPath(parsed.path));
    }
  }

  if (hasFileScheme) {
    // 2. Angle-bracket links: <file:///path>
    for (const match of text.matchAll(/<(file:\/\/[^>\s]+)>/gi)) {
      if (match[1]) addCandidate(match[1]);
    }
    // 3. Bare file:// references
    for (const match of text.matchAll(/file:\/\/[^\s<>"'`)\]]+/gi)) {
      if (match[0]) addCandidate(match[0]);
    }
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

function classifyArtifact(filePath: string): {
  kind: SessionArtifactKind;
  mimeType: string;
  language?: string;
  maxBytes: number;
} {
  const name = basename(filePath);
  const ext = extname(name).toLowerCase();
  if (ext === '.pdf') {
    return {
      kind: 'pdf',
      mimeType: 'application/pdf',
      maxBytes: artifactLimits.pdfBytes,
    };
  }
  if (Object.hasOwn(imageMimeByExt, ext)) {
    return { kind: 'image', mimeType: imageMimeByExt[ext], maxBytes: artifactLimits.imageBytes };
  }
  if (ext === '.html' || ext === '.htm') {
    return {
      kind: 'html',
      mimeType: 'text/html',
      language: 'html',
      maxBytes: artifactLimits.textBytes,
    };
  }
  if (ext === '.md' || ext === '.markdown' || ext === '.mdx') {
    return {
      kind: 'markdown',
      mimeType: 'text/markdown',
      language: 'markdown',
      maxBytes: artifactLimits.textBytes,
    };
  }
  if (Object.hasOwn(codeLanguageByExt, ext)) {
    return {
      kind: 'code',
      ...codeLanguageByExt[ext],
      maxBytes: artifactLimits.textBytes,
    };
  }
  const lowerName = name.toLowerCase();
  if (Object.hasOwn(codeLanguageByName, lowerName)) {
    return {
      kind: 'code',
      ...codeLanguageByName[lowerName],
      maxBytes: artifactLimits.textBytes,
    };
  }
  return { kind: 'text', mimeType: 'text/plain', maxBytes: artifactLimits.textBytes };
}

function formatLimitLabel(kind: SessionArtifactKind): string {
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
 * Defense-in-depth reader for session-referenced file artifacts:
 * 1) Strict session-message whitelist (no arbitrary cwd probing).
 * 2) Pre- and post-`realpath` sensitive-file hard blacklist (blocks symlink evasion).
 * 3) Regular-file verification via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstat().isFile()`.
 * 4) Strict size limits (2 MiB text/HTML/MD/code, 5 MiB raster images, 20 MiB PDF).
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
  for (const ref of referencedPaths) {
    if (isSensitiveArtifactPath(ref)) continue;
    try {
      const resolved = await realpath(ref);
      if (!isSensitiveArtifactPath(resolved)) allowedRealPaths.add(resolved);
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

  if (isSensitiveArtifactPath(targetRealPath)) {
    throw new PierError('artifact_forbidden', '禁止预览敏感文件或密钥路径。', 403);
  }
  if (!allowedRealPaths.has(targetRealPath)) {
    throw new PierError('artifact_not_referenced', '仅允许预览该会话消息中真实引用过的文件。', 403);
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(targetRealPath, openFlags);
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
    if (code === 'EISDIR' || code === 'ELOOP' || code === 'ENXIO') {
      throw new PierError('artifact_not_regular_file', '仅支持预览常规文件。', 403);
    }
    throw new PierError('artifact_unavailable', '无法读取目标产物文件。', 404);
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new PierError('artifact_not_regular_file', '仅支持预览常规文件。', 403);
    }
    const spec = classifyArtifact(targetRealPath);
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
  } finally {
    await handle.close();
  }
}
