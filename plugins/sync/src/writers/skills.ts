import { lstat, readdir, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  canonicalizePayload,
  normalizeLineEndings,
  syncAssetKeyPattern,
  type SkillFile,
  type SkillPayload,
} from '../model.ts';
import { assertNoSymlinkEscape, assertSafeRelativePath } from '../security.ts';
import { atomicWriteFile, safeReadFile, safeRemoveFile } from './index.ts';

export const SKILL_MANIFEST_FILE = '.pier-sync-manifest.json';

export interface SkillManifestEntry {
  files: string[];
  description?: string;
}

export interface SkillsManifest {
  version: 1;
  skills: Record<string, SkillManifestEntry>;
}

export interface SkillRollbackFileEntry {
  relPath: string;
  beforeContent: string | null;
  afterContent: string | null;
}

export interface SkillRollbackSnapshot {
  kind: 'skills-dir';
  skillsRoot: string;
  skillKey: string;
  beforeManifestEntry: SkillManifestEntry | null;
  afterManifestEntry: SkillManifestEntry | null;
  files: SkillRollbackFileEntry[];
}

export async function readSkillsManifest(skillsRoot: string): Promise<SkillsManifest> {
  const manifestPath = join(skillsRoot, SKILL_MANIFEST_FILE);
  const raw = await safeReadFile(skillsRoot, manifestPath);
  if (raw === null) return { version: 1, skills: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    const obj = parsed as Record<string, unknown>;
    const skills: Record<string, SkillManifestEntry> = {};
    if (obj.skills && typeof obj.skills === 'object' && !Array.isArray(obj.skills)) {
      for (const [k, v] of Object.entries(obj.skills as Record<string, unknown>)) {
        if (!syncAssetKeyPattern.test(k) || !v || typeof v !== 'object') continue;
        const entry = v as Record<string, unknown>;
        const files = Array.isArray(entry.files)
          ? entry.files
              .filter((x): x is string => typeof x === 'string')
              .map(assertSafeRelativePath)
          : [];
        skills[k] = {
          files: [...new Set(files)].sort(),
          ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
        };
      }
    }
    return { version: 1, skills };
  } catch (err) {
    if (err instanceof PierError) throw err;
    throw new PierError('corrupt_config', `Skill 清单文件损坏：${manifestPath}`, 409);
  }
}

