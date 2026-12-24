const controlCharPattern = /[\u0000-\u001f\u007f]/;
const windowsDrivePattern = /^[A-Za-z]:[\\/]/;
const windowsRootPattern = /^[A-Za-z]:[\\/]?$/;
const windowsSystemPrefixPattern = /^[a-z]:\/windows(?:\/|$)/;
const windowsUsersDirPattern = /^[a-z]:\/users$/;

const sensitiveDirSegments = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.codex', '.claude']);

/** Recursive system path prefixes strictly forbidden (exact directory AND all descendants). */
const sensitiveSystemPrefixes = [
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/run',
  '/var/run',
  '/private/var/run',
] as const;

/** Broad top-level directories that must never become a browsable sandbox root. */
const broadTopLevelPosixDirs = new Set([
  '/home',
  '/users',
  '/tmp',
  '/private/tmp',
  '/var',
  '/private/var',
  '/usr',
]);

const sensitiveConfigDirFiles: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['.docker', new Set(['config.json'])],
  ['.git', new Set(['config', 'credentials'])],
  ['ai-pier', new Set(['providers.json', 'token', 'devices.db', 'events.db', 'journal.db'])],
  ['.ai-pier', new Set(['providers.json', 'token', 'devices.db', 'events.db', 'journal.db'])],
  ['.gemini', new Set(['oauth_creds.json', 'google_accounts.json', 'settings.json'])],
  ['gh', new Set(['hosts.yml'])],
]);

function normalizePosixSlashes(input: string): string {
  let posix = input.replace(/\\/g, '/');
  while (posix.length > 1 && posix.endsWith('/') && !/^[A-Za-z]:\/$/.test(posix)) {
    posix = posix.slice(0, -1);
  }
  return posix;
}

function matchesPosixPrefix(posixLower: string, prefix: string): boolean {
  return posixLower === prefix || posixLower.startsWith(`${prefix}/`);
}

export function isRootArtifactPath(targetPath: string): boolean {
  const normalized = normalizePosixSlashes(targetPath.trim());
  return normalized === '/' || windowsRootPattern.test(normalized);
}

/**
 * Exact match against overly broad top-level directories (`/tmp`, `/var`, `/home`, `/Users`,
 * `/usr`, `C:\Users`, etc.) that must not become browsable directory sandbox roots, while still
 * allowing explicit child project directories or individual files beneath them.
 */
export function isBroadStaticDirectoryPath(filePath: string): boolean {
  const posixLower = normalizePosixSlashes(filePath.trim()).toLowerCase();
  if (broadTopLevelPosixDirs.has(posixLower)) return true;
  if (windowsUsersDirPattern.test(posixLower)) return true;
  return false;
}

/** Hard blacklist for credentials, keys, env files, and recursive sensitive system prefixes. */
export function isSensitiveArtifactPath(filePath: string): boolean {
  const posixLower = normalizePosixSlashes(filePath).toLowerCase();
  if (windowsSystemPrefixPattern.test(posixLower)) return true;
  for (const prefix of sensitiveSystemPrefixes) {
    if (matchesPosixPrefix(posixLower, prefix)) return true;
  }

  const segments = posixLower.split('/').filter(Boolean);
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

/** Validate an absolute, non-root, non-sensitive, traversal-free artifact path (cross-platform). */
export function isValidArtifactSchemaPath(value: string): boolean {
  if (!value || controlCharPattern.test(value)) return false;
  if (value.startsWith('//') || value.startsWith('\\\\')) return false;
  const isWin = windowsDrivePattern.test(value);
  const isPosix = value.startsWith('/');
  if (!isWin && !isPosix) return false;

  const segments = value.replace(/\\/g, '/').split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return false;
  }
  if (isRootArtifactPath(value)) return false;
  if (isSensitiveArtifactPath(value)) return false;
  return true;
}

/** Validate a single directory entry basename (non-empty, not `.`/`..`, no slashes or control chars). */
export function isValidArtifactEntryName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (controlCharPattern.test(name)) return false;
  if (name.includes('/') || name.includes('\\')) return false;
  return true;
}

/** Strict ancestor check for cross-platform canonical paths validated by `isValidArtifactSchemaPath`. */
export function isStrictAncestorArtifactPath(parentPath: string, childPath: string): boolean {
  if (!isValidArtifactSchemaPath(parentPath) || !isValidArtifactSchemaPath(childPath)) {
    return false;
  }
  const parent = normalizePosixSlashes(parentPath);
  const child = normalizePosixSlashes(childPath);
  if (parent === child) return false;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}
