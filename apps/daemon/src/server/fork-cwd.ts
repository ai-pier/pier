import { realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function normalizeLexicalPath(raw: string): string {
  const unified = raw.trim().replace(/\\/g, '/');
  if (!unified) return '';
  const winDrive = /^[A-Za-z]:/.exec(unified);
  const prefix = winDrive ? winDrive[0].toUpperCase() + '/' : unified.startsWith('/') ? '/' : '';
  const body = winDrive ? unified.slice(2) : unified;
  const parts: string[] = [];
  for (const segment of body.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (!prefix) return parts.join('/');
  return parts.length > 0 ? prefix + parts.join('/') : prefix;
}

function isLexicallyWithin(candidate: string, bound: string): boolean {
  const c = normalizeLexicalPath(candidate);
  const b = normalizeLexicalPath(bound);
  if (!c || !b) return false;
  if (c === b) return true;
  const prefix = b.endsWith('/') ? b : b + '/';
  return c.startsWith(prefix);
}

/**
 * Resolve the effective working directory for a cross-runtime Fork.
 *
 * - Local targets normalize symlink-equivalent paths against `boundCwd` via
 *   `realpathSync` so sidecar runtimes never reject symlink aliases.
 * - Remote targets (`isRemote: true`) NEVER inspect the Hub filesystem; they
 *   use pure lexical containment and leave realpath validation to the remote node.
 * - When a target runtime is bound to a single workspace (`boundCwd`) and the
 *   source session lives outside it, aligns to `boundCwd` (once authorized) so
 *   switching runtimes does not fail with a 409 directory mismatch.
 */
export function resolveCrossRuntimeForkCwd(input: {
  requestedCwd?: string;
  sourceCwd: string;
  boundCwd?: string;
  isRemote?: boolean;
  authorizeDirectory?: (cwd: string) => void;
}): { cwd: string; alignedToBoundCwd: boolean } {
  const { requestedCwd, sourceCwd, boundCwd, isRemote = false, authorizeDirectory } = input;
  const candidate = requestedCwd?.trim() || sourceCwd;
  if (requestedCwd?.trim()) {
    authorizeDirectory?.(candidate);
  }
  if (!boundCwd) {
    return { cwd: candidate, alignedToBoundCwd: false };
  }
  if (isRemote) {
    if (isLexicallyWithin(candidate, boundCwd)) {
      return { cwd: candidate, alignedToBoundCwd: false };
    }
    if (requestedCwd?.trim()) {
      return { cwd: candidate, alignedToBoundCwd: false };
    }
    return { cwd: boundCwd, alignedToBoundCwd: true };
  }
  const candidateReal = safeRealpath(candidate);
  const boundReal = safeRealpath(boundCwd);
  if (candidateReal && boundReal) {
    if (candidateReal === boundReal) {
      return { cwd: boundCwd, alignedToBoundCwd: false };
    }
    const prefix = boundReal.endsWith(sep) ? boundReal : boundReal + sep;
    if (candidateReal.startsWith(prefix)) {
      const rel = relative(boundReal, candidateReal);
      return { cwd: join(boundCwd, rel), alignedToBoundCwd: false };
    }
  } else if (candidate === boundCwd) {
    return { cwd: boundCwd, alignedToBoundCwd: false };
  }
  if (requestedCwd?.trim()) {
    // Caller explicitly requested a directory outside boundCwd; let downstream validate/report it.
    return { cwd: candidate, alignedToBoundCwd: false };
  }
  authorizeDirectory?.(boundCwd);
  return { cwd: boundCwd, alignedToBoundCwd: true };
}
