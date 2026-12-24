export const artifactLimits = {
  textBytes: 2 * 1024 * 1024,
  imageBytes: 5 * 1024 * 1024,
  pdfBytes: 20 * 1024 * 1024,
  directoryEntries: 200,
  directoryScanLimit: 2000,
  directorySymlinkResolveLimit: 200,
} as const;

export type SessionFileArtifactKind = 'html' | 'markdown' | 'code' | 'image' | 'pdf' | 'text';
export type SessionArtifactKind = SessionFileArtifactKind | 'directory';

export interface SessionArtifactDirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
  size?: number;
  updatedAt?: string;
}

export interface SessionFileArtifact {
  path: string;
  name: string;
  kind: SessionFileArtifactKind;
  mimeType: string;
  language?: string;
  size: number;
  truncated?: boolean;
  content?: string;
  dataBase64?: string;
}

export interface SessionDirectoryArtifact {
  path: string;
  name: string;
  kind: 'directory';
  entries: SessionArtifactDirectoryEntry[];
  totalCount: number;
  truncated: boolean;
  parentPath?: string;
}

export type SessionArtifact = SessionFileArtifact | SessionDirectoryArtifact;

export type FileLinkIconKind =
  | 'html'
  | 'code'
  | 'markdown'
  | 'image'
  | 'pdf'
  | 'directory'
  | 'file';

export interface ArtifactClassification {
  kind: SessionFileArtifactKind;
  mimeType: string;
  language?: string;
  maxBytes: number;
}

export const imageMimeByExt: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

export const htmlExtensions = new Set(['.html', '.htm']);
export const markdownExtensions = new Set(['.md', '.markdown', '.mdx']);
export const plainDocumentIconExtensions = new Set(['.txt', '.rst']);
export const pdfExtensions = new Set(['.pdf']);

export const codeLanguageByExt: Readonly<Record<string, { language: string; mimeType: string }>> = {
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

export const codeLanguageByName: Readonly<Record<string, { language: string; mimeType: string }>> =
  {
    dockerfile: { language: 'dockerfile', mimeType: 'text/plain' },
    makefile: { language: 'makefile', mimeType: 'text/plain' },
  };

function extractFileNameAndExt(nameOrPath: string): { lowerName: string; ext: string } {
  const normalized = nameOrPath.trim().replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const lowerName = base.toLowerCase();
  const dot = lowerName.lastIndexOf('.');
  const ext = dot > 0 ? lowerName.slice(dot) : '';
  return { lowerName, ext };
}

/** Single source of truth for classifying session artifacts (kind, MIME, language, byte cap). */
export function classifyArtifactMetadata(nameOrPath: string): ArtifactClassification {
  const { lowerName, ext } = extractFileNameAndExt(nameOrPath);
  if (pdfExtensions.has(ext)) {
    return {
      kind: 'pdf',
      mimeType: 'application/pdf',
      maxBytes: artifactLimits.pdfBytes,
    };
  }
  if (Object.hasOwn(imageMimeByExt, ext)) {
    return {
      kind: 'image',
      mimeType: imageMimeByExt[ext],
      maxBytes: artifactLimits.imageBytes,
    };
  }
  if (htmlExtensions.has(ext)) {
    return {
      kind: 'html',
      mimeType: 'text/html',
      language: 'html',
      maxBytes: artifactLimits.textBytes,
    };
  }
  if (markdownExtensions.has(ext)) {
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
  if (Object.hasOwn(codeLanguageByName, lowerName)) {
    return {
      kind: 'code',
      ...codeLanguageByName[lowerName],
      maxBytes: artifactLimits.textBytes,
    };
  }
  return {
    kind: 'text',
    mimeType: 'text/plain',
    maxBytes: artifactLimits.textBytes,
  };
}

/** Single source of truth for inline file chip & side-pane icon classification. */
export function classifyFileLinkIcon(name: string): FileLinkIconKind {
  const trimmed = name.trim();
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return 'directory';
  const { ext } = extractFileNameAndExt(trimmed);
  const spec = classifyArtifactMetadata(trimmed);
  if (spec.kind === 'html') return 'html';
  if (spec.kind === 'pdf') return 'pdf';
  if (spec.kind === 'image') return 'image';
  if (spec.kind === 'markdown' || plainDocumentIconExtensions.has(ext)) return 'markdown';
  if (spec.kind === 'code') return 'code';
  return 'file';
}
