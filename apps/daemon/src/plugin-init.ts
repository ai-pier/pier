import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { basename, join, parse, resolve } from 'node:path';
import { buildWorkspaceViewFiles } from './plugin-init-templates.ts';

export const SUPPORTED_PLUGIN_INIT_TEMPLATES = ['workspace-view'] as const;
export type PluginInitTemplate = (typeof SUPPORTED_PLUGIN_INIT_TEMPLATES)[number];

export interface InitPluginOptions {
  dir: string;
  template?: string;
  id?: string;
  title?: string;
  force?: boolean;
  cwd?: string;
  cliVersion?: string;
}

export interface InitPluginResult {
  dir: string;
  pluginId: string;
  packageName: string;
  title: string;
  template: PluginInitTemplate;
  files: string[];
  nextSteps: string[];
}

const KEBAB_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_SHELL_TOKEN_PATTERN = /^[A-Za-z0-9_./:@%+=,-]+$/;
const DEV_PLACEHOLDER_VERSIONS = new Set(['0.0.0', '0.0.0-dev', '0.1.0']);
const MAX_PLUGIN_ID_LENGTH = 64;

/**
 * Quote a path for POSIX shell copy-paste commands when it contains whitespace
 * or shell metacharacters.
 */
export function shellQuote(value: string): string {
  if (!value) return "''";
  if (SAFE_SHELL_TOKEN_PATTERN.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Resolve dependency semver range for `@ai-pier/*` packages.
 * Source-checkout placeholder versions (`0.1.0`, `0.0.0`, `0.0.0-dev`) and
 * non-semver strings map to `"latest"` so scaffolded plugins resolve published
 * releases instead of nonexistent `^0.1.0` ranges.
 */
export function resolvePierDepRange(cliVersion?: string): string {
  const trimmed = cliVersion?.trim() ?? '';
  if (!trimmed || DEV_PLACEHOLDER_VERSIONS.has(trimmed)) return 'latest';
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) return 'latest';
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major === 0 && minor === 0 && patch === 0) return 'latest';
  return `^${trimmed}`;
}

export function derivePluginIdFromDir(targetDir: string): string {
  const base = basename(targetDir).toLowerCase();
  const normalized = base
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^pier-plugin-(?=[a-z0-9])/, '')
    .slice(0, MAX_PLUGIN_ID_LENGTH)
    .replace(/-+$/g, '');
  if (!normalized || !KEBAB_ID_PATTERN.test(normalized)) {
    throw new Error(
      `Cannot derive a valid kebab-case plugin ID from directory "${basename(targetDir)}". Pass --id <kebab-case-id> explicitly.`,
    );
  }
  return normalized;
}

