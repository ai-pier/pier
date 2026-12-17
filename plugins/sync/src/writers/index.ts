import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { PierError, type Agent } from '@ai-pier/core';
import {
  sha256,
  type DeviceLocalOverlay,
  type DeviceTargetDescriptor,
  type UnsupportedSourceInfo,
} from '../model.ts';
import { assertNoSymlinkEscape } from '../security.ts';

export interface SyncRuntimeSource {
  agent: Agent;
  sourceId: string;
  source: string;
}

export async function safeReadFile(
  allowedBaseDir: string,
  filePath: string,
): Promise<string | null> {
  const safePath = await assertNoSymlinkEscape(allowedBaseDir, filePath);
  try {
    return await readFile(safePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function fileContentHash(allowedBaseDir: string, filePath: string): Promise<string> {
  const safePath = await assertNoSymlinkEscape(allowedBaseDir, filePath);
  try {
    const buf = await readFile(safePath);
    return sha256(buf);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

export async function atomicWriteFile(
  allowedBaseDir: string,
  filePath: string,
  content: string,
  options: { mode?: number } = {},
): Promise<void> {
  const safePath = await assertNoSymlinkEscape(allowedBaseDir, filePath);
  const dir = dirname(safePath);
  await mkdir(dir, { recursive: true });
  // Re-verify after mkdir in case any component is a symlink
  await assertNoSymlinkEscape(allowedBaseDir, safePath);

  let mode = options.mode;
  if (mode === undefined) {
    try {
      const st = await lstat(safePath);
      if (st.isSymbolicLink()) {
        throw new PierError('symlink_escape', `拒绝写入软链接文件：${safePath}`, 400);
      }
      mode = st.mode & 0o777;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      mode = 0o644;
    }
  }

  const tmp = join(dir, `.pier-sync.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode, flag: 'wx' });
    await chmod(tmp, mode).catch(() => {});
    await rename(tmp, safePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function safeRemoveFile(allowedBaseDir: string, filePath: string): Promise<boolean> {
  const safePath = await assertNoSymlinkEscape(allowedBaseDir, filePath);
  try {
    await unlink(safePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function expandHome(value: string, homeDir: string): string {
  const normalizedHome = resolve(homeDir).replace(/\/+$/, '');
  if (value === '~') return normalizedHome;
  if (value.startsWith('~/')) return normalizedHome + value.slice(1);
  return value.replace(/\$\{HOME\}/g, normalizedHome).replace(/\$HOME(?=\/|$)/g, normalizedHome);
}

export function contractHome(value: string, homeDir: string): string {
  const normalizedHome = resolve(homeDir).replace(/\/+$/, '');
  if (!normalizedHome) return value;
  const escaped = normalizedHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Symmetrically contract both leading and embedded occurrences (e.g. --config=/home/u/a -> --config=$HOME/a)
  return value.replace(new RegExp(`(^|[=:\\s"'])${escaped}(?=/|$)`, 'g'), '$1$HOME');
}

async function canonicalPath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath);
  try {
    return await realpath(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    try {
      return join(await realpath(parent), basename(abs));
    } catch {
      return abs;
    }
  }
}

async function existsAsFileOrEntry(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export interface ResolvedTargets {
  targets: DeviceTargetDescriptor[];
  allowedRoots: Map<string, string>;
  unsupportedSources: UnsupportedSourceInfo[];
}

export async function resolveRuntimeTargets(
  sources: readonly SyncRuntimeSource[],
  options: {
    homeDir: string;
    overlay: DeviceLocalOverlay;
    runtimeEnvRefCapabilities?: Readonly<Record<string, boolean>>;
  },
): Promise<ResolvedTargets> {
  const homeDir = resolve(options.overlay.homeDirOverride || options.homeDir);
  const disabledRuntimes = new Set(options.overlay.disabledRuntimes ?? []);
  const overrides = options.overlay.pathOverrides ?? {};
  const unsupportedSources: UnsupportedSourceInfo[] = [];

  const dedup = new Map<string, DeviceTargetDescriptor>();
  const allowedRoots = new Map<string, string>();

  const registerTarget = async (
    baseRoot: string,
    target: Omit<DeviceTargetDescriptor, 'targetKey'> & { dedupScope?: string },
  ) => {
    const canonFile = await canonicalPath(target.filePath);
    const dedupKey = `${target.format}:${canonFile}`;
    const existing = dedup.get(dedupKey);
    if (existing) {
      for (const rt of target.runtimeIds) {
        if (!existing.runtimeIds.includes(rt)) existing.runtimeIds.push(rt);
      }
      for (const sid of target.sourceIds) {
        if (!existing.sourceIds.includes(sid)) existing.sourceIds.push(sid);
      }
      if (target.supportsEnvVarRef === false) {
        existing.supportsEnvVarRef = false;
      }
      return;
    }
    const targetKey = `${target.format}:${sha256(canonFile).slice(0, 16)}`;
    dedup.set(dedupKey, {
      targetKey,
      runtimeIds: [...target.runtimeIds],
      sourceIds: [...target.sourceIds],
      format: target.format,
      filePath: resolve(target.filePath),
      ...(target.overrideDetected !== undefined && { overrideDetected: target.overrideDetected }),
      ...(target.fallbackFile !== undefined && { fallbackFile: target.fallbackFile }),
      ...(target.supportsEnvVarRef !== undefined && {
        supportsEnvVarRef: target.supportsEnvVarRef,
      }),
    });
    allowedRoots.set(targetKey, resolve(baseRoot));
  };

  for (const src of sources) {
    if (disabledRuntimes.has(src.agent)) {
      unsupportedSources.push({
        agent: src.agent,
        sourceId: src.sourceId,
        source: src.source,
        reason: 'locally_disabled',
      });
      continue;
    }

    const supportsEnvVarRef =
      options.runtimeEnvRefCapabilities?.[src.agent] !== undefined
        ? options.runtimeEnvRefCapabilities[src.agent]
        : true;

    if (src.agent === 'codex') {
      const codexHome = isAbsolute(src.source) ? resolve(src.source) : join(homeDir, '.codex');
      const overrideFile = join(codexHome, 'AGENTS.override.md');
      const agentsFile = join(codexHome, 'AGENTS.md');
      const overrideExists = await existsAsFileOrEntry(overrideFile);
      const effectiveAgentsFile = overrides['codex.agentsFile']
        ? resolve(overrides['codex.agentsFile'])
        : overrideExists
          ? overrideFile
          : agentsFile;
      await registerTarget(dirname(effectiveAgentsFile), {
        runtimeIds: [src.agent],
        sourceIds: [src.sourceId],
        format: 'markdown-block',
        filePath: effectiveAgentsFile,
        overrideDetected: overrideExists,
        ...(overrideExists ? { fallbackFile: agentsFile } : {}),
      });

      const skillsDir = overrides['codex.skillsDir']
        ? resolve(overrides['codex.skillsDir'])
        : join(homeDir, '.agents', 'skills');
      await registerTarget(skillsDir, {
        runtimeIds: [src.agent],
        sourceIds: [src.sourceId],
        format: 'skills-dir',
        filePath: skillsDir,
      });

      const configToml = overrides['codex.configToml']
        ? resolve(overrides['codex.configToml'])
        : join(codexHome, 'config.toml');
      await registerTarget(dirname(configToml), {
        runtimeIds: [src.agent],
        sourceIds: [src.sourceId],
        format: 'toml-codex',
        filePath: configToml,
        supportsEnvVarRef,
      });
      continue;
    }

    if (src.agent === 'claude') {
      const claudeProfile = isAbsolute(src.source) ? resolve(src.source) : join(homeDir, '.claude');
      const claudeMd = overrides['claude.claudeMd']
        ? resolve(overrides['claude.claudeMd'])
        : join(claudeProfile, 'CLAUDE.md');
      await registerTarget(dirname(claudeMd), {
        runtimeIds: [src.agent],
        sourceIds: [src.sourceId],
        format: 'markdown-block',
        filePath: claudeMd,
      });

      const skillsDir = overrides['claude.skillsDir']
        ? resolve(overrides['claude.skillsDir'])
        : join(claudeProfile, 'skills');
      await registerTarget(skillsDir, {
        runtimeIds: [src.agent],
        sourceIds: [src.sourceId],
        format: 'skills-dir',
        filePath: skillsDir,
      });

      const defaultClaudeProfile = resolve(join(homeDir, '.claude'));
      const mcpFile = overrides['claude.mcpFile']
        ? resolve(overrides['claude.mcpFile'])
        : claudeProfile === defaultClaudeProfile
          ? join(homeDir, '.claude.json')
          : join(claudeProfile, '.claude.json');
      await registerTarget(dirname(mcpFile), {
        runtimeIds: [src.agent],
        sourceIds: [src.sourceId],
        format: 'json-claude',
        filePath: mcpFile,
        supportsEnvVarRef,
      });
      continue;
    }

    if (src.agent === 'agy' || src.agent === 'agy-app') {
      const resolvedSrc = isAbsolute(src.source) ? resolve(src.source) : '';
      const hasParent = Boolean(resolvedSrc && dirname(resolvedSrc) !== resolvedSrc);
      let geminiRoot: string | undefined;
      if (src.agent === 'agy') {
        // Native Agy CLI passes `--gemini-dir dirname(profile)` (see @ai-pier/runtime-agy transport).
        if (hasParent) {
          geminiRoot = dirname(resolvedSrc);
        }
      } else if (hasParent && basename(dirname(resolvedSrc)) === '.gemini') {
        // Agy App shares `<geminiDir>/config` when its profile lives under `.gemini/<appDataDir>`;
        // custom non-`.gemini` profiles have ambiguous config ownership unless explicitly overridden.
        geminiRoot = dirname(resolvedSrc);
      }

      const configDir = geminiRoot ? join(geminiRoot, 'config') : undefined;
      const rulesDir = overrides['agy.rulesDir']
        ? resolve(overrides['agy.rulesDir'])
        : configDir
          ? join(configDir, 'rules')
          : undefined;
      const skillsDir = overrides['agy.skillsDir']
        ? resolve(overrides['agy.skillsDir'])
        : configDir
          ? join(configDir, 'skills')
          : undefined;
      const mcpFile = overrides['agy.mcpFile']
        ? resolve(overrides['agy.mcpFile'])
        : configDir
          ? join(configDir, 'mcp_config.json')
          : undefined;

      if (!rulesDir && !skillsDir && !mcpFile) {
        unsupportedSources.push({
          agent: src.agent,
          sourceId: src.sourceId,
          source: src.source,
          reason: src.agent === 'agy-app' ? 'ambiguous_agy_app_profile' : 'ambiguous_agy_profile',
        });
        continue;
      }

      if (rulesDir) {
        await registerTarget(rulesDir, {
          runtimeIds: [src.agent],
          sourceIds: [src.sourceId],
          format: 'markdown-dir',
          filePath: rulesDir,
        });
      }
      if (skillsDir) {
        await registerTarget(skillsDir, {
          runtimeIds: [src.agent],
          sourceIds: [src.sourceId],
          format: 'skills-dir',
          filePath: skillsDir,
        });
      }
      if (mcpFile) {
        await registerTarget(dirname(mcpFile), {
          runtimeIds: [src.agent],
          sourceIds: [src.sourceId],
          format: 'json-agy',
          filePath: mcpFile,
          supportsEnvVarRef,
        });
      }
      continue;
    }

    unsupportedSources.push({
      agent: src.agent,
      sourceId: src.sourceId,
      source: src.source,
      reason: 'unsupported_runtime_mapping',
    });
  }

  return {
    targets: [...dedup.values()].sort((a, b) => a.targetKey.localeCompare(b.targetKey)),
    allowedRoots,
    unsupportedSources,
  };
}
