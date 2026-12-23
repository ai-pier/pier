import type { ResolvedPluginSkillBundle } from './plugins.ts';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PierPlugin } from '@ai-pier/core/plugin';

import {
  compareReferences,
  inspectSkillFile,
  skillEntry,
  skillPathKey,
  skillText,
  syncBundleReferences,
  writeSkillFile,
} from './skill-disk.ts';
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
export interface SkillSyncError {
  target: string;
  path: string;
  error: string;
}
export interface SyncInstalledSkillsResult {
  refreshed: string[];
  removed: string[];
  unchanged: string[];
  skipped: SkippedSkillConflict[];
  errors: SkillSyncError[];
}
export function skillFiles(cli: Pick<CliContext, 'cliVersion' | 'plugins'>) {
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
    opts: { includeHomeTargets?: boolean } = {},
  ): SkillTargetInfo[] {
    const includeHomeTargets = opts.includeHomeTargets ?? true;
    const home = homedir();
    const specs = includeHomeTargets
      ? target === 'all'
        ? skillTargetSpecs
        : skillTargetSpecs.filter((item) => item.name === target)
      : [];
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
      const seenRoots = new Set(resolved.map((item) => skillPathKey(resolve(item.skillRoot))));
      for (const rawRoot of env.PIER_SKILL_ROOTS.split(',')) {
        const trimmed = rawRoot.trim();
        if (!trimmed) continue;
        if (!isAbsolute(trimmed)) {
          throw new Error('PIER_SKILL_ROOTS entries must be absolute paths: ' + trimmed);
        }
        const normalized = resolve(trimmed);
        if (seenRoots.has(skillPathKey(normalized))) continue;
        seenRoots.add(skillPathKey(normalized));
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
  async function inspectManagedSkillOwner(
    skillDir: string,
  ): Promise<
    | { state: 'missing' }
    | { state: 'managed'; pluginId: string; version: string; marker: string; content: string }
    | { state: 'unmanaged' }
  > {
    if (!skillEntry(skillDir)) return { state: 'missing' };
    const skillMdPath = join(skillDir, 'SKILL.md');
    if (inspectSkillFile(skillMdPath) !== 'regular') return { state: 'unmanaged' };
    const content = await readFile(skillMdPath, 'utf8');
    const { parseManagedSkillMarker } = await import('./plugins.ts');
    const parsed = parseManagedSkillMarker(content);
    if (!parsed) return { state: 'unmanaged' };
    return { state: 'managed', ...parsed, content };
  }
  async function collectPluginSkillBundles(
    loaded: readonly PierPlugin[],
  ): Promise<OwnedSkillBundle[]> {
    const items: OwnedSkillBundle[] = [];
    const { renderManagedSkillMarkdown, resolvePluginSkillBundles } = await import('./plugins.ts');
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
  async function syncPluginSkillsInRoot(
    skillRoot: string,
    ownedBundles: readonly OwnedSkillBundle[],
    activePluginIds: ReadonlySet<string>,
    opts: { onlyIfChanged?: boolean } = {},
  ): Promise<{
    written: string[];
    unchanged: string[];
    skipped: SkippedSkillConflict[];
    removed: string[];
  }> {
    const written: string[] = [];
    const unchanged: string[] = [];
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
      if (
        opts.onlyIfChanged &&
        owner.state === 'managed' &&
        skillText(owner.content) === skillText(item.renderedSkillMd) &&
        (await compareReferences(skillDir, item.bundle.references)).length === 0
      ) {
        unchanged.push(skillMdPath);
        continue;
      }
      await mkdir(skillDir, { recursive: true });
      await syncBundleReferences(skillDir, item.bundle.references);
      await writeSkillFile(skillMdPath, item.renderedSkillMd);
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
          !expectedByPlugin.get(owner.pluginId)?.has(skillPathKey(entry.name))
        ) {
          await rm(skillDir, { recursive: true, force: true });
          removed.push(skillDir);
        }
      }
    }

    return { written, unchanged, skipped, removed };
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
    const parts = [baseSkill.trimEnd()];
    for (const plugin of loaded) {
      if (plugin.skillSummary !== undefined) {
        const trimmed = plugin.skillSummary.trim();
        if (trimmed) parts.push(trimmed);
      } else if (plugin.skill) {
        const raw = typeof plugin.skill === 'string' ? plugin.skill : await plugin.skill();
        const trimmed = raw.trim();
        if (trimmed) parts.push(trimmed);
      }
    }
    return skillText(parts.join('\n\n') + '\n');
  }
  function resolveBundledSkillPath(): string {
    const candidates = [
      fileURLToPath(new URL('../../../skills/ai-pier/SKILL.md', import.meta.url)),
      fileURLToPath(new URL('../../../../skills/ai-pier/SKILL.md', import.meta.url)),
      fileURLToPath(new URL('../../skills/ai-pier/SKILL.md', import.meta.url)),
    ];
    const found = candidates.find((p) => existsSync(p));
    if (!found) {
      throw new Error('未找到内置的 ai-pier SKILL.md，请确认 @ai-pier/cli 安装完整。');
    }
    return found;
  }
  async function syncInstalledSkills(
    loaded: readonly PierPlugin[] = cli.plugins,
    opts: {
      activePluginIds?: ReadonlySet<string>;
      env?: NodeJS.ProcessEnv;
      onlyIfChanged?: boolean;
      includeHomeTargets?: boolean;
    } = {},
  ): Promise<SyncInstalledSkillsResult> {
    const onlyIfChanged = opts.onlyIfChanged ?? true;
    const refreshed: string[] = [];
    const removed: string[] = [];
    const unchanged: string[] = [];
    const skipped: SkippedSkillConflict[] = [];
    const errors: SkillSyncError[] = [];

    const allTargets = skillTargets('all', opts.env, {
      includeHomeTargets: opts.includeHomeTargets,
    });
    const existingCore = allTargets.filter(({ path }) => existsSync(path));
    if (existingCore.length) {
      const content = await composedSkill(loaded);
      for (const target of existingCore) {
        try {
          if (onlyIfChanged && inspectSkillFile(target.path) === 'regular') {
            const current = skillText(await readFile(target.path, 'utf8'));
            if (current === content) {
              unchanged.push(target.path);
              continue;
            }
          }
          await writeSkillFile(target.path, content);
          refreshed.push(target.path);
        } catch (error) {
          errors.push({
            target: target.target,
            path: target.path,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const ownedBundles = await collectPluginSkillBundles(loaded);
    const activeIds = opts.activePluginIds ?? new Set(loaded.map((p) => p.id));
    const detectedTargets = allTargets.filter(
      (target) => existsSync(target.path) || existsSync(target.hostDir) || Boolean(target.fromEnv),
    );
    for (const target of detectedTargets) {
      if (ownedBundles.length === 0 && !existsSync(target.skillRoot)) continue;
      try {
        const res = await syncPluginSkillsInRoot(target.skillRoot, ownedBundles, activeIds, {
          onlyIfChanged,
        });
        refreshed.push(...res.written);
        removed.push(...res.removed);
        unchanged.push(...res.unchanged);
        skipped.push(...res.skipped);
      } catch (error) {
        errors.push({
          target: target.target,
          path: target.skillRoot,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { refreshed, removed, unchanged, skipped, errors };
  }
  return {
    skillTargets,
    currentSkillFingerprint,
    parseSkillFingerprint,
    inspectManagedSkillOwner,
    collectPluginSkillBundles,
    syncPluginSkillsInRoot,
    syncInstalledSkills,
    removeManagedPluginSkills,
    composedSkill,
    resolveBundledSkillPath,
  };
}