export async function writeSkillsManifest(
  skillsRoot: string,
  manifest: SkillsManifest,
): Promise<void> {
  const manifestPath = join(skillsRoot, SKILL_MANIFEST_FILE);
  await atomicWriteFile(skillsRoot, manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

export async function readManagedSkill(
  skillsRoot: string,
  skillKey: string,
  manifest: SkillsManifest,
): Promise<{ managed: boolean; present: boolean; payload?: SkillPayload }> {
  if (!syncAssetKeyPattern.test(skillKey)) {
    throw new PierError('invalid_request', `非法 Skill key：${skillKey}`, 400);
  }
  const skillDir = join(skillsRoot, skillKey);
  const entry = manifest.skills[skillKey];

  if (!entry) {
    // Check if an unmanaged directory/file already exists at skillDir
    try {
      const st = await lstat(skillDir);
      if (st.isSymbolicLink()) {
        throw new PierError('symlink_escape', `Skill 目录不得为软链接：${skillDir}`, 400);
      }
      // Check if SKILL.md exists inside unmanaged dir
      const skillMdPath = join(skillDir, 'SKILL.md');
      const content = await safeReadFile(skillsRoot, skillMdPath);
      if (content !== null) {
        return {
          managed: false,
          present: true,
          payload: canonicalizePayload('skill', {
            files: [{ path: 'SKILL.md', content }],
          }) as SkillPayload,
        };
      }
      return { managed: false, present: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { managed: false, present: false };
      }
      throw err;
    }
  }

  // Managed skill: read ONLY registered relative paths!
  const files: SkillFile[] = [];
  for (const relPath of entry.files) {
    const safeRel = assertSafeRelativePath(relPath);
    const absPath = join(skillDir, safeRel);
    const content = await safeReadFile(skillsRoot, absPath);
    if (content !== null) {
      files.push({ path: safeRel, content });
    }
  }

  if (files.length === 0) {
    return { managed: true, present: false };
  }
  // If SKILL.md was removed locally by user, treat as deleted/missing
  if (!files.some((f) => f.path === 'SKILL.md')) {
    return { managed: true, present: false };
  }

  const payload = canonicalizePayload('skill', {
    ...(entry.description ? { description: entry.description } : {}),
    files,
  }) as SkillPayload;
  return { managed: true, present: true, payload };
}

async function cleanupEmptyDirs(skillsRoot: string, startDir: string): Promise<void> {
  const absRoot = resolve(skillsRoot);
  let cur = resolve(startDir);
  while (cur !== absRoot && cur.startsWith(absRoot + '/')) {
    try {
      const entries = await readdir(cur);
      if (entries.length > 0) break;
      await rmdir(cur);
      cur = dirname(cur);
    } catch {
      break;
    }
  }
}

export async function writeManagedSkill(
  skillsRoot: string,
  skillKey: string,
  payload: SkillPayload | null,
): Promise<SkillRollbackSnapshot> {
  if (!syncAssetKeyPattern.test(skillKey)) {
    throw new PierError('invalid_request', `非法 Skill key：${skillKey}`, 400);
  }
  const manifest = await readSkillsManifest(skillsRoot);
  const beforeEntry = manifest.skills[skillKey]
    ? {
        files: [...manifest.skills[skillKey].files],
        ...(manifest.skills[skillKey].description
          ? { description: manifest.skills[skillKey].description }
          : {}),
      }
    : null;
  const skillDir = join(skillsRoot, skillKey);

  // Validate all incoming paths BEFORE touching disk
  const nextFilesMap = new Map<string, string>();
  if (payload !== null) {
    for (const file of payload.files) {
      const safeRel = assertSafeRelativePath(file.path);
      const absPath = join(skillDir, safeRel);
      await assertNoSymlinkEscape(skillsRoot, absPath);
      // If file is NOT previously managed, verify we don't clobber an unmanaged existing file!
      const wasManaged = beforeEntry?.files.includes(safeRel) ?? false;
      if (!wasManaged) {
        try {
          const st = await lstat(absPath);
          if (st.isSymbolicLink()) {
            throw new PierError('symlink_escape', `Skill 文件为软链接，拒绝写入：${absPath}`, 400);
          }
          throw new PierError(
            'unmanaged_collision',
            `目标路径已存在未托管文件 ${skillKey}/${safeRel}，已拒绝覆盖。`,
            409,
          );
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      nextFilesMap.set(safeRel, normalizeLineEndings(file.content));
    }
  }

  const allPaths = new Set<string>([...(beforeEntry?.files ?? []), ...nextFilesMap.keys()]);
  const rollbackFiles: SkillRollbackFileEntry[] = [];

  for (const relPath of [...allPaths].sort()) {
    const absPath = join(skillDir, relPath);
    const beforeContent = await safeReadFile(skillsRoot, absPath);
    const afterContent = nextFilesMap.has(relPath) ? nextFilesMap.get(relPath)! : null;

    if (afterContent !== null) {
      await atomicWriteFile(skillsRoot, absPath, afterContent);
    } else {
      await safeRemoveFile(skillsRoot, absPath);
      await cleanupEmptyDirs(skillsRoot, dirname(absPath));
    }

    rollbackFiles.push({ relPath, beforeContent, afterContent });
  }

  const afterEntry: SkillManifestEntry | null =
    payload !== null
      ? {
          files: [...nextFilesMap.keys()].sort(),
          ...(payload.description ? { description: payload.description } : {}),
        }
      : null;

  if (afterEntry) {
    manifest.skills[skillKey] = afterEntry;
  } else {
    delete manifest.skills[skillKey];
    await cleanupEmptyDirs(skillsRoot, skillDir);
  }
  await writeSkillsManifest(skillsRoot, manifest);

  return {
    kind: 'skills-dir',
    skillsRoot,
    skillKey,
    beforeManifestEntry: beforeEntry,
    afterManifestEntry: afterEntry,
    files: rollbackFiles,
  };
}

export async function rollbackManagedSkill(snapshot: SkillRollbackSnapshot): Promise<void> {
  const skillDir = join(snapshot.skillsRoot, snapshot.skillKey);
  // First verify NO managed file was modified after apply
  for (const file of snapshot.files) {
    const safeRel = assertSafeRelativePath(file.relPath);
    const absPath = join(skillDir, safeRel);
    const current = await safeReadFile(snapshot.skillsRoot, absPath);
    const normalizedCurrent = current !== null ? normalizeLineEndings(current) : null;
    const normalizedAfter =
      file.afterContent !== null ? normalizeLineEndings(file.afterContent) : null;
    if (normalizedCurrent !== normalizedAfter) {
      throw new PierError(
        'rollback_conflict',
        `Skill 受管文件 ${snapshot.skillKey}/${safeRel} 在应用后被手工修改，已拒绝覆盖回滚。`,
        409,
      );
    }
  }

  // Restore ONLY the managed files (unmanaged files added by user remain untouched!)
  for (const file of snapshot.files) {
    const safeRel = assertSafeRelativePath(file.relPath);
    const absPath = join(skillDir, safeRel);
    if (file.beforeContent !== null) {
      await atomicWriteFile(snapshot.skillsRoot, absPath, file.beforeContent);
    } else {
      await safeRemoveFile(snapshot.skillsRoot, absPath);
      await cleanupEmptyDirs(snapshot.skillsRoot, dirname(absPath));
    }
  }

  const manifest = await readSkillsManifest(snapshot.skillsRoot);
  if (snapshot.beforeManifestEntry) {
    manifest.skills[snapshot.skillKey] = snapshot.beforeManifestEntry;
  } else {
    delete manifest.skills[snapshot.skillKey];
    await cleanupEmptyDirs(snapshot.skillsRoot, skillDir);
  }
  await writeSkillsManifest(snapshot.skillsRoot, manifest);
}
