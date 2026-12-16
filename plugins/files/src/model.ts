export const filesLimits = {
  /** Default single-file read and write ceiling (1 MiB). */
  defaultMaxReadBytes: 1024 * 1024,
  /** Maximum configurable single-file read/write limit (4 MiB). */
  maxConfigurableReadBytes: 4 * 1024 * 1024,
  /** Bytes inspected to detect binary files without loading large payloads into memory. */
  binaryProbeBytes: 8192,
  /** Default and max entries returned per directory listing. */
  defaultMaxEntries: 500,
  maxEntriesCeiling: 2000,
  /** Default and max recursive tree depth for listDir. */
  defaultTreeDepth: 1,
  maxTreeDepth: 6,
  /** Search bounds to keep cross-device queries responsive. */
  defaultSearchLimit: 50,
  maxSearchLimit: 200,
  maxSearchQueryChars: 256,
  maxSearchContentBytes: 256 * 1024,
  maxSearchScannedFiles: 5000,
  maxSearchPreviewChars: 200,
  /** Relative path character limit. */
  maxPathChars: 2048,
} as const;

export interface FilesPluginOptions {
  /** Maximum single-file read/write size in bytes (default 1 MiB, max 4 MiB). */
  maxReadBytes?: number;
  /** Optional explicit allowed root directories for direct root access or additional confinement. */
  allowedRoots?: readonly string[];
  /** RPC timeout in milliseconds for remote device calls (default 30_000). */
  rpcTimeoutMs?: number;
}

export type FileEntryKind = 'directory' | 'file' | 'symlink';

export interface FileTreeEntry {
  name: string;
  relPath: string;
  absolutePath: string;
  kind: FileEntryKind;
  size: number;
  mtimeMs: number;
  isSymlink: boolean;
  escaped?: boolean;
  children?: FileTreeEntry[];
  truncated?: boolean;
}

export interface NodeListDirParams {
  root: string;
  path?: string;
  depth?: number;
  maxEntries?: number;
}

export interface NodeListDirResult {
  root: string;
  path: string;
  absolutePath: string;
  entries: FileTreeEntry[];
  truncated: boolean;
}

export interface FilesTreeResponse extends NodeListDirResult {
  deviceId: string;
  deviceName: string;
  local: boolean;
}

export interface NodeStatParams {
  root: string;
  path: string;
  maxBytes?: number;
}

export interface NodeStatResult {
  root: string;
  relPath: string;
  absolutePath: string;
  name: string;
  kind: 'directory' | 'file';
  size: number;
  mtimeMs: number;
  updatedAt: string;
  isSymlink: boolean;
  isBinary?: boolean;
  mimeType?: string;
  language?: string;
  tooLarge?: boolean;
}

export interface FilesStatResponse extends NodeStatResult {
  deviceId: string;
  deviceName: string;
  local: boolean;
}

export interface NodeReadFileParams {
  root: string;
  path: string;
  maxBytes?: number;
}

export interface NodeReadFileResult {
  root: string;
  relPath: string;
  absolutePath: string;
  name: string;
  size: number;
  mtimeMs: number;
  updatedAt: string;
  isBinary: boolean;
  editable: boolean;
  mimeType: string;
  language: string;
  content: string | null;
  lineCount: number;
  previewHint?: string;
}

export interface FilesReadResponse extends NodeReadFileResult {
  deviceId: string;
  deviceName: string;
  local: boolean;
}

export interface NodeWriteFileParams {
  root: string;
  path: string;
  content: string;
  expectedMtimeMs?: number;
  createParents?: boolean;
  maxBytes?: number;
}

export interface NodeWriteFileResult {
  root: string;
  relPath: string;
  absolutePath: string;
  name: string;
  size: number;
  mtimeMs: number;
  updatedAt: string;
  lineCount: number;
}

export interface FilesWriteInput {
  sessionId?: string;
  deviceId?: string;
  root?: string;
  path: string;
  content: string;
  expectedMtimeMs?: number;
  createParents?: boolean;
}

export interface FilesWriteResponse extends NodeWriteFileResult {
  deviceId: string;
  deviceName: string;
  local: boolean;
}

export type FileSearchMode = 'name' | 'content' | 'all';

