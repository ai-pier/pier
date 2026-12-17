import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export function isWindowsDevice(name: string) {
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}

export function validateSkillReferencePath(relPath: string, platform = process.platform): string {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.startsWith('/') ||
    relPath.endsWith('/') ||
    relPath.includes('\\') ||
    relPath.includes('\0') ||
    isAbsolute(relPath)
  ) {
    throw new Error('Invalid plugin skill reference path: ' + String(relPath));
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      (platform === 'win32' &&
        (/[<>:"|?*\x00-\x1f]|[. ]$/.test(segment) || isWindowsDevice(segment)))
    ) {
      throw new Error('Invalid plugin skill reference path: ' + relPath);
    }
  }
  const syntheticRoot = resolve(sep, 'pier-skill-refs');
  const resolved = resolve(syntheticRoot, relPath);
  const rel = relative(syntheticRoot, resolved);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Invalid plugin skill reference path: ' + relPath);
  }
  return relPath;
}

export function skillPathKey(path: string, platform = process.platform) {
  return platform === 'win32' ? path.toLowerCase() : path;
}

export function skillText(content: string) {
  return content.replaceAll('\r\n', '\n');
}

export function skillEntry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

// Never follow a link or junction inside a target root. A foreign entry is a
// conflict even if the destination happens to contain a valid Pier marker.
export function inspectSkillFile(file: string) {
  const parent = skillEntry(dirname(file));
  if (!parent) return 'missing';
  if (!parent.isDirectory()) return 'conflict';
  const entry = skillEntry(file);
  return entry ? (entry.isFile() ? 'regular' : 'conflict') : 'missing';
}

export async function writeSkillFile(file: string, content: string) {
  if (inspectSkillFile(file) === 'conflict')
    throw new Error('Refusing to overwrite a linked or non-regular Skill file: ' + file);
  await mkdir(dirname(file), { recursive: true });
  const temp = join(dirname(file), `.pier-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, skillText(content), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

async function referenceFiles(root: string) {
  const files = new Map<string, string>();
  const conflicts: string[] = [];
  const dirs: string[] = [];
  async function walk(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), name + '/');
      } else if (entry.isFile()) {
        files.set(skillPathKey(name), name);
      } else {
        conflicts.push('references/' + name);
      }
    }
    dirs.push(dir);
  }
  const entry = skillEntry(root);
  if (entry?.isDirectory()) await walk(root, '');
  else if (entry) conflicts.push('references');
  return { files, conflicts, dirs };
}

type References = Readonly<Record<string, string>>;

export async function compareReferences(skillDir: string, references: References) {
  const root = join(skillDir, 'references');
  const { files, conflicts } = await referenceFiles(root);
  const drift = new Set(conflicts);
  for (const [name, expected] of Object.entries(references)) {
    const key = skillPathKey(validateSkillReferencePath(name));
    const actual = files.get(key);
    if (!actual || skillText(await readFile(join(root, actual), 'utf8')) !== skillText(expected))
      drift.add('references/' + name);
    files.delete(key);
  }
  for (const extra of files.values()) drift.add('references/' + extra);
  return [...drift].sort();
}

// Only validated bundle paths reach this boundary. Inspect the entire existing
// tree before creating nested directories, so junctions cannot redirect writes.
export async function syncBundleReferences(skillDir: string, references: References) {
  const root = resolve(skillDir, 'references');
  const { files, conflicts, dirs } = await referenceFiles(root);
  if (conflicts.length) throw new Error('Unsafe Skill references: ' + conflicts.join(', '));
  for (const [name, content] of Object.entries(references)) {
    const key = skillPathKey(validateSkillReferencePath(name));
    await writeSkillFile(join(root, name), content);
    files.delete(key);
  }
  for (const extra of files.values()) await rm(join(root, extra));
  for (const dir of dirs) {
    if ((await readdir(dir)).length === 0) await rmdir(dir);
  }
}
