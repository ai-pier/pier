import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { DirectoryEntry, DirectoryListing } from '@ai-pier/core';

const ignoredNames = new Set([
  'node_modules',
  'Library',
  'Pictures',
  'Movies',
  'Music',
  'Applications',
  'Public',
  'Trash',
  '__pycache__',
  'dist',
  'build',
  'target',
]);

const projectContainers = new Set([
  'projects',
  'Projects',
  'workspace',
  'workspaces',
  'code',
  'Code',
  'dev',
  'src',
  'repos',
  'github',
  'work',
]);

async function isGitRepo(dirPath: string): Promise<boolean> {
  try {
    await stat(join(dirPath, '.git'));
    return true;
  } catch {
    return false;
  }
}

async function listSubdirectories(
  dirPath: string,
  prefix?: string,
  limit = 80,
): Promise<DirectoryEntry[]> {
  let dirents;
  try {
    dirents = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const needle = prefix?.toLocaleLowerCase();
  const candidates: { name: string; full: string }[] = [];
  for (const entry of dirents) {
    if (entry.name.startsWith('.')) continue;
    if (!needle && ignoredNames.has(entry.name)) continue;
    if (needle && !entry.name.toLocaleLowerCase().startsWith(needle)) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await stat(join(dirPath, entry.name))).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    candidates.push({ name: entry.name, full: join(dirPath, entry.name) });
    if (candidates.length >= limit) break;
  }
  const checked = await Promise.all(
    candidates.map(async ({ name, full }) => ({
      path: full,
      name,
      isRepo: await isGitRepo(full),
    })),
  );
  checked.sort((a, b) => {
    if (a.isRepo !== b.isRepo) return a.isRepo ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return checked;
}

export async function listLocalDirectories(requestedPath?: string): Promise<DirectoryListing> {
  const rawHome = homedir();
  const home = await realpath(rawHome).catch(() => rawHome);
  const trimmed = requestedPath?.trim();

  if (!trimmed) {
    const entries = await listSubdirectories(home);
    const seen = new Set<string>();
    const suggested: DirectoryEntry[] = [];
    const addSuggested = (item: DirectoryEntry) => {
      if (seen.has(item.path) || suggested.length >= 30) return;
      seen.add(item.path);
      suggested.push(item);
    };
    for (const entry of entries) {
      if (entry.isRepo) addSuggested(entry);
    }
    const containers = entries.filter((entry) => projectContainers.has(entry.name)).slice(0, 6);
    const nestedLists = await Promise.all(
      containers.map((container) => listSubdirectories(container.path, undefined, 30)),
    );
    for (const nested of nestedLists) {
      for (const entry of nested) {
        if (entry.isRepo) addSuggested(entry);
      }
    }
    const parent = dirname(home);
    return {
      home,
      current: home,
      ...(parent !== home && { parent }),
      entries,
      suggested,
    };
  }

  const expanded =
    trimmed === '~'
      ? home
      : trimmed.startsWith('~/')
        ? join(home, trimmed.slice(2))
        : resolve(home, trimmed);

  let targetIsDir = false;
  try {
    targetIsDir = (await stat(expanded)).isDirectory();
  } catch {
    targetIsDir = false;
  }

  if (targetIsDir) {
    const canonical = await realpath(expanded).catch(() => expanded);
    const entries = await listSubdirectories(canonical);
    const parent = dirname(canonical);
    return {
      home,
      current: canonical,
      ...(parent !== canonical && { parent }),
      entries,
    };
  }

  const parentDir = dirname(expanded);
  const partial = basename(expanded);
  const entries = await listSubdirectories(parentDir, partial);
  const grandParent = dirname(parentDir);
  return {
    home,
    current: parentDir,
    ...(grandParent !== parentDir && { parent: grandParent }),
    entries,
  };
}
