import {
  parseManagedSkillMarker,
  renderManagedSkillMarkdown,
  resolvePluginSkillBundles,
  validateSkillReferencePath,
  type ResolvedPluginSkillBundle,
} from './plugins.ts';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type PierPlugin } from '@ai-pier/core/plugin';

import type { CliContext } from './cli.ts';
export type SkillTargetName = 'agents' | 'claude' | 'codex';
interface SkillTargetInfo {
  target: string;
  hostDir: string;
  skillRoot: string;
  path: string;
  fromEnv?: boolean;
}
interface SkillFingerprint {
  cli: string;
  plugins: string[];
  marker: string;
}
interface OwnedSkillBundle {
  pluginId: string;
  version: string;
  bundle: ResolvedPluginSkillBundle;
  renderedSkillMd: string;
}
export interface SkippedSkillConflict {
  name: string;
  pluginId: string;
  path: string;
  reason: string;
}
export function skillFiles(cli: CliContext) {
  const { cliVersion } = cli;
  const skillTargetSpecs: ReadonlyArray<{ name: SkillTargetName; hostRel: string }> = [
    { name: 'agents', hostRel: '.agents' },
    { name: 'claude', hostRel: '.claude' },
    { name: 'codex', hostRel: '.codex' },
  ];
  const skillMarkerPattern = /<!--\s*pier-skill:\s*cli=(\S+)\s+plugins=(\S*)\s*-->/;
  function skillTargets(
    target: SkillTargetName | 'all' = 'all',
    env: NodeJS.ProcessEnv = process.env,
  ): SkillTargetInfo[] {
    const home = env.HOME || homedir();
    const specs =
      target === 'all' ? skillTargetSpecs : skillTargetSpecs.filter((item) => item.name === target);
    const resolved: SkillTargetInfo[] = specs.map((item) => {
      const hostDir = join(home, item.hostRel);
      const skillRoot = join(hostDir, 'skills');
      return {
        target: item.name,
        hostDir,
        skillRoot,
        path: join(skillRoot, 'ai-pier', 'SKILL.md'),
      };
    });
    if (target === 'all' && env.PIER_SKILL_ROOTS?.trim()) {
      const seenRoots = new Set(resolved.map((item) => resolve(item.skillRoot)));
      for (const rawRoot of env.PIER_SKILL_ROOTS.split(',')) {
        const trimmed = rawRoot.trim();
        if (!trimmed) continue;
        if (!isAbsolute(trimmed)) {
          throw new Error('PIER_SKILL_ROOTS entries must be absolute paths: ' + trimmed);
        }
        const normalized = resolve(trimmed);
        if (seenRoots.has(normalized)) continue;
        seenRoots.add(normalized);
        resolved.push({
          target: 'custom:' + normalized,
          hostDir: normalized,
          skillRoot: normalized,
          path: join(normalized, 'ai-pier', 'SKILL.md'),
          fromEnv: true,
        });
      }
    }
    return resolved;
  }
  function currentSkillFingerprint(loaded: readonly PierPlugin[] = cli.plugins): SkillFingerprint {
    const pluginSpecs = loaded.map((p) => `${p.id}@${p.version ?? '0.0.0'}`).sort();
    const pluginsValue = pluginSpecs.length ? pluginSpecs.join(',') : 'none';
    return {
      cli: cliVersion,
      plugins: pluginSpecs,
      marker: `<!-- pier-skill: cli=${cliVersion} plugins=${pluginsValue} -->`,
    };
  }
  function parseSkillFingerprint(content: string): SkillFingerprint | undefined {
    const match = skillMarkerPattern.exec(content);
    if (!match) return undefined;
    const cli = match[1];
    const rawPlugins = match[2];
    const parsedPlugins =
      !rawPlugins || rawPlugins === 'none'
        ? []
        : rawPlugins
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
            .sort();
    const pluginsValue = parsedPlugins.length ? parsedPlugins.join(',') : 'none';
    return {
      cli,
      plugins: parsedPlugins,
      marker: `<!-- pier-skill: cli=${cli} plugins=${pluginsValue} -->`,
    };
  }
  function injectSkillMarker(markdown: string, marker: string): string {
    const header = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown);
    if (header) {
      const head = markdown.slice(0, header[0].length);
      const rest = markdown.slice(header[0].length).replace(/^\r?\n/, '');
      return `${head}\n${marker}\n\n${rest}`;
    }
    return `${marker}\n\n${markdown}`;
  }
  async function listRelativeFiles(rootDir: string, prefix = ''): Promise<string[]> {
    if (!existsSync(rootDir)) return [];
    const entries = await readdir(rootDir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(rootDir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await listRelativeFiles(full, rel)));
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
    return out.sort();
  }
  async function pruneEmptyDirs(rootDir: string): Promise<void> {
    if (!existsSync(rootDir)) return;
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const child = join(rootDir, entry.name);
      await pruneEmptyDirs(child);
      const remaining = await readdir(child);
      if (remaining.length === 0) {
        await rm(child, { recursive: true, force: true });
      }
    }
  }
  async function inspectManagedSkillOwner(
    skillDir: string,
  ): Promise<
    | { state: 'missing' }
    | { state: 'managed'; pluginId: string; version: string; marker: string; content: string }
    | { state: 'unmanaged' }
  > {
    if (!existsSync(skillDir)) return { state: 'missing' };
    const dirStat = await lstat(skillDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return { state: 'unmanaged' };
    const skillMdPath = join(skillDir, 'SKILL.md');
    if (!existsSync(skillMdPath)) return { state: 'unmanaged' };
    const fileStat = await lstat(skillMdPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return { state: 'unmanaged' };
    const content = await readFile(skillMdPath, 'utf8');
    const parsed = parseManagedSkillMarker(content);
    if (!parsed) return { state: 'unmanaged' };
    return { state: 'managed', ...parsed, content };
  }
  async function collectPluginSkillBundles(
    loaded: readonly PierPlugin[],
  ): Promise<OwnedSkillBundle[]> {
    const items: OwnedSkillBundle[] = [];
    for (const plugin of loaded) {
      if (!plugin.skills) continue;
      try {
        const bundles = await resolvePluginSkillBundles(plugin);
        const version = plugin.version ?? '0.0.0';
        for (const bundle of bundles) {
          items.push({
            pluginId: plugin.id,
            version,
            bundle,
            renderedSkillMd: renderManagedSkillMarkdown(plugin.id, version, bundle),
          });
        }
      } catch (error) {
        console.error(
          `[pier] Warning: failed to resolve skill bundles for plugin "${plugin.id}": ` +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
    return items;
  }
  async function syncBundleReferences(
    skillDir: string,
    references: Readonly<Record<string, string>>,
  ): Promise<void> {
    const refsRoot = resolve(skillDir, 'references');
    const expectedEntries = Object.entries(references);
    if (expectedEntries.length === 0) {
      if (existsSync(refsRoot)) {
        const refsStat = await lstat(refsRoot);
        if (refsStat.isDirectory() && !refsStat.isSymbolicLink()) {
          await rm(refsRoot, { recursive: true, force: true });
        }
      }
      return;
    }
    await mkdir(refsRoot, { recursive: true });
    const expectedKeys = new Set<string>();
    for (const [relPath, content] of expectedEntries) {
      validateSkillReferencePath(relPath);
      expectedKeys.add(relPath);
      const dest = resolve(refsRoot, ...relPath.split('/'));
      const rel = relative(refsRoot, dest);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error('Invalid plugin skill reference path: ' + relPath);
      }
      await mkdir(dirname(dest), { recursive: true });
      if (existsSync(dest)) {
        const st = await lstat(dest);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error('Refusing to overwrite non-regular reference file: ' + dest);
        }
      }
      await writeFile(dest, content);
    }
    const actualFiles = await listRelativeFiles(refsRoot);
    for (const existingRel of actualFiles) {
      if (!expectedKeys.has(existingRel)) {
        await rm(resolve(refsRoot, ...existingRel.split('/')), { force: true });
      }
    }
    await pruneEmptyDirs(refsRoot);
  }
  async function syncPluginSkillsInRoot(
    skillRoot: string,
    ownedBundles: readonly OwnedSkillBundle[],
    activePluginIds: ReadonlySet<string>,
  ): Promise<{ written: string[]; skipped: SkippedSkillConflict[]; removed: string[] }> {
    const written: string[] = [];
    const skipped: SkippedSkillConflict[] = [];
    const removed: string[] = [];

    for (const item of ownedBundles) {
      const skillDir = join(skillRoot, item.bundle.name);
      const skillMdPath = join(skillDir, 'SKILL.md');
      const owner = await inspectManagedSkillOwner(skillDir);
      if (owner.state === 'unmanaged') {
        skipped.push({
          name: item.bundle.name,
          pluginId: item.pluginId,
          path: skillMdPath,
          reason: 'unmanaged_existing_skill',
        });
        continue;
      }
      if (owner.state === 'managed' && owner.pluginId !== item.pluginId) {
        skipped.push({
          name: item.bundle.name,
          pluginId: item.pluginId,
          path: skillMdPath,
          reason: `owned_by_${owner.pluginId}`,
        });
        continue;
      }
      await mkdir(skillDir, { recursive: true });
      await writeFile(skillMdPath, item.renderedSkillMd);
      await syncBundleReferences(skillDir, item.bundle.references);
      written.push(skillMdPath);
    }

    if (activePluginIds.size > 0 && existsSync(skillRoot)) {
      const expectedByPlugin = new Map<string, Set<string>>();
      for (const id of activePluginIds) expectedByPlugin.set(id, new Set());
      for (const item of ownedBundles) {
        expectedByPlugin.get(item.pluginId)?.add(item.bundle.name);
      }
      const entries = await readdir(skillRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === 'ai-pier' || entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const skillDir = join(skillRoot, entry.name);
        const owner = await inspectManagedSkillOwner(skillDir);
        if (
          owner.state === 'managed' &&
          activePluginIds.has(owner.pluginId) &&
          !expectedByPlugin.get(owner.pluginId)?.has(entry.name)
        ) {
          await rm(skillDir, { recursive: true, force: true });
          removed.push(skillDir);
        }
      }
    }

    return { written, skipped, removed };
  }
  async function removeManagedPluginSkills(removedPluginId: string): Promise<string[]> {
    const removed: string[] = [];
    for (const target of skillTargets('all')) {
      if (!existsSync(target.skillRoot)) continue;
      const entries = await readdir(target.skillRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === 'ai-pier' || entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const skillDir = join(target.skillRoot, entry.name);
        const owner = await inspectManagedSkillOwner(skillDir);
        if (owner.state === 'managed' && owner.pluginId === removedPluginId) {
          await rm(skillDir, { recursive: true, force: true });
          removed.push(skillDir);
        }
      }
    }
    return removed;
  }
  async function composedSkill(loaded: readonly PierPlugin[] = cli.plugins) {
    const fp = currentSkillFingerprint(loaded);
    const baseSkill = injectSkillMarker(
      await readFile(resolveBundledSkillPath(), 'utf8'),
      fp.marker,
    );
    const parts = [baseSkill];
    for (const plugin of loaded) {
      if (plugin.skillSummary !== undefined) {
        if (plugin.skillSummary.trim()) parts.push(plugin.skillSummary);
      } else if (plugin.skill) {
        parts.push(typeof plugin.skill === 'string' ? plugin.skill : await plugin.skill());
      }
    }
    return parts.join('\n');
  }
  function resolveBundledSkillPath(): string {
    const candidates = [
      fileURLToPath(new URL('../../../skills/ai-pier/SKILL.md', import.meta.url)),
      fileURLToPath(new URL('../../skills/ai-pier/SKILL.md', import.meta.url)),
    ];
    const found = candidates.find((p) => existsSync(p));
    if (!found) {
      throw new Error('未找到内置的 ai-pier SKILL.md，请确认 @ai-pier/cli 安装完整。');
    }
    return found;
  }
  return {
    listRelativeFiles,
    skillTargets,
    currentSkillFingerprint,
    parseSkillFingerprint,
    inspectManagedSkillOwner,
    collectPluginSkillBundles,
    syncPluginSkillsInRoot,
    removeManagedPluginSkills,
    composedSkill,
    resolveBundledSkillPath,
  };
}