export function validatePluginId(rawId: string): string {
  const id = rawId.trim();
  if (!id || id.length > MAX_PLUGIN_ID_LENGTH || !KEBAB_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid plugin ID "${rawId}": expected lowercase kebab-case (1-${MAX_PLUGIN_ID_LENGTH} chars, matching /^[a-z0-9]+(?:-[a-z0-9]+)*$/).`,
    );
  }
  return id;
}

export function deriveTitleFromPluginId(pluginId: string): string {
  return pluginId
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function validateTemplate(rawTemplate?: string): PluginInitTemplate {
  const template = (rawTemplate ?? 'workspace-view').trim();
  if ((SUPPORTED_PLUGIN_INIT_TEMPLATES as readonly string[]).includes(template)) {
    return template as PluginInitTemplate;
  }
  throw new Error(
    `Unknown plugin template "${template}". Supported templates: ${SUPPORTED_PLUGIN_INIT_TEMPLATES.join(', ')}.`,
  );
}

async function lstatIfExists(path: string) {
  try {
    return await lstat(path);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

/**
 * Pre-flight validation before creating directories or writing any bytes:
 * rejects symlinks and path-type conflicts (e.g. EISDIR) across target root,
 * `src/` subdirectory, and all planned scaffold files so failures leave zero
 * partial writes.
 */
async function preflightTargetTree(
  targetDir: string,
  relFiles: readonly string[],
  force: boolean,
): Promise<void> {
  const rootStat = await lstatIfExists(targetDir);
  if (rootStat) {
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Refusing to initialize plugin into symlinked directory "${targetDir}".`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Target path "${targetDir}" exists and is not a directory.`);
    }
    const existingEntries = await readdir(targetDir);
    if (existingEntries.length > 0 && !force) {
      throw new Error(
        `Target directory "${targetDir}" is not empty. Pass --force to overwrite scaffold files.`,
      );
    }
  }

  const srcDir = join(targetDir, 'src');
  const srcStat = await lstatIfExists(srcDir);
  if (srcStat) {
    if (srcStat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlinked subdirectory "${srcDir}".`);
    }
    if (!srcStat.isDirectory()) {
      throw new Error(
        `Cannot create "src" directory: "${srcDir}" already exists and is not a directory.`,
      );
    }
  }

  for (const relPath of relFiles) {
    const absPath = join(targetDir, relPath);
    const fileStat = await lstatIfExists(absPath);
    if (!fileStat) continue;
    if (fileStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink "${absPath}".`);
    }
    if (!fileStat.isFile()) {
      throw new Error(
        `Refusing to overwrite non-file target "${absPath}" (expected regular file).`,
      );
    }
  }
}

async function writeFileNoFollow(filePath: string, content: string): Promise<void> {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, flags, 0o644);
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
}

export async function initPluginScaffold(options: InitPluginOptions): Promise<InitPluginResult> {
  const rawDir = options.dir.trim();
  if (!rawDir || rawDir.includes('\0')) {
    throw new Error('Target directory path must be a non-empty valid path.');
  }

  const template = validateTemplate(options.template);
  const baseCwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const targetDir = resolve(baseCwd, rawDir);

  if (targetDir === parse(targetDir).root) {
    throw new Error(`Refusing to initialize a plugin in filesystem root "${targetDir}".`);
  }

  const pluginId =
    options.id !== undefined ? validatePluginId(options.id) : derivePluginIdFromDir(targetDir);

  const title =
    options.title !== undefined ? options.title.trim() : deriveTitleFromPluginId(pluginId);
  if (!title) {
    throw new Error('Option --title must be a non-empty string.');
  }

  const pierRange = resolvePierDepRange(options.cliVersion);
  const fileEntries = buildWorkspaceViewFiles({ pluginId, title, pierRange });
  const relFiles = fileEntries.map(([relPath]) => relPath);

  await preflightTargetTree(targetDir, relFiles, Boolean(options.force));

  await mkdir(join(targetDir, 'src'), { recursive: true });

  for (const [relPath, content] of fileEntries) {
    await writeFileNoFollow(join(targetDir, relPath), content);
  }

  const nextSteps = [
    `cd ${shellQuote(rawDir)} && npm install && npm run build`,
    'pier plugin add ./ && pier restart --yes',
    'Open the new view in the left rail (if all 3 primary rail slots are full, find it in the bottom-left "More / 更多" menu or via ⌘K).',
  ];

  return {
    dir: targetDir,
    pluginId,
    packageName: `pier-plugin-${pluginId}`,
    title,
    template,
    files: relFiles,
    nextSteps,
  };
}

export function formatPluginInitSummary(result: InitPluginResult): string {
  const lines = [
    `Initialized Pier ${result.template} plugin "${result.pluginId}" (${result.title}) in ${result.dir}`,
    '',
    'Generated files:',
    ...result.files.map((file) => `  - ${file}`),
    '',
    'Next steps:',
    `  1. ${result.nextSteps[0]}`,
    `  2. ${result.nextSteps[1]}`,
    `  3. ${result.nextSteps[2]}`,
  ];
  return lines.join('\n');
}