export interface NodeSearchFilesParams {
  root: string;
  path?: string;
  query: string;
  mode?: FileSearchMode;
  limit?: number;
}

export interface FileSearchMatch {
  relPath: string;
  absolutePath: string;
  name: string;
  kind: 'file' | 'directory';
  matchType: 'name' | 'content';
  line?: number;
  column?: number;
  preview?: string;
  size?: number;
  mtimeMs?: number;
}

export interface NodeSearchFilesResult {
  root: string;
  query: string;
  mode: FileSearchMode;
  results: FileSearchMatch[];
  truncated: boolean;
  scannedFiles: number;
}

export interface FilesSearchResponse extends NodeSearchFilesResult {
  deviceId: string;
  deviceName: string;
  local: boolean;
}

export interface FilesContextResponse {
  sessionId?: string;
  deviceId: string;
  deviceName: string;
  local: boolean;
  online: boolean;
  root: string;
  canWrite: boolean;
  maxReadBytes: number;
  pluginAvailable: boolean;
}

export interface FilesTargetQuery {
  sessionId?: string;
  deviceId?: string;
  root?: string;
}

const extensionLanguageMap: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mdx': 'markdown',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.conf': 'ini',
  '.env': 'dotenv',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.fish': 'bash',
  '.py': 'python',
  '.rb': 'ruby',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'kotlin',
  '.swift': 'swift',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.php': 'php',
  '.sql': 'sql',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.dockerfile': 'dockerfile',
  '.txt': 'plaintext',
  '.log': 'plaintext',
};

const binaryMimeByExt: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz',
  '.7z': 'application/x-7z-compressed',
  '.wasm': 'application/wasm',
  '.sqlite': 'application/vnd.sqlite3',
  '.sqlite3': 'application/vnd.sqlite3',
  '.db': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.exe': 'application/octet-stream',
  '.dll': 'application/octet-stream',
  '.so': 'application/octet-stream',
  '.dylib': 'application/octet-stream',
  '.o': 'application/octet-stream',
  '.a': 'application/octet-stream',
  '.class': 'application/java-vm',
  '.jar': 'application/java-archive',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function extractLowerExtension(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) return '';
  return lower.slice(dot);
}

export function detectLanguage(name: string): string {
  const lower = name.toLowerCase();
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'dockerfile';
  if (lower === 'makefile' || lower === 'gnumakefile') return 'makefile';
  const ext = extractLowerExtension(lower);
  if (ext && Object.hasOwn(extensionLanguageMap, ext)) {
    return extensionLanguageMap[ext];
  }
  return 'plaintext';
}

export function knownBinaryMime(name: string): string | undefined {
  const ext = extractLowerExtension(name);
  if (ext && Object.hasOwn(binaryMimeByExt, ext)) {
    return binaryMimeByExt[ext];
  }
  return undefined;
}

export function detectTextMime(name: string): string {
  const ext = extractLowerExtension(name);
  switch (ext) {
    case '.json':
    case '.jsonc':
      return 'application/json';
    case '.md':
    case '.markdown':
    case '.mdx':
      return 'text/markdown';
    case '.html':
    case '.htm':
      return 'text/html';
    case '.css':
      return 'text/css';
    case '.xml':
    case '.svg':
      return 'application/xml';
    case '.js':
    case '.mjs':
    case '.cjs':
    case '.jsx':
      return 'text/javascript';
    case '.ts':
    case '.mts':
    case '.cts':
    case '.tsx':
      return 'text/typescript';
    case '.yml':
    case '.yaml':
      return 'text/yaml';
    default:
      return 'text/plain';
  }
}

export function formatFileUri(absolutePath: string, startLine?: number, endLine?: number): string {
  const normalized = absolutePath.replace(/\\/g, '/');
  const prefixed = normalized.startsWith('/') ? normalized : '/' + normalized;
  const encoded = prefixed
    .split('/')
    .map((segment, index) => (index === 0 ? '' : encodeURIComponent(segment)))
    .join('/');
  let hash = '';
  if (startLine !== undefined && startLine >= 1) {
    hash =
      endLine !== undefined && endLine > startLine
        ? `#L${Math.floor(startLine)}-L${Math.floor(endLine)}`
        : `#L${Math.floor(startLine)}`;
  }
  return `file://${encoded}${hash}`;
}

export function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}
